import type { Locator, Page } from '@playwright/test';

/** Generic UI helpers shared by every spec. Nothing in here is specific to one PAKYARD page. */

/** e.g. "1120-0915" (month, day, hour, minute) — makes trailer and seal numbers unique per run. */
export function stamp() {
    const n = new Date();
    const two = (x: number) => String(x).padStart(2, '0');
    return `${two(n.getMonth() + 1)}${two(n.getDate())}${two(n.getHours())}${two(n.getMinutes())}`;
}

/** Waits for the page to stop loading. Never fails — a busy page must not stop a test. */
export async function settle(page: Page) {
    await page.waitForLoadState('networkidle').catch(() => {});
}

/** True if the element becomes visible within `timeout` ms (never throws). */
export async function appears(locator: Locator, timeout = 5_000) {
    return locator.waitFor({ state: 'visible', timeout }).then(() => true, () => false);
}

/**
 * Clicks a visible dropdown option.
 * The roaming "Ask the helper" mascot can float on top of an option and swallow the click, so the click is
 * tried at the far-left edge first (where the mascot is not) and then at a few other spots.
 */
export async function clickOption(page: Page, name: string | RegExp, opts: { exact?: boolean; first?: boolean } = {}) {
    const options = page.getByRole('option', typeof name === 'string' ? { name, exact: opts.exact ?? true } : { name }).filter({ visible: true });
    const option = opts.first ? options.first() : options;
    const spots = [{ x: 8, y: 8 }, { x: 40, y: 8 }, { x: 200, y: 8 }];
    for (let i = 0; i < spots.length; i++) {
        const last = i === spots.length - 1;
        try {
            await option.click({ position: spots[i], timeout: last ? 30_000 : 4_000 });
            return;
        } catch (error) {
            if (last) throw error;
        }
    }
}

/** Opens the dropdown showing `placeholder` inside `scope`, then picks `option` by its exact name. */
export async function chooseFromDropdown(page: Page, scope: Locator, placeholder: string | RegExp, option: string | RegExp) {
    await scope.getByRole('combobox').filter({ hasText: placeholder }).click();
    await clickOption(page, option);
}
