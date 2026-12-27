import { test as base, expect } from '@playwright/test';
import { addFriendlyFailure } from './friendly-errors';

/**
 * Use this `test` instead of the one from '@playwright/test'.
 * It tells PAKYARD the "What's new / PakPal" announcement and the Appointments tour
 * were already seen, so those pop-ups never cover the page during a test.
 */
export const test = base.extend({
    page: async ({ page }, use) => {
        await page.addInitScript(() => {
            try {
                localStorage.setItem('pakpal-whats-new-v1', '1');
                localStorage.setItem('pakyard-appointments-tour-v1', '1');
            } catch {
                // storage not available on this page (e.g. about:blank) — nothing to do
            }
        });

        // The floating "Ask the helper" bubble sits on top of dropdown options and steals clicks — hide it
        await page.addInitScript(() => {
            // Set styles through the DOM (not a <style> tag) so the site's CSP can't block it
            const hide = () => {
                document.querySelectorAll<HTMLElement>('[data-helper-agent="true"]').forEach((el) => {
                    el.style.setProperty('display', 'none', 'important');
                    el.style.setProperty('pointer-events', 'none', 'important');
                });
            };
            const start = () => {
                hide();
                new MutationObserver(hide).observe(document.documentElement, { childList: true, subtree: true });
            };
            if (document.documentElement) start();
            else document.addEventListener('DOMContentLoaded', start);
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
