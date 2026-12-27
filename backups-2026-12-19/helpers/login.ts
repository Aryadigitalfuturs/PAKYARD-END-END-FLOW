import { expect, Page } from '@playwright/test';

/** Fills in the PAKYARD login form and presses "Log In". */
export async function fillLoginForm(page: Page, username: string, password: string) {
    await page.goto('/login');
    await page.locator('#username').fill(username);
    await page.locator('#password').fill(password);
    await page.getByRole('button', { name: 'Log In' }).click();
}

/**
 * Logs in fully: handles the "Select Facility" screen if it appears,
 * and stops with a clear message if the login is rejected.
 */
export async function loginAs(page: Page, username: string, password: string, facility?: string) {
    await fillLoginForm(page, username, password);

    // Wait until we leave the login page, or the login page shows an error
    await page.waitForURL((url) => !url.pathname.startsWith('/login') || url.searchParams.has('error'), {
        timeout: 45_000,
    });

    const url = new URL(page.url());
    if (url.searchParams.has('error')) {
        throw new Error(`Login was rejected: "${url.searchParams.get('error')}". Check the username/password in .env`);
    }
    if (url.pathname.startsWith('/reset-password')) {
        throw new Error(
            'This account must change its password first. Log in once by hand, set a new password, update .env, and run again.'
        );
    }

    await finishLogin(page, facility);
}

/**
 * Logs in with the "Microsoft" (company SSO) button.
 *
 * - First time: YOU type your Microsoft email/password and approve the sign-in
 *   (e.g. Authenticator app) in the browser window. Tick/answer "Stay signed in? → Yes".
 * - Later times: Microsoft remembers you, and the robot clicks your account
 *   and "Yes" by itself — nothing to type.
 *
 * It waits up to 5 minutes for the sign-in to finish.
 */
export async function loginWithMicrosoft(page: Page, facility?: string) {
    await page.goto('/login');
    const appHost = new URL(page.url()).hostname; // e.g. dev.pakyard.drinkpak.com

    // Already logged in? PAKYARD then sends us from /login straight into the app.
    const microsoftButton = page.getByRole('button', { name: 'Microsoft' });
    await Promise.race([
        microsoftButton.waitFor({ timeout: 30_000 }),
        page.waitForURL((url) => !url.pathname.startsWith('/login'), { timeout: 30_000 }),
    ]).catch(() => {});
    if (!new URL(page.url()).pathname.startsWith('/login')) {
        console.log('✅ Already logged in to PAKYARD — no Microsoft sign-in needed.');
        await finishLogin(page, facility);
        return;
    }

    await microsoftButton.click();
    // Make sure we actually went to Microsoft before waiting to come back
    await page.waitForURL((url) => url.hostname !== appHost, { timeout: 30_000 });

    console.log('\n👉 Microsoft sign-in opened. If it asks for your email/password, please type them in the browser window (you have 5 minutes).');
    console.log('   Do NOT close the window — it closes by itself when done.\n');

    const isBackOnPakyard = () => {
        const url = new URL(page.url());
        return (
            url.hostname === appHost &&
            ((!url.pathname.startsWith('/login') && url.pathname !== '/') || url.searchParams.has('error'))
        );
    };

    const deadline = Date.now() + 5 * 60_000;
    while (!isBackOnPakyard()) {
        if (page.isClosed()) {
            throw new Error('The sign-in window was closed before the login finished. Please run again and leave the window open.');
        }
        if (Date.now() > deadline) {
            throw new Error('Microsoft sign-in was not finished within 5 minutes. Please run again.');
        }
        if (new URL(page.url()).hostname.endsWith('microsoftonline.com')) {
            await clickMicrosoftShortcuts(page);
        }
        await page.waitForTimeout(1_000).catch(() => {});
    }

    const url = new URL(page.url());
    if (url.searchParams.has('error')) {
        throw new Error(`Microsoft login was rejected by PAKYARD: "${url.searchParams.get('error')}"`);
    }

    await finishLogin(page, facility);
}

/**
 * On Microsoft's pages, clicks the "easy" buttons for you when they appear:
 *  - "Pick an account": clicks your already-remembered account
 *  - "Stay signed in?": clicks Yes (so Microsoft remembers you next time)
 * Anything else (typing email/password, phone approval) is left to you.
 */
async function clickMicrosoftShortcuts(page: Page) {
    try {
        // "Pick an account" — remembered accounts are tiles; skip "Use another account"
        const accountTile = page
            .locator(
                '#tilesHolder [role="button"], #tilesHolder [role="listitem"], #tilesHolder [data-test-id], ' +
                    '[data-testid="accountTile"], [role="button"]:has-text("@"), [role="listitem"]:has-text("@")'
            )
            .filter({ hasNotText: /use another account/i })
            .first();
        if (await accountTile.isVisible({ timeout: 200 })) {
            await accountTile.click();
            return;
        }

        // "Stay signed in?" → Yes
        if (await page.getByText('Stay signed in?').isVisible({ timeout: 200 })) {
            const dontAsk = page.locator('#KmsiCheckboxField');
            if (await dontAsk.isVisible({ timeout: 200 })) await dontAsk.check().catch(() => {});
            await page.locator('#idSIButton9').click();
        }
    } catch {
        // Page changed while we were looking — just try again next second
    }
}

/**
 * Handles the "Select Facility" screen (if shown) and checks we got inside PAKYARD.
 * (Password login lands on Home; Microsoft login usually lands on Dashboard — both are fine.)
 */
async function finishLogin(page: Page, facility?: string) {
    const isInsideApp = (url: URL) =>
        !url.pathname.startsWith('/login') && !url.pathname.startsWith('/select-facility') && url.pathname !== '/';

    await page.waitForURL((url) => url.pathname.startsWith('/select-facility') || isInsideApp(url), {
        timeout: 45_000,
    });

    if (new URL(page.url()).pathname.startsWith('/select-facility')) {
        await page.getByRole('combobox').click();
        const option = facility
            ? page.getByRole('option', { name: facility, exact: false }).first()
            : page.getByRole('option').first();
        await option.click();
        await page.getByRole('button', { name: 'Continue' }).click();
    }

    await page.waitForURL(isInsideApp, { timeout: 45_000 });
    await expect(page).not.toHaveURL(/\/(login|select-facility)/);
}

/**
 * Makes sure the test is really logged in before it starts.
 *
 * PAKYARD sometimes refuses a freshly saved login the very first time it is used and
 * shows "Session Expired". If that happens, this signs in again (inside the test's own
 * browser window) and carries on, instead of the test waiting a minute and failing.
 */
export async function ensureLoggedIn(page: Page, facility?: string) {
    const onLoginPage = () => new URL(page.url()).pathname.startsWith('/login');
    for (let attempt = 1; attempt <= 2; attempt++) {
        await page.goto('/home');
        await page.waitForLoadState('networkidle').catch(() => {});
        if (!onLoginPage()) return;

        console.log(`⚠️ PAKYARD showed the login screen (attempt ${attempt}) — signing in again.`);
        const username = process.env.DRINKPAK_USERNAME;
        const password = process.env.DRINKPAK_PASSWORD;
        if (username && password) await loginAs(page, username, password, facility);
        else await loginWithMicrosoft(page, facility);
        // Keep the fresh login, so the next run starts with a login that works (instead of signing in again)
        await page.context().storageState({ path: '.auth/drinkpak.json' }).catch(() => {});
    }
    await page.goto('/home');
    await page.waitForLoadState('networkidle').catch(() => {});
    if (onLoginPage()) {
        throw new Error('Session was lost — PAKYARD keeps sending the test to login even after signing in again.');
    }
}
