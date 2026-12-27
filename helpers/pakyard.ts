import { expect } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { appears, clickOption, settle } from './ui';

/**
 * PAKYARD steps that the Inbound and Outbound flows have in common.
 * Fix a PAKYARD screen change here once — both flows pick it up.
 */

export type Direction = 'Inbound' | 'Outbound';

export const TEST_DATA = path.join(__dirname, '..', 'test-data');

// These carriers go to "Small Package Handling" instead of Trailer Processing, so the flow can't continue
export const SMALL_PACKAGE_CARRIERS = ['FEDEX', 'United States Postal Service', 'UPS', 'LDL'];

// Facility the outbound flow works in. Override with FACILITY_NAME / FACILITY_ID in .env if it ever changes.
// (PAKYARD keeps the active facility id in the "facility_id" cookie.)
export const FACILITY_NAME = process.env.FACILITY_NAME || 'DP02';
export const FACILITY_ID = process.env.FACILITY_ID || '2';

// Errors that mean "this slot doesn't work — try another one"
export const SLOT_PROBLEM = /capacity|slot|past|not available|limit|maximum|full/i;

/** Reads a test-data JSON file and keeps only the entries with "run": true. */
export function loadRows<T extends { run: boolean }>(fileName: string): T[] {
    const all: T[] = JSON.parse(fs.readFileSync(path.join(TEST_DATA, fileName), 'utf-8'));
    return all.filter((row) => row.run === true);
}

// ───────────────────────────── Trailer Processing ─────────────────────────────

export type CheckInInfo = { id: number; stage: string; status: string; checkedOut: boolean };

/** Looks up this receipt / shipment in the Trailer Processing list. Returns undefined if it isn't checked in. */
export async function findCheckIn(page: Page, documentId: string): Promise<CheckInInfo | undefined> {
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
    const matches = list.filter((r) => r.shipment_id === documentId).sort((a, b) => (b.id ?? 0) - (a.id ?? 0));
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
export async function openTrailerProcessing(page: Page, checkInId: number, sectionText: string | RegExp) {
    await page.goto(`/trailer-processing/${checkInId}`);
    // The page header: "Trailer Processing Form" (older layout) or the "Trailer summary" box (newer layout)
    await expect(
        page.getByText('Trailer Processing Form').or(page.getByRole('region', { name: 'Trailer summary' })).first()
    ).toBeVisible({ timeout: 60_000 });
    // The step's own heading is only a "page has loaded" hint — a renamed heading must not stop the test
    await expect(page.getByText(sectionText).first())
        .toBeVisible({ timeout: 20_000 })
        .catch(() => {});
    await settle(page);
}

/** Clicks a "Start …" button if the step hasn't been started yet. */
export async function startIfNeeded(page: Page, buttonName: string) {
    const start = page.getByRole('button', { name: buttonName });
    // The page redraws after the previous action — give the Start button a moment to appear
    // (if it never does, the step was already started)
    if (await appears(start, 10_000)) {
        await Promise.all([
            page.waitForResponse((r) => r.url().includes('/update-check-in-stage') && r.ok(), { timeout: 60_000 }),
            start.click(),
        ]);
        // PAKYARD reloads the page content after starting a step
        await expect(start).toBeHidden({ timeout: 30_000 });
    }
}

/** Many steps end with a small "Add an optional remark" box — click Confirm and wait for PAKYARD to save. */
export async function confirmAndWait(page: Page, apiPart: string, dialogText: string | RegExp = 'optional remark') {
    const dialog = page.getByRole('dialog').filter({ hasText: dialogText });
    const [res] = await Promise.all([
        page.waitForResponse((r) => r.url().includes(apiPart) && r.request().method() !== 'GET', { timeout: 60_000 }),
        dialog.getByRole('button', { name: 'Confirm' }).click(),
    ]);
    const body = await res.json().catch(() => ({}));
    expect(body?.status, `PAKYARD said: ${body?.message}`).toBeTruthy();
    console.log(`✅ ${body?.message}`);
}

/** Answers every Yes/No question on the page; questions matching `noIf` get "No", all others "Yes". */
export async function answerQuestions(page: Page, noIf?: RegExp) {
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

// ───────────────────────────── Appointments calendar ─────────────────────────────

/** Opens Appointments → Inbound/Outbound, on today (dayOffset 0) or a later day (1 = tomorrow). */
export async function openCalendar(page: Page, direction: Direction, dayOffset = 0) {
    await page.goto('/appointments');
    const directionButton = page.getByRole('button', { name: new RegExp(`^${direction}`) });
    await expect(directionButton).toBeVisible({ timeout: 30_000 });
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
    await directionButton.click();
    // The calendar loads appointments and scrolls to "now" — wait until the slots are there before clicking them
    await page.getByText('Book', { exact: true }).first().waitFor({ state: 'visible', timeout: 15_000 }).catch(() => {});
    await settle(page);
}

/** On the calendar: shows only appointments with the given status (e.g. "Scheduled") and waits for the list to reload. */
export async function filterCalendarByStatus(page: Page, status: RegExp) {
    await page.getByRole('combobox').filter({ hasText: 'All Statuses' }).click();
    await clickOption(page, status, { first: true });
    await settle(page);
    // Wait for the list to redraw (it may be empty, so this never fails)
    await appears(page.getByText('APPT #').first(), 10_000);
}

// closed = the slot's "Book" button did nothing (the time has already passed)
export type BookingResult = { booked: true } | { booked: false; alreadyExists: boolean; reason: string; closed?: boolean };

/** The open "Add new … appointment" form. The page keeps a hidden form for every time slot — only the open one counts. */
export function bookingForm(page: Page, direction: Direction): Locator {
    return page
        .locator('div.fixed.inset-0.pointer-events-auto')
        .filter({ has: page.getByRole('heading', { name: new RegExp(`add new ${direction} appointment`, 'i') }) });
}

/** Opens the "Book" form of one time slot. Returns the form and the slot's date/time, or `closed` if it can't be opened. */
export async function openBookingSlot(
    page: Page,
    direction: Direction,
    slotIndex: number
): Promise<{ form: Locator; slotTime: string } | { closed: BookingResult }> {
    const form = bookingForm(page, direction);
    // The calendar scrolls to "now" while loading, so a click can miss — click again only if no form opened
    try {
        await expect(async () => {
            if (!(await form.isVisible().catch(() => false))) {
                await page.getByText('Book', { exact: true }).nth(slotIndex).click({ timeout: 5_000 });
            }
            await expect(form).toBeVisible({ timeout: 5_000 });
        }).toPass({ timeout: 20_000 });
    } catch {
        // Slots whose time has passed are greyed out and don't open a form (e.g. when running late at night)
        return {
            closed: {
                booked: false,
                alreadyExists: false,
                closed: true,
                reason: `slot ${slotIndex}: could not be opened (the time has probably passed)`,
            },
        };
    }
    // The slot's date and time, e.g. "12/12/2026 23:30"
    const slotTime = await form
        .getByText(/\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}/)
        .first()
        .innerText({ timeout: 5_000 })
        .catch(() => '');
    return { form, slotTime };
}

export type AppointmentDetails = {
    customer: string;
    orderType: string;
    contact: string;
    phone: string;
    email: string;
    comments: string;
};

/** Fills in the rest of the booking form (everything after the receipt / shipment ID), submits it and reads PAKYARD's answer. */
export async function completeBooking(page: Page, form: Locator, data: AppointmentDetails, slotTime: string): Promise<BookingResult> {
    // Customer — normally already filled in from the receipt / shipment; pick it by exact name only if it is empty
    // (exact name, so "TES" doesn't pick "TESTCUST1")
    const customerBox = form.getByRole('combobox').filter({ hasText: /Select Customer/i });
    if (await customerBox.isVisible().catch(() => false)) {
        if (!data.customer) {
            throw new Error('PAKYARD did not fill in the customer — set "customer" in the test-data file.');
        }
        await customerBox.click();
        await page.keyboard.type(data.customer);
        await clickOption(page, data.customer);
    }

    // Building (only shown for some facilities)
    const building = form.getByRole('combobox').filter({ hasText: 'Select building' });
    if (await building.isVisible().catch(() => false)) {
        await building.click();
        await clickOption(page, /.*/, { first: true });
    }

    await form.getByRole('combobox').filter({ hasText: /Select Order Type/i }).click();
    await clickOption(page, data.orderType);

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
        if (await appears(confirm, 10_000)) {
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

// ───────────────────────────── Manual check-in ─────────────────────────────

/**
 * The Check-in (truck icon) button of one appointment row on the calendar.
 * The button has no text, so the truck icon is the only handle — it is kept in this one place.
 */
export function checkInButtonFor(page: Page, documentId: string): Locator {
    const truck = 'svg.lucide-truck';
    const row = page
        .locator('div')
        .filter({ hasText: documentId })
        .filter({ has: page.locator(truck) })
        .last(); // the innermost box that holds both the ID and a truck button
    return row.locator(`button:has(${truck})`);
}

/** Clicks the appointment's Check-in button and returns the open "Manual Check-In" form. */
export async function openManualCheckIn(page: Page, documentId: string, idLabel: 'Receipt ID' | 'Shipment ID'): Promise<Locator> {
    const checkInButton = checkInButtonFor(page, documentId);
    await expect(
        checkInButton,
        `The Check-in button for ${documentId} is greyed out — the appointment is not "Scheduled" (already checked in or completed). Use a new ${idLabel}.`
    ).toBeEnabled({ timeout: 30_000 });
    await checkInButton.click();
    await page.waitForURL(/manual-check-in/);

    const form = page.getByRole('dialog').filter({ hasText: 'Manual Check-In' });
    await expect(form.getByText(documentId)).toBeVisible({ timeout: 30_000 });
    return form;
}
