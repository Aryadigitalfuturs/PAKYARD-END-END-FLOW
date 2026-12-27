import { test, expect } from '@playwright/test';
import { addFriendlyFailure } from '../helpers/friendly-errors';

// When a page check fails, add a plain-language "What went wrong / What to check" box to the HTML report
test.afterEach(async ({}, testInfo) => {
    addFriendlyFailure(testInfo);
});

/**
 * Smoke test: open every page a DrinkPak (internal) user has in the menu,
 * and check each one loads without crashing.
 *
 * To add a page: add one line to this list.
 */
const PAGES: { section: string; name: string; path: string }[] = [
    { section: 'Main', name: 'Home', path: '/home' },
    { section: 'Main', name: 'Dashboard', path: '/dashboard' },
    { section: 'Main', name: 'Appointments', path: '/appointments' },
    { section: 'Main', name: 'Unscheduled Orders', path: '/unscheduled-orders' },
    { section: 'Main', name: 'Small Package Handling', path: '/small-package-handling' },

    { section: 'Internal BOL', name: 'Create Internal BOL', path: '/internal-bol/create' },
    { section: 'Internal BOL', name: 'BOL History', path: '/internal-bol/history' },

    { section: 'Internal Fleet', name: 'Fleet Execution', path: '/internal-fleet/execution' },
    { section: 'Internal Fleet', name: 'Reports and Audits', path: '/internal-fleet/reports' },
    { section: 'Internal Fleet', name: 'Internal Fleet Configurations', path: '/internal-fleet/configurations' },

    { section: 'Main', name: 'Parking/Door Management', path: '/manage-dock-doors' },
    { section: 'Main', name: 'Manage Carriers', path: '/manage-carriers' },
    { section: 'Main', name: 'Manage DP Users', path: '/manage-dp-users' },
    { section: 'Main', name: 'Bulletin Board', path: '/bulletin-board' },
    { section: 'Main', name: 'Manual Check-In', path: '/manual-check-in' },
    { section: 'Main', name: 'Trailer Processing', path: '/trailer-processing' },
    { section: 'Main', name: 'BOL Edit', path: '/bol-edit' },
    { section: 'Main', name: 'Dpk Open Orders', path: '/dpk-open-order' },
    { section: 'Main', name: 'Supervisor Modification', path: '/supervisor-modification' },

    { section: 'Reports', name: 'Document History', path: '/reports/bol-history' },
    { section: 'Reports', name: 'Confirmation Summary', path: '/reports/confirmation-summary' },
    { section: 'Reports', name: 'Carrier Matrix', path: '/reports/carrier-matrix' },
    { section: 'Reports', name: 'Outbound Duration Report', path: '/reports/outbound-duration-report' },
    { section: 'Reports', name: 'Appointment Report', path: '/reports/appointment-report' },
    { section: 'Reports', name: 'Shortage/Open Order Report', path: '/reports/adhoc-order-report' },

    { section: 'Settings', name: 'Slot Configuration', path: '/settings/slot-configuration' },
    { section: 'Settings', name: 'Check-In Time Configuration', path: '/settings/checkin-time-configuration' },
    { section: 'Settings', name: 'Email Configuration', path: '/settings/email-configuration' },
    { section: 'Settings', name: 'Carrier SCAC', path: '/settings/carrier-scac' },
    { section: 'Settings', name: 'Report Jobs', path: '/settings/report-jobs' },
    { section: 'Settings', name: 'Report Builder', path: '/settings/report-builder' },
    { section: 'Settings', name: 'User Signature', path: '/settings/user-signature' },
    { section: 'Settings', name: 'TV Screens', path: '/settings/tv-screens' },
    { section: 'Settings', name: 'Role Configuration', path: '/settings/role-configuration' },
];

for (const p of PAGES) {
    test(`${p.section} › ${p.name} opens without errors`, async ({ page }, testInfo) => {
        // Collect problems while the page loads
        const crashes: string[] = [];
        const serverErrors: string[] = [];
        page.on('pageerror', (err) => crashes.push(err.message));
        page.on('response', (res) => {
            const type = res.request().resourceType();
            if (res.status() >= 500 && (type === 'fetch' || type === 'xhr')) {
                serverErrors.push(`${res.status()} ${res.url()}`);
            }
        });

        // 1. Open the page
        const response = await page.goto(p.path);
        expect(response?.status(), 'Page should load (no 4xx/5xx)').toBeLessThan(400);

        // 2. Let the data finish loading (some pages keep live connections, so cap the wait)
        await page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => {});

        // 3. We should still be logged in and on the page we asked for
        await expect(page, 'Session was lost — got sent to login').not.toHaveURL(/\/login/);
        expect(new URL(page.url()).pathname, `Was redirected away from ${p.path} (missing permission?)`).toContain(
            p.path
        );

        // 4. The app's crash / not-found screens must not be showing
        await expect(page.getByText('An unexpected error occurred')).toHaveCount(0);
        await expect(page.getByText('Page not found')).toHaveCount(0);

        // 5. Save a screenshot in the report for a quick visual check
        await testInfo.attach(`${p.name}`, { body: await page.screenshot({ fullPage: false }), contentType: 'image/png' });

        // 6. Report background problems (recorded as failures, but the test still finishes)
        expect.soft(crashes, 'JavaScript errors on the page').toEqual([]);
        expect.soft(serverErrors, 'Server (5xx) errors from the API').toEqual([]);
    });
}
