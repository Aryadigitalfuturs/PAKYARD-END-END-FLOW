import { test as base, expect } from '@playwright/test';
import { addFriendlyFailure } from './friendly-errors';

/**
 * Use this `test` instead of the one from '@playwright/test'.
 * It tells PAKYARD the "What's new / PakPal" announcement and the Appointments tour
 * were already seen, so those pop-ups never cover the page during a test.
 */
export const test = base.extend({
    page: async ({ page, headless }, use) => {
        // Visible runs: force the browser window to the top-left of the screen at a size that fits a laptop,
        // whatever position Chrome picked itself (it can open half off the right edge)
        if (!headless) {
            try {
                const viewport = page.viewportSize() ?? { width: 1280, height: 700 };
                const cdp = await page.context().newCDPSession(page);
                const { windowId } = await cdp.send('Browser.getWindowForTarget');
                await cdp.send('Browser.setWindowBounds', {
                    windowId,
                    bounds: { left: 0, top: 0, width: viewport.width + 2, height: viewport.height + 90, windowState: 'normal' },
                });
            } catch {
                // not Chrome / not supported — the window just stays where it opened
            }
        }
        await page.addInitScript(() => {
            try {
                localStorage.setItem('pakpal-whats-new-v1', '1');
                localStorage.setItem('pakyard-appointments-tour-v1', '1');
            } catch {
                // storage not available on this page (e.g. about:blank) — nothing to do
            }
        });

        // Backup: if another tour or announcement appears, close it before the next click
        await page.addLocatorHandler(page.getByText('Skip', { exact: true }), async (button) => {
            await button.click();
        });
        await page.addLocatorHandler(page.getByText('Later', { exact: true }), async (button) => {
            await button.click();
        });

        await use(page);
    },
});

// When a test fails, add a plain-language "What went wrong / Where / What to check" box to the HTML report
test.afterEach(async ({}, testInfo) => {
    addFriendlyFailure(testInfo);
});

export { expect };
