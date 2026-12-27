import { test, expect } from '../helpers/test';
import { ensureLoggedIn } from '../helpers/login';
import type { Page } from '@playwright/test';
import fs from 'fs';
import path from 'path';

/**
 * Inbound flow, from start to finish:
 *   1. Create the Inbound appointment
 *   2. Manual Check-in
 *   3. Assign dock door
 *   4. Seal
 *   5. Inspection
 *   6. Upload document
 *   7. Unloading
 *   8. Document Verification
 *   9. Check out
 *
 * The data comes from test-data/inbound-appointments.json — one entry = one order.
 * Change the Receipt ID (and anything else) in that file before each run.
 * Only entries with "run": true are used.
 *
 * If an order is already part-way through (e.g. a previous run stopped), the test
 * skips the steps that are already done and carries on from where it is.
 *
 * NOTE: every run changes REAL data on the dev site.
 */

type InboundRow = {
    run: boolean;
    receiptId: string;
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
    unloaderName: string;
    checkoutRemarks: string;
};

const TEST_DATA = path.join(__dirname, '..', 'test-data');
const SAMPLE_BOL = path.join(TEST_DATA, 'sample-bol.pdf');
const SAMPLE_SEAL_PHOTO = path.join(TEST_DATA, 'sample-seal.png');

// These carriers go to "Small Package Handling" instead of Trailer Processing, so the flow can't continue
const SMALL_PACKAGE_CARRIERS = ['FEDEX', 'United States Postal Service', 'UPS', 'LDL'];

// Trailer Processing steps, in order (as PAKYARD names them)
const STAGES = ['seal', 'inspection', 'upload', 'unloading', 'document_verification', 'checkout'];

/**
 * To carry on with a check-in that a previous run left half-done, run with its number, e.g.
 *   CHECKIN_ID=54419 npm run test:inbound
 * (add CHECKIN_STAGE=inspection to start at a later step; the default is "seal").
 */
const RESUME_CHECKIN_ID = Number(process.env.CHECKIN_ID) || 0;

const rows: InboundRow[] = JSON.parse(fs.readFileSync(path.join(TEST_DATA, 'inbound-appointments.json'), 'utf-8')).filter(
    (row: InboundRow) => row.run === true
);

/** e.g. "1120-0915" (month, day, hour, minute) — makes trailer and seal numbers unique per run. */
function stamp() {
    const n = new Date();
    const two = (x: number) => String(x).padStart(2, '0');
    return `${two(n.getMonth() + 1)}${two(n.getDate())}${two(n.getHours())}${two(n.getMinutes())}`;
}

type CheckInInfo = { id: number; stage: string; status: string; checkedOut: boolean };

/** Looks up this receipt in the Trailer Processing list. Returns undefined if it isn't checked in. */
async function findCheckIn(page: Page, receiptId: string): Promise<CheckInInfo | undefined> {
    // The list normally shows 10 rows from today only — ask for up to 500 rows from the last 7 days
    await page.route('**/api/table/check-in-list', async (route) => {
        const body = JSON.parse(route.request().postData() || '{}');
        body.limit = 500;
        body.page = 1;
        body.date_from = new Date(Date.now() - 7 * 24 * 3600_000).toISOString();
        await route.continue({ postData: JSON.stringify(body) });
    });
    const [res] = await Promise.all([
        page.waitForResponse((r) => r.url().includes('/api/table/check-in-list') && r.ok(), { timeout: 60_000 }),
        page.goto('/trailer-processing'),
    ]);
    const body = await res.json().catch(() => ({}));
    const list: any[] = body?.data?.rows ?? body?.data?.data?.rows ?? [];
    // Newest first, and ignore check-ins that are already checked out (a new round may have started)
    const matches = list.filter((r) => r.shipment_id === receiptId).sort((a, b) => (b.id ?? 0) - (a.id ?? 0));
    const row = matches.find((r) => !r.time_out);
    await page.unroute('**/api/table/check-in-list');
    if (!row) return undefined;
    return {
        id: row.driver_checkin_id ?? row.id,
        stage: String(row.current_stage ?? '').toLowerCase(),
        status: String(row.stage_status ?? '').toLowerCase(),
        checkedOut: !!row.time_out,
    };
}

/** Opens the Trailer Processing page for one check-in and waits until the step's own section has loaded. */
async function openTrailerProcessing(page: Page, checkInId: number, sectionText: string | RegExp) {
    await page.goto(`/trailer-processing/${checkInId}`);
    // The page header: "Trailer Processing Form" (older layout) or the "Trailer summary" box (newer layout)
    await expect(
        page.getByText('Trailer Processing Form').or(page.getByRole('region', { name: 'Trailer summary' })).first()
    ).toBeVisible({ timeout: 60_000 });
    // The step's own heading is only a "page has loaded" hint — a renamed heading must not stop the test
    await expect(page.getByText(sectionText).first())
        .toBeVisible({ timeout: 20_000 })
        .catch(() => {});
    await page.waitForLoadState('networkidle').catch(() => {});
}

/**
 * Newer PAKYARD: if the order has a COA document, "Save and continue" stays disabled
 * ("Verify the 1 COA before saving") until the COA is verified. Does nothing when there is no "Verify COAs" button.
 */
async function verifyCoasIfAsked(page: Page) {
    const verifyCoas = page.getByRole('button', { name: /^Verify COAs/i });
    if (!(await verifyCoas.isVisible().catch(() => false))) return;
    await verifyCoas.click();
    const dialog = page.getByRole('dialog').filter({ hasText: 'Verify COA Documents' });
    await expect(dialog).toBeVisible({ timeout: 30_000 });
    // Each document has its own "Verify" button, which turns into a disabled "Verified"
    const verifyButtons = dialog.getByRole('button', { name: 'Verify', exact: true });
    for (let left = await verifyButtons.count(); left > 0; left--) {
        await verifyButtons.first().click();
        await expect(verifyButtons).toHaveCount(left - 1, { timeout: 15_000 });
    }
    await dialog.getByRole('button', { name: 'Confirm' }).click();
    await expect(dialog).toBeHidden({ timeout: 30_000 });
    console.log('✅ COA documents verified');
}

/** Clicks a "Start …" button if the step hasn't been started yet. */
async function startIfNeeded(page: Page, buttonName: string) {
    const start = page.getByRole('button', { name: buttonName });
    // The page redraws after the previous action — give the Start button a moment to appear
    // (if it never does, the step was already started)
    await start.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => {});
    if (await start.isVisible().catch(() => false)) {
        await Promise.all([
            page.waitForResponse((r) => r.url().includes('/update-check-in-stage') && r.ok(), { timeout: 60_000 }),
            start.click(),
        ]);
        // PAKYARD reloads the page content after starting a step
        await expect(start).toBeHidden({ timeout: 30_000 });
    }
}

/** Many steps end with a small "Add an optional remark" box — click Confirm and wait for PAKYARD to save. */
async function confirmAndWait(page: Page, apiPart: string) {
    const dialog = page.getByRole('dialog').filter({ hasText: 'optional remark' });
    const [res] = await Promise.all([
        page.waitForResponse((r) => r.url().includes(apiPart) && r.request().method() !== 'GET', { timeout: 60_000 }),
        dialog.getByRole('button', { name: 'Confirm' }).click(),
    ]);
    const body = await res.json().catch(() => ({}));
    expect(body?.status, `PAKYARD said: ${body?.message}`).toBeTruthy();
    console.log(`✅ ${body?.message}`);
}

/** Answers every Yes/No question on the page; questions matching `noIf` get "No". */
async function answerQuestions(page: Page, noIf?: RegExp) {
    const questions = page
        .locator('main div.flex.items-center.justify-between')
        .filter({ has: page.getByRole('button', { name: 'Yes', exact: true }) });
    const count = await questions.count();
    for (let i = 0; i < count; i++) {
        const question = questions.nth(i);
        const text = (await question.innerText()).split('\n')[0];
        const answer = noIf && noIf.test(text) ? 'No' : 'Yes';
        await question.getByRole('button', { name: answer, exact: true }).click();
    }
}

/** Opens Appointments → Inbound, on today (dayOffset 0) or a later day (1 = tomorrow). */
async function openInboundCalendar(page: Page, dayOffset = 0) {
    await page.goto('/appointments');
    const inboundButton = page.getByRole('button', { name: /^Inbound/ });
    await expect(inboundButton).toBeVisible({ timeout: 30_000 });
    if (dayOffset > 0) {
        const day = new Date(Date.now() + dayOffset * 24 * 3600_000);
        const label = new RegExp(`${day.toLocaleString('en-US', { month: 'short' })} ${day.getDate()}$`);
        const dayButton = page.getByRole('button', { name: label });
        if (!(await dayButton.isVisible().catch(() => false))) {
            // That day is in next week — move the week strip forward
            await page.locator('button:has(svg.lucide-chevron-right)').first().click();
        }
        await dayButton.click();
    }
    await inboundButton.click();
    // The calendar loads appointments and scrolls to "now" — let it settle before clicking slots
    await page.waitForLoadState('networkidle').catch(() => {});
    await page.waitForTimeout(2_000);
}

// closed = the slot's "Book" button did nothing (the time has already passed)
type BookingResult = { booked: true } | { booked: false; alreadyExists: boolean; reason: string; closed?: boolean };

/** Opens the "Book" form for one time slot, fills it in and submits. Reads PAKYARD's answer. */
async function tryBookSlot(page: Page, data: InboundRow, slotIndex: number): Promise<BookingResult> {
    // The page keeps a hidden form for every time slot — only use the one that is open
    const form = page
        .locator('div.fixed.inset-0.pointer-events-auto')
        .filter({ has: page.getByRole('heading', { name: /add new inbound appointment/i }) });
    // The calendar scrolls to "now" while loading, so a click can miss — try again until the form opens
    // A click can miss while the calendar is still moving — click again only if no form opened
    try {
        await expect(async () => {
            if (!(await form.isVisible().catch(() => false))) {
                await page.getByText('Book', { exact: true }).nth(slotIndex).click({ timeout: 5_000 });
            }
            await expect(form).toBeVisible({ timeout: 5_000 });
        }).toPass({ timeout: 20_000 });
    } catch {
        // Slots whose time has passed are greyed out and don't open a form (e.g. when running late at night)
        return { booked: false, alreadyExists: false, closed: true, reason: `slot ${slotIndex}: could not be opened (the time has probably passed)` };
    }
    // The slot's date and time, e.g. "12/12/2026 23:30" (the first box on the form is now the receipt ID)
    const slotTime = await form
        .getByText(/\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}/)
        .first()
        .innerText({ timeout: 5_000 })
        .catch(() => '');

    // The form now asks for the receipt ID first and fills the Customer in from it
    await form.getByPlaceholder('Enter PO / receipt ID').fill(data.receiptId);
    // The form checks the receipt: either it is found, or it already has an appointment
    const receiptFound = form.getByText(/Found receipt/i);
    const receiptTaken = form.getByText(/appointment already exists/i);
    await expect(receiptFound.or(receiptTaken).first()).toBeVisible({ timeout: 30_000 });
    if (await receiptTaken.isVisible().catch(() => false)) {
        return { booked: false, alreadyExists: true, reason: `${slotTime}: an appointment already exists for this receipt` };
    }

    // Customer — normally already filled in from the receipt; pick it by exact name only if it is empty
    // (exact name, so "TES" doesn't pick "TESTCUST1")
    const customerBox = form.getByRole('combobox').filter({ hasText: /Select Customer/i });
    if (await customerBox.isVisible().catch(() => false)) {
        await customerBox.click();
        await page.keyboard.type(data.customer);
        await page.getByRole('option', { name: data.customer, exact: true }).filter({ visible: true }).click();
    }

    // Building (only shown for some facilities)
    const building = form.getByRole('combobox').filter({ hasText: 'Select building' });
    if (await building.isVisible().catch(() => false)) {
        await building.click();
        await page.getByRole('option').filter({ visible: true }).first().click();
    }

    await form.getByRole('combobox').filter({ hasText: /Select Order Type/i }).click();
    await page.getByRole('option', { name: data.orderType, exact: true }).filter({ visible: true }).click();

    await form.getByPlaceholder('Enter contact name (e.g., John Smith)').fill(data.contact);
    await form.getByPlaceholder('(123) 456-7890').fill(data.phone);
    await form.getByPlaceholder('Enter email address').fill(data.email);

    // Comments sit under "More details" — open it if it is closed
    const comments = form.getByPlaceholder('Enter comments');
    if (!(await comments.isVisible().catch(() => false))) {
        await form.getByText('More details').click();
    }
    await comments.fill(data.comments);

    const isCreateRequest = (r: { url(): string; request(): { method(): string } }) =>
        r.url().includes('/appointments/create-appointment') && r.request().method() === 'POST';
    let [res] = await Promise.all([
        page.waitForResponse(isCreateRequest, { timeout: 60_000 }),
        form.getByRole('button', { name: /^Book appointment$/i }).click(),
    ]);
    let body = await res.json().catch(() => ({}));
    console.log(`ℹ️ Booking answer 1: HTTP ${res.status()} ${JSON.stringify(body).slice(0, 400)}`);

    // A warning (e.g. date doesn't match the order) asks to "Confirm Schedule" — confirm anyway
    if (!body?.status) {
        const confirm = page.getByRole('button', { name: 'Confirm Schedule' }).filter({ visible: true });
        if (await confirm.waitFor({ timeout: 10_000 }).then(() => true).catch(() => false)) {
            [res] = await Promise.all([page.waitForResponse(isCreateRequest, { timeout: 60_000 }), confirm.click()]);
            body = await res.json().catch(() => ({}));
            console.log(`ℹ️ Booking answer 2 (after Confirm Schedule): HTTP ${res.status()} ${JSON.stringify(body).slice(0, 400)}`);
        } else {
            console.log('ℹ️ No "Confirm Schedule" box appeared after the first answer.');
        }
    }

    if (body?.status) {
        await expect(page.getByText('Appointment created successfully!').first()).toBeVisible({ timeout: 30_000 });
        console.log(`✅ Appointment created for ${slotTime}`);
        return { booked: true };
    }

    const reason = String(
        body?.errors?.[0]?.message ?? body?.data?.errors?.[0]?.message ?? body?.message ?? JSON.stringify(body).slice(0, 300)
    );
    return { booked: false, alreadyExists: /already exists/i.test(reason), reason: `${slotTime}: ${reason}` };
}

/**
 * Looks at TODAY's calendar for an appointment that is still in "Scheduled" status (not checked in yet).
 * Returns its receipt ID, or null if there is none.
 * Preference: the receipt from the test data, then any other Scheduled appointment of the same customer.
 * (Appointments whose number ends in "-01" / "-02" are allowed, but plain ones are picked first.)
 */
async function findScheduledToday(page: Page, data: InboundRow): Promise<string | null> {
    await openInboundCalendar(page, 0);

    // Show only "Scheduled" appointments
    await page.getByRole('combobox').filter({ hasText: 'All Statuses' }).click();
    await page.getByRole('option', { name: /^Scheduled/i }).filter({ visible: true }).first().click();
    await page.waitForLoadState('networkidle').catch(() => {});
    await page.waitForTimeout(3_000);

    const found = await page.getByText('APPT #').evaluateAll((els) => {
        const seen = new Set<string>();
        const out: { text: string }[] = [];
        for (const e of els) {
            // Walk up to the biggest box that still holds just this one appointment
            let n = e as HTMLElement;
            const count = (el: HTMLElement) => (el.innerText.match(/APPT #/g) ?? []).length;
            while (n.parentElement && count(n.parentElement) === 1) n = n.parentElement;
            const text = n.innerText.replace(/\s*\n+\s*/g, ' | ');
            if (!seen.has(text)) {
                seen.add(text);
                out.push({ text });
            }
        }
        return out;
    });

    const scheduled = found
        .map(({ text }) => ({
            text,
            isScheduled: /\bSCHED/i.test(text),
            customer: text.match(/CUSTOMER \| (\S+)/i)?.[1] ?? '',
            appt: text.match(/APPT # \| (\S+)/i)?.[1] ?? '',
            // The receipt can contain a space (e.g. "inbound 12"), so read up to the next "|"
            receipt: text.match(/RECEIPT \| ([^|]+)/i)?.[1]?.trim() ?? '',
        }))
        .filter((a) => a.isScheduled && a.receipt);

    // Appointments whose number ends in "-01" / "-02" are allowed too, but plain ones are preferred
    const hasSuffix = (appt: string) => /-\d+$/.test(appt);
    const plainFirst = [...scheduled].sort((a, b) => Number(hasSuffix(a.appt)) - Number(hasSuffix(b.appt)));
    const pick =
        plainFirst.find((a) => a.receipt === data.receiptId) ??
        plainFirst.find((a) => a.customer.toLowerCase() === data.customer.toLowerCase());
    if (pick) console.log(`ℹ️ Found a Scheduled appointment today: receipt ${pick.receipt} (customer ${pick.customer}, appt # ${pick.appt}).`);
    return pick?.receipt ?? null;
}

// Errors that mean "this slot doesn't work — try another one"
const SLOT_PROBLEM = /capacity|slot|past|not available|limit|maximum|full/i;

for (const row of rows) {
    test(`Inbound flow › ${row.orderType} Receipt ${row.receiptId} (${row.customer})`, async ({ page }) => {
        test.setTimeout(15 * 60_000); // the whole flow has many steps
        // A copy we may change: if a Scheduled appointment exists today, its receipt ID is used instead
        const data = { ...row };
        if (SMALL_PACKAGE_CARRIERS.includes(data.carrier)) {
            throw new Error(`"${data.carrier}" is a Small Package carrier — pick a normal carrier in test-data/inbound-appointments.json.`);
        }

        let checkIn: CheckInInfo | undefined;
        let bookedDayOffset = 0; // 0 = booked for today, 1 = tomorrow
        // Saves repeat visits to the same pages: step 1 already looked this appointment up
        let lookupDone = false; // true = step 1 already knows whether the receipt is checked in (so don't look again)
        let knownCheckIn: CheckInInfo | undefined; // what step 1 found (if anything)
        let calendarReady = false; // true = the Inbound calendar for today is still open from step 1

        /** True if this Trailer Processing step is already finished (so we skip it). */
        const alreadyDone = (stage: string) => {
            if (!checkIn) return false;
            if (checkIn.checkedOut) return true;
            const current = STAGES.indexOf(checkIn.stage);
            const mine = STAGES.indexOf(stage);
            return current > mine || (current === mine && checkIn.status === 'completed');
        };

        await test.step('1. Create Inbound appointment', async () => {
            // Make sure PAKYARD has not logged us out already (it sometimes rejects a fresh login once)
            await ensureLoggedIn(page, process.env.DRINKPAK_FACILITY || undefined);

            // Told to carry on with a specific check-in (CHECKIN_ID=54419)? Then skip booking and check-in
            if (RESUME_CHECKIN_ID) {
                console.log(`ℹ️ Carrying on with check-in ${RESUME_CHECKIN_ID} (from CHECKIN_ID) — no appointment or check-in is created.`);
                return;
            }

            // Already checked in and part-way through (e.g. a previous run stopped)? Then carry on with it
            const inProgress = await findCheckIn(page, data.receiptId);
            if (inProgress) {
                console.log(`ℹ️ Receipt ${data.receiptId} is already checked in (check-in ${inProgress.id}) — carrying on with it.`);
                knownCheckIn = inProgress;
                lookupDone = true;
                return;
            }

            // Already a Scheduled appointment today? Then check in with that one instead of booking a new one
            const scheduledReceipt = await findScheduledToday(page, data);
            if (scheduledReceipt) {
                console.log(`ℹ️ Using the Scheduled appointment for receipt ${scheduledReceipt} — no new appointment is created.`);
                data.receiptId = scheduledReceipt;
                lookupDone = true; // a Scheduled appointment can't be checked in yet
                calendarReady = true; // today's calendar is still on screen, with the appointment visible
                return;
            }
            console.log('ℹ️ No Scheduled appointment found for today — creating a new one.');

            // Try the latest time slots first (today, then tomorrow) until PAKYARD accepts one
            const MAX_TRIES_PER_DAY = 12;
            const tried: string[] = [];
            for (const dayOffset of [0, 1]) {
                await openInboundCalendar(page, dayOffset);
                const slotCount = await page.getByText('Book', { exact: true }).count();
                for (let i = slotCount - 1; i >= Math.max(0, slotCount - MAX_TRIES_PER_DAY); i--) {
                    const result = await tryBookSlot(page, data, i);
                    if (result.booked) {
                        bookedDayOffset = dayOffset;
                        lookupDone = true; // just booked, so it can't be checked in yet
                        return;
                    }
                    if (result.alreadyExists) {
                        console.log(`ℹ️ Receipt ${data.receiptId} already has an appointment — using it.`);
                        return;
                    }
                    if (result.closed && i === slotCount - 1) {
                        // The day's latest slot is closed, so every earlier slot today is too — go to the next day
                        console.log(`ℹ️ No bookable slots left on day +${dayOffset} (${result.reason}) — trying the next day`);
                        tried.push(result.reason);
                        break;
                    }
                    if (!result.closed && !SLOT_PROBLEM.test(result.reason)) {
                        throw new Error(`PAKYARD refused the appointment for Receipt ${data.receiptId}: ${result.reason}`);
                    }
                    console.log(`ℹ️ Slot not available (${result.reason}) — trying another slot`);
                    tried.push(result.reason);
                    // Start the next try from a fresh page (closes the form and any warning box)
                    await openInboundCalendar(page, dayOffset);
                }
            }
            throw new Error(`No free time slot found for ${data.receiptId}. Tried:\n${tried.join('\n')}`);
        });

        // Already checked in (e.g. by an earlier run)? Then carry on from where it is.
        checkIn = RESUME_CHECKIN_ID
            ? { id: RESUME_CHECKIN_ID, stage: (process.env.CHECKIN_STAGE || 'seal').toLowerCase(), status: 'pending', checkedOut: false }
            : lookupDone
              ? knownCheckIn
              : await findCheckIn(page, data.receiptId);
        if (checkIn) {
            console.log(`ℹ️ Already checked in (check-in ${checkIn.id}, step: ${checkIn.stage} / ${checkIn.status}) — continuing from there.`);
        }

        await test.step('2. Manual Check-in', async () => {
            if (checkIn) return;
            // Find this appointment on the calendar and click its truck (Check-in) button
            if (!calendarReady) await openInboundCalendar(page, bookedDayOffset);
            const row = page
                .locator('div')
                .filter({ hasText: data.receiptId })
                .filter({ has: page.locator('svg.lucide-truck') })
                .last();
            const checkInButton = row.locator('button:has(svg.lucide-truck)');
            await expect(
                checkInButton,
                `The Check-in button for ${data.receiptId} is greyed out — the appointment is not "Scheduled" (already checked in or completed). Use a new Receipt ID.`
            ).toBeEnabled({ timeout: 30_000 });
            await checkInButton.click();
            await page.waitForURL(/manual-check-in/);

            const form = page.getByRole('dialog').filter({ hasText: 'Manual Check-In' });
            await expect(form.getByText(data.receiptId)).toBeVisible({ timeout: 30_000 });

            const pick = async (placeholder: string, option: string) => {
                await form.getByRole('combobox').filter({ hasText: placeholder }).click();
                // The roaming "Ask the helper" mascot can float over an option and block the click —
                // click the far-left edge of the option (where the mascot isn't), and fall back to a few other spots
                const opt = page.getByRole('option', { name: option, exact: true }).filter({ visible: true });
                const spots = [{ x: 8, y: 8 }, { x: 40, y: 8 }, { x: 200, y: 8 }];
                for (let i = 0; i < spots.length; i++) {
                    try {
                        await opt.click({ position: spots[i], timeout: i === spots.length - 1 ? 30_000 : 4_000 });
                        return;
                    } catch (e) {
                        if (i === spots.length - 1) throw e;
                    }
                }
            };
            await form.getByPlaceholder('Enter full name').fill(data.driverName);
            await form.getByPlaceholder('+1 XXX-XXX-XXXX').fill(data.driverCell);
            await form.getByPlaceholder('Enter trailer number').fill(`QAT${stamp()}`);
            await pick('Select trailer type', data.trailerType);
            // If the appointment already has a carrier, PAKYARD fills it in and locks the box — then leave it alone
            const carrierBox = form.getByRole('combobox').filter({ hasText: 'Search and select carrier' });
            if (await carrierBox.waitFor({ state: 'visible', timeout: 5_000 }).then(() => true).catch(() => false)) {
                await pick('Search and select carrier', data.carrier);
            }
            await pick('Select comment type', data.checkInComment);
            // 2nd upload box = BOL (the 1st is the optional COA)
            await form.locator('input[type=file]').nth(1).setInputFiles(SAMPLE_BOL);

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
            checkIn = { id: body?.data?.data?.id, stage: 'seal', status: 'pending', checkedOut: false };
            console.log(`✅ Checked in (check-in ${checkIn.id})`);
        });

        await test.step('3. Assign dock door', async () => {
            if (!page.url().includes('manual-check-in')) return; // checked in earlier — door was handled then
            // PAKYARD usually assigns a door by itself; if not, pick the first free door
            const assigned = page.getByText(/Please proceed to dock door/i);
            if (!(await assigned.isVisible().catch(() => false))) {
                await page.getByRole('dialog').getByRole('combobox').last().click();
                await page.getByRole('option').filter({ visible: true }).first().click();
                await page.getByRole('button', { name: 'Assign Dock Door' }).click();
            }
            await expect(assigned).toBeVisible({ timeout: 30_000 });
            console.log(`✅ ${(await assigned.innerText()).trim()}`);
        });

        const id = checkIn!.id;

        await test.step('4. Seal', async () => {
            if (alreadyDone('seal')) return;
            await openTrailerProcessing(page, id, /Seal Intact|Seal verification/i);

            // No seal photo from the driver yet → enter the seal number and photo ourselves
            const verifySeal = page.getByRole('button', { name: 'Verify Seal' });
            // Wait until the page shows either "Verify Seal" (no photo yet) or the existing seal photo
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

        await test.step('5. Inspection', async () => {
            if (alreadyDone('inspection')) return;
            await openTrailerProcessing(page, id, /Inspection Questions|Trailer inspection/i);
            await startIfNeeded(page, 'Start Inspection');

            // Older layout: type the inspector's name. Newer layout: it uses the logged-in user, so there is no box.
            const inspectorName = page.getByPlaceholder('Enter inspector name');
            if (await inspectorName.waitFor({ state: 'visible', timeout: 5_000 }).then(() => true).catch(() => false)) {
                await inspectorName.fill(data.inspectorName);
            }
            // PAKYARD only lets the inspection pass when every answer is "Yes"
            await answerQuestions(page);
            await page.getByRole('button', { name: /^(Save Inspection|Complete inspection|Submit inspection|Confirm inspection)$/i }).click();
            await confirmAndWait(page, '/submit-inspection');
        });

        await test.step('6. Upload document', async () => {
            if (alreadyDone('upload')) return;
            await openTrailerProcessing(page, id, 'BOL');
            await startIfNeeded(page, 'Start Upload Document');

            await page.locator('#trailer-doc-upload-bol').setInputFiles(SAMPLE_BOL);
            await expect(page.getByText('sample-bol.pdf').first()).toBeVisible({ timeout: 60_000 });

            // PAKYARD may show "Documents saved successfully", or just move on to the Unloading step
            const saved = page
                .getByText('Documents saved successfully')
                .first()
                .or(page.getByRole('button', { name: 'Start Unloading' }));
            const coaNeeded = page.getByText('COA is required').first();
            await verifyCoasIfAsked(page);
            await page.getByRole('button', { name: /^(Save|Save and continue)$/i }).click();
            await expect(saved.or(coaNeeded).first()).toBeVisible({ timeout: 60_000 });
            if (await coaNeeded.isVisible().catch(() => false)) {
                // Orders with ingredients also need a COA document
                await page.locator('#trailer-doc-upload-coa').setInputFiles(SAMPLE_BOL);
                await page.waitForTimeout(3_000);
                await verifyCoasIfAsked(page);
                await page.getByRole('button', { name: /^(Save|Save and continue)$/i }).click();
                await expect(saved).toBeVisible({ timeout: 60_000 });
            }
            console.log('✅ Documents saved successfully');
        });

        await test.step('7. Unloading', async () => {
            if (alreadyDone('unloading')) return;
            await openTrailerProcessing(page, id, /Unloading Checklist|Confirm the checks below/i);
            await startIfNeeded(page, 'Start Unloading');

            // Older layout: type the unloader's name. Newer layout: filled in automatically (the box is locked).
            const unloaderName = page.getByPlaceholder('Enter unloader name');
            if (await unloaderName.waitFor({ state: 'visible', timeout: 5_000 }).then(() => true).catch(() => false)) {
                if (await unloaderName.isEditable().catch(() => false)) await unloaderName.fill(data.unloaderName);
            }
            const quantity = page.getByPlaceholder('Enter receiving quantity');
            if (await quantity.isVisible().catch(() => false)) await quantity.fill('1');
            // "Are there any damaged items?" → No; everything else → Yes
            await answerQuestions(page, /damaged items/i);
            await page.getByRole('checkbox').last().check(); // "The trailer is completely unloaded and verified empty"
            await page.getByRole('button', { name: 'Mark as Complete' }).click();
            await confirmAndWait(page, '/submit-unloading');
        });

        await test.step('8. Document Verification', async () => {
            if (alreadyDone('document_verification')) return;
            await openTrailerProcessing(page, id, 'Document Verification');
            await startIfNeeded(page, 'Start Document Verification');

            // If PAKYARD read item rows from the BOL, mark each one as "Match" and confirm the BOL
            const matchBoxes = page.getByRole('checkbox', { name: 'Match' });
            const rowCount = await matchBoxes.count();
            for (let i = 0; i < rowCount; i++) await matchBoxes.nth(i).check();
            for (const name of ['Save', 'Confirm']) {
                const button = page.getByRole('button', { name, exact: true });
                if (await button.isVisible().catch(() => false)) {
                    await button.click();
                    await page.waitForTimeout(2_000);
                }
            }

            const [res] = await Promise.all([
                page.waitForResponse((r) => r.url().includes('/bol-verification-completed'), { timeout: 60_000 }),
                page.getByRole('button', { name: 'Continue' }).click(),
            ]);
            const body = await res.json().catch(() => ({}));
            expect(body?.status, `PAKYARD said: ${body?.message}`).toBeTruthy();
            console.log(`✅ ${body?.message}`);
        });

        await test.step('9. Check out', async () => {
            if (checkIn?.checkedOut) return;
            await openTrailerProcessing(page, id, 'Inbound Details');
            await startIfNeeded(page, 'Start Checkout');

            await page.getByRole('button', { name: 'Complete Checkout' }).click();
            const confirmBox = page.getByRole('dialog').or(page.getByRole('alertdialog')).filter({ hasText: 'Confirm Checkout' });
            // Newer layout: ready-made remarks plus a "Write a remark" button that opens the text box
            const writeRemark = confirmBox.getByRole('button', { name: /Write a remark/i });
            if (await writeRemark.waitFor({ state: 'visible', timeout: 5_000 }).then(() => true).catch(() => false)) {
                await writeRemark.click();
            }
            await confirmBox.locator('textarea').fill(data.checkoutRemarks); // remarks are required here
            const [res] = await Promise.all([
                page.waitForResponse((r) => r.url().includes('/api/checkin/checkout') && r.request().method() !== 'GET', {
                    timeout: 60_000,
                }),
                confirmBox.getByRole('button', { name: 'Yes, complete checkout' }).click(),
            ]);
            const body = await res.json().catch(() => ({}));
            expect(body?.status, `PAKYARD said: ${body?.message}`).toBeTruthy();
            console.log(`✅ ${body?.message}`);
        });
    });
}
