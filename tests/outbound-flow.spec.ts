import { test, expect } from '../helpers/test';
import { ensureLoggedIn } from '../helpers/login';
import {
    FACILITY_ID,
    FACILITY_NAME,
    SLOT_PROBLEM,
    SMALL_PACKAGE_CARRIERS,
    TEST_DATA,
    answerQuestions,
    completeBooking,
    confirmAndWait,
    filterCalendarByStatus,
    findCheckIn,
    loadRows,
    openBookingSlot,
    openCalendar,
    openManualCheckIn,
    openTrailerProcessing,
    startIfNeeded,
    type BookingResult,
} from '../helpers/pakyard';
import { appears, chooseFromDropdown, clickOption, settle, stamp } from '../helpers/ui';
import type { Page } from '@playwright/test';
import path from 'path';

/**
 * Outbound flow for the DP02 facility only, from start to finish:
 *   1. Create the Outbound appointment
 *   2. Manual Check-in
 *   3. Assign dock door
 *   4. Inspection
 *   5. Loading
 *   6. Seal
 *   7. BOL (preview, sign, submit) + Check out
 *
 * The data comes from test-data/outbound-appointments.json — one entry = one shipment.
 * Change the Shipment ID (and anything else) in that file before each run.
 * Only entries with "run": true are used.
 *
 * If a shipment is already part-way through (e.g. a previous run stopped), the test
 * skips the steps that are already done and carries on from where it is.
 *
 * NOTE: every run changes REAL data on the dev site.
 */

type OutboundRow = {
    run: boolean;
    shipmentId: string;
    customer: string;
    orderType: string;
    contact: string;
    phone: string;
    email: string;
    comments: string;
    carrier: string;
    driverName: string;
    driverCell: string;
    trailerType: string;
    checkInComment: string;
    inspectorName: string;
    loaderName: string;
    lineCount: string;
    palletQuantity: string;
    checkoutRemarks: string;
};

const SAMPLE_SEAL_PHOTO = path.join(TEST_DATA, 'sample-seal.png');

// Trailer Processing steps for an outbound order, in order (as PAKYARD names them)
const STAGES = ['inspection', 'loading', 'seal', 'bol', 'checkout'];

/**
 * To carry on with a check-in that a previous run left half-done, run with its number, e.g.
 *   CHECKIN_ID=54419 npm run test:outbound
 * (add CHECKIN_STAGE=loading to start at a later step; the default is "inspection").
 */
const RESUME_CHECKIN_ID = Number(process.env.CHECKIN_ID) || 0;

const rows = loadRows<OutboundRow>('outbound-appointments.json');

/** Opens the "Book" form for one time slot, fills it in and submits. Reads PAKYARD's answer. */
async function tryBookSlot(page: Page, data: OutboundRow, slotIndex: number): Promise<BookingResult> {
    const opened = await openBookingSlot(page, 'Outbound', slotIndex);
    if ('closed' in opened) return opened.closed;
    const { form, slotTime } = opened;

    // The form checks the shipment as soon as it is typed and fills the Customer in from it
    await form
        .locator('#documentId')
        .or(form.getByPlaceholder(/shipment id/i))
        .first()
        .fill(data.shipmentId);
    await expect(form.getByText('Checking shipment...')).toBeHidden({ timeout: 30_000 });
    await settle(page);
    if (await form.getByText(/appointment already exists/i).isVisible().catch(() => false)) {
        return { booked: false, alreadyExists: true, reason: `${slotTime}: an appointment already exists for this shipment` };
    }
    if (await form.getByText(/shipment not found/i).isVisible().catch(() => false)) {
        throw new Error(`PAKYARD does not know shipment ${data.shipmentId} ("Shipment not found"). Use a shipment that exists on this site.`);
    }
    if (await form.getByText(/belongs to another customer/i).isVisible().catch(() => false)) {
        throw new Error(`Shipment ${data.shipmentId} belongs to another customer than the one chosen on the form.`);
    }
    return completeBooking(page, form, data, slotTime);
}

/** True if today's Outbound calendar already has a "Scheduled" (not yet checked in) appointment for this shipment. */
async function hasScheduledToday(page: Page, data: OutboundRow): Promise<boolean> {
    await openCalendar(page, 'Outbound', 0);
    await filterCalendarByStatus(page, /^Scheduled/i);
    const found = await page.getByText(data.shipmentId, { exact: false }).first().isVisible().catch(() => false);
    if (found) console.log(`ℹ️ Found a Scheduled appointment today for shipment ${data.shipmentId}.`);
    return found;
}

// This flow is only for the DP02 facility (name and id come from helpers/pakyard.ts)
/** Makes sure PAKYARD is working in DP02: if another facility is active, switches via the top-right "Location" menu. */
async function ensureFacilityDP02(page: Page) {
    const activeFacilityId = async () =>
        (await page.context().cookies()).find((c) => c.name === 'facility_id')?.value;

    await page.goto('/home');
    await settle(page);
    if ((await activeFacilityId()) === FACILITY_ID) return;

    console.log(`ℹ️ Active facility is not ${FACILITY_NAME} — switching.`);
    await page.locator('header button:has(svg.lucide-chevron-down)').last().click();
    await page.getByRole('menu').getByRole('combobox').first().click();
    await clickOption(page, /DP0?2\b/i, { first: true });
    await expect
        .poll(activeFacilityId, { message: `Could not switch to ${FACILITY_NAME}.`, timeout: 15_000 })
        .toBe(FACILITY_ID);
    await settle(page);
    console.log(`✅ Working in ${FACILITY_NAME}`);
}

for (const row of rows) {
    test(`Outbound flow › ${row.orderType} Shipment ${row.shipmentId}`, async ({ page }) => {
        test.setTimeout(15 * 60_000); // the whole flow has many steps
        const data = { ...row };
        if (SMALL_PACKAGE_CARRIERS.includes(data.carrier)) {
            throw new Error(`"${data.carrier}" is a Small Package carrier — pick a normal carrier in test-data/outbound-appointments.json.`);
        }

        let checkIn: CheckInInfo | undefined;
        let bookedDayOffset = 0; // 0 = booked for today, 1 = tomorrow
        let lookupDone = false; // true = step 1 already knows whether the shipment is checked in
        let knownCheckIn: CheckInInfo | undefined; // what step 1 found (if anything)
        let calendarReady = false; // true = the Outbound calendar for today is still open from step 1

        /** True if this Trailer Processing step is already finished (so we skip it). */
        const alreadyDone = (stage: string) => {
            if (!checkIn) return false;
            if (checkIn.checkedOut) return true;
            const current = STAGES.indexOf(checkIn.stage);
            const mine = STAGES.indexOf(stage);
            return current > mine || (current === mine && checkIn.status === 'completed');
        };

        await test.step('1. Create Outbound appointment', async () => {
            await ensureLoggedIn(page, FACILITY_NAME);
            await ensureFacilityDP02(page);

            if (RESUME_CHECKIN_ID) {
                console.log(`ℹ️ Carrying on with check-in ${RESUME_CHECKIN_ID} (from CHECKIN_ID) — no appointment or check-in is created.`);
                return;
            }

            // Already checked in and part-way through (e.g. a previous run stopped)? Then carry on with it
            const inProgress = await findCheckIn(page, data.shipmentId);
            if (inProgress) {
                console.log(`ℹ️ Shipment ${data.shipmentId} is already checked in (check-in ${inProgress.id}) — carrying on with it.`);
                knownCheckIn = inProgress;
                lookupDone = true;
                return;
            }

            // Already a Scheduled appointment today? Then check in with that one instead of booking a new one
            if (await hasScheduledToday(page, data)) {
                console.log('ℹ️ Using the Scheduled appointment — no new appointment is created.');
                lookupDone = true;
                calendarReady = true;
                return;
            }
            console.log('ℹ️ No Scheduled appointment found for today — creating a new one.');

            // Try the latest time slots first (today, then tomorrow) until PAKYARD accepts one
            const MAX_TRIES_PER_DAY = 12;
            const tried: string[] = [];
            for (const dayOffset of [0, 1]) {
                await openCalendar(page, 'Outbound', dayOffset);
                const slotCount = await page.getByText('Book', { exact: true }).count();
                for (let i = slotCount - 1; i >= Math.max(0, slotCount - MAX_TRIES_PER_DAY); i--) {
                    const result = await tryBookSlot(page, data, i);
                    if (result.booked) {
                        bookedDayOffset = dayOffset;
                        lookupDone = true;
                        return;
                    }
                    if (result.alreadyExists) {
                        console.log(`ℹ️ Shipment ${data.shipmentId} already has an appointment — using it.`);
                        bookedDayOffset = dayOffset;
                        return;
                    }
                    if (result.closed && i === slotCount - 1) {
                        console.log(`ℹ️ No bookable slots left on day +${dayOffset} (${result.reason}) — trying the next day`);
                        tried.push(result.reason);
                        break;
                    }
                    if (!result.closed && !SLOT_PROBLEM.test(result.reason)) {
                        throw new Error(`PAKYARD refused the appointment for Shipment ${data.shipmentId}: ${result.reason}`);
                    }
                    console.log(`ℹ️ Slot not available (${result.reason}) — trying another slot`);
                    tried.push(result.reason);
                    await openCalendar(page, 'Outbound', dayOffset);
                }
            }
            throw new Error(`No free time slot found for ${data.shipmentId}. Tried:\n${tried.join('\n')}`);
        });

        // Already checked in (e.g. by an earlier run)? Then carry on from where it is.
        checkIn = RESUME_CHECKIN_ID
            ? { id: RESUME_CHECKIN_ID, stage: (process.env.CHECKIN_STAGE || 'inspection').toLowerCase(), status: 'pending', checkedOut: false }
            : lookupDone
              ? knownCheckIn
              : await findCheckIn(page, data.shipmentId);
        if (checkIn) {
            console.log(`ℹ️ Already checked in (check-in ${checkIn.id}, step: ${checkIn.stage} / ${checkIn.status}) — continuing from there.`);
        }

        await test.step('2. Manual Check-in', async () => {
            if (checkIn) return;
            // Find this appointment on the calendar and click its truck (Check-in) button
            if (!calendarReady) await openCalendar(page, 'Outbound', bookedDayOffset);
            const form = await openManualCheckIn(page, data.shipmentId, 'Shipment ID');
            const pick = (placeholder: string, option: string) => chooseFromDropdown(page, form, placeholder, option);
            await form.getByPlaceholder('Enter full name').fill(data.driverName);
            await form.getByPlaceholder('+1 XXX-XXX-XXXX').fill(data.driverCell);
            await form.getByPlaceholder('Enter trailer number').fill(`QAT${stamp()}`);
            await pick('Select trailer type', data.trailerType);
            // If the appointment already has a carrier, PAKYARD fills it in and locks the box — then leave it alone
            const carrierBox = form.getByRole('combobox').filter({ hasText: 'Search and select carrier' });
            if (await appears(carrierBox)) {
                await pick('Search and select carrier', data.carrier);
            }
            await pick('Select comment type', data.checkInComment);

            // Remember the check-in number PAKYARD gives back — Trailer Processing uses it
            const [response] = await Promise.all([
                page.waitForResponse((r) => r.url().includes('/api/driver/check-in') && r.request().method() === 'POST', {
                    timeout: 60_000,
                }),
                form.getByRole('button', { name: 'Confirm Check-In' }).click(),
            ]);
            const body = await response.json().catch(() => ({}));
            expect(body?.status, `PAKYARD said: ${body?.message}`).toBeTruthy();
            await expect(page.getByText('Check-In Successful!')).toBeVisible({ timeout: 60_000 });
            checkIn = { id: body?.data?.data?.id, stage: 'inspection', status: 'pending', checkedOut: false };
            console.log(`✅ Checked in (check-in ${checkIn.id})`);
        });

        await test.step('3. Assign dock door', async () => {
            if (!page.url().includes('manual-check-in')) return; // checked in earlier — door was handled then
            // PAKYARD usually assigns a door by itself; if not, pick the first free door
            const assigned = page.getByText(/Please proceed to dock door/i);
            if (!(await assigned.isVisible().catch(() => false))) {
                await page.getByRole('dialog').getByRole('combobox').last().click();
                await clickOption(page, /.*/, { first: true });
                await page.getByRole('button', { name: 'Assign Dock Door' }).click();
            }
            await expect(assigned).toBeVisible({ timeout: 30_000 });
            console.log(`✅ ${(await assigned.innerText()).trim()}`);
        });

        const id = checkIn!.id;

        await test.step('4. Inspection', async () => {
            if (alreadyDone('inspection')) return;
            await openTrailerProcessing(page, id, /Inspection Questions|Trailer inspection/i);
            // No dock door yet = the trailer is waiting in Staging, and no step can be started
            await expect(
                page.getByText('Trailer in Staging'),
                'The trailer is in Staging (no free dock door). Free a dock door and run again.'
            ).toBeHidden({ timeout: 5_000 });
            await startIfNeeded(page, 'Start Inspection');

            const inspectorName = page.getByPlaceholder('Enter inspector name');
            if (await inspectorName.waitFor({ state: 'visible', timeout: 5_000 }).then(() => true).catch(() => false)) {
                await inspectorName.fill(data.inspectorName);
            }
            // PAKYARD only lets the inspection pass when every answer is "Yes"
            await answerQuestions(page);
            await page.getByRole('button', { name: /^(Save Inspection|Complete inspection|Submit inspection|Confirm inspection)$/i }).click();
            await confirmAndWait(page, '/submit-inspection');
        });

        await test.step('5. Loading', async () => {
            if (alreadyDone('loading')) return;
            await openTrailerProcessing(page, id, /Line Count|Loading Images|Reject Delivery/i);
            await startIfNeeded(page, 'Start Loading');

            await page.getByPlaceholder('Enter loader name').fill(data.loaderName);
            await page.getByPlaceholder('Enter Line Count').fill(data.lineCount);
            await page.getByPlaceholder('Enter Pallet Quantity').fill(data.palletQuantity);
            // Only some customers use air bags: when asked about custom labels, answer "No"
            const noCustomLabels = page.locator('#custom-labels-no');
            if (await noCustomLabels.isVisible().catch(() => false)) await noCustomLabels.click();

            await page.getByRole('button', { name: 'Mark as Complete' }).click();
            const remark = page.getByRole('dialog').filter({ hasText: 'Complete Loading' });
            await expect(remark).toBeVisible({ timeout: 15_000 });
            await remark.getByPlaceholder('Add any remarks...').fill('Loaded by automated Playwright test');
            await confirmAndWait(page, '/submit-loading', 'Complete Loading');
        });

        await test.step('6. Seal', async () => {
            if (alreadyDone('seal')) return;
            await openTrailerProcessing(page, id, /Seal Intact|Seal verification/i);

            // No seal photo yet → enter the seal number and photo ourselves
            const verifySeal = page.getByRole('button', { name: 'Verify Seal' });
            await expect(verifySeal.or(page.getByRole('button', { name: 'View Image' })).first()).toBeVisible({ timeout: 60_000 });
            if (await verifySeal.isVisible().catch(() => false)) {
                await verifySeal.click();
                const sealForm = page.getByRole('dialog').filter({ hasText: 'Seal Verification' });
                await sealForm.getByPlaceholder('Enter Seal Number').fill(`QASEAL${stamp()}`);
                await sealForm.locator('input[type=file]').setInputFiles(SAMPLE_SEAL_PHOTO);
                await Promise.all([
                    page.waitForResponse((r) => r.url().includes('/verify-trailer-seal') && r.ok(), { timeout: 60_000 }),
                    sealForm.getByRole('button', { name: 'Verify' }).click(),
                ]);
            }

            await startIfNeeded(page, 'Start Seal Verification');
            // "Is the seal intact?" → Yes (newer layout: a "Yes" button in the "Seal intact" group; older: a label)
            await page
                .getByRole('group', { name: 'Seal intact' })
                .getByRole('button', { name: 'Yes', exact: true })
                .or(page.locator('label[for=seal-intact-yes]'))
                .first()
                .click();
            await page.getByRole('button', { name: /^(Confirm seal|Mark as Complete)$/i }).click();
            await confirmAndWait(page, '/submit-seal');
        });

        await test.step('7. BOL and Check out', async () => {
            if (checkIn?.checkedOut) return;
            await openTrailerProcessing(page, id, /BOL Preview/i);
            await startIfNeeded(page, 'Start BOL creation');

            const alreadyGenerated = page.getByText('BOL Already Generated');
            const previewButton = page.getByRole('button', { name: /^Preview BOL$/ });
            const signaturePad = page.locator('canvas');
            // PAKYARD only offers the BOL once SAP has confirmed the loading — that can take a while
            await expect(
                previewButton.or(alreadyGenerated).or(signaturePad).first(),
                'The BOL is not available — PAKYARD is probably still waiting for SAP to confirm the loading ("Loading In Progress").'
            ).toBeVisible({ timeout: 120_000 });

            if (await previewButton.isVisible().catch(() => false)) await previewButton.click();

            // Sign the BOL by drawing on the signature pad, then save the signature
            if (!(await alreadyGenerated.isVisible().catch(() => false))) {
                await expect(signaturePad.first()).toBeVisible({ timeout: 120_000 });
                const box = (await signaturePad.first().boundingBox())!;
                await page.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.5);
                await page.mouse.down();
                await page.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.3, { steps: 8 });
                await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.7, { steps: 8 });
                await page.mouse.move(box.x + box.width * 0.8, box.y + box.height * 0.5, { steps: 8 });
                await page.mouse.up();
                await page.getByRole('button', { name: 'Save', exact: true }).click();
                await expect(page.getByText('Signature Saved').first()).toBeVisible({ timeout: 120_000 });
                await settle(page);
            }

            // "Submit BOL" opens the combined "Complete BOL & Checkout" box
            await page.getByRole('button', { name: /^Submit BOL$/i }).click();
            const checkoutBox = page.getByRole('dialog').filter({ hasText: 'Complete BOL' });
            await expect(checkoutBox).toBeVisible({ timeout: 15_000 });
            await checkoutBox.getByPlaceholder('Enter remarks...').fill(data.checkoutRemarks);

            const [bolRes, checkoutRes] = await Promise.all([
                page.waitForResponse((r) => r.url().includes('/submit-bol') && r.request().method() !== 'GET', { timeout: 120_000 }),
                page.waitForResponse((r) => r.url().includes('/api/checkin/checkout') && r.request().method() !== 'GET', {
                    timeout: 120_000,
                }),
                checkoutBox.getByRole('button', { name: 'Submit BOL & Checkout' }).click(),
            ]);
            const bolBody = await bolRes.json().catch(() => ({}));
            expect(bolBody?.status, `PAKYARD said (BOL): ${bolBody?.message}`).toBeTruthy();
            console.log(`✅ ${bolBody?.message}`);
            const checkoutBody = await checkoutRes.json().catch(() => ({}));
            expect(checkoutBody?.status, `PAKYARD said (checkout): ${checkoutBody?.message}`).toBeTruthy();
            console.log(`✅ ${checkoutBody?.message}`);
        });
    });
}
