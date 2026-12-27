import { test as setup, chromium } from '@playwright/test';
import fs from 'fs';
import { loginAs, loginWithMicrosoft } from '../helpers/login';

/** The saved PAKYARD login that the other tests reuse (PAKYARD keeps a Microsoft login ~7 days). */
const SESSION_FILE = '.auth/drinkpak.json';

/**
 * A private browser profile just for these tests, so Microsoft remembers your
 * account (like your normal Chrome does). You type your Microsoft password once;
 * after that, signing in again is automatic.
 */
const MICROSOFT_PROFILE_DIR = '.auth/microsoft-profile';

/**
 * Logs in once as the DrinkPak user and saves the session,
 * so the other tests start already logged in.
 *
 * 1. If the saved login from an earlier run still works, it is reused (no login at all).
 * 2. If DRINKPAK_USERNAME / DRINKPAK_PASSWORD are filled in .env, it logs in with those.
 * 3. Otherwise it signs in with Microsoft, using the remembered Microsoft account.
 */
setup('log in as DrinkPak user', async ({ browser, baseURL }) => {
    setup.setTimeout(6 * 60_000); // leave time to sign in to Microsoft by hand the first time
    const facility = process.env.DRINKPAK_FACILITY || undefined;

    // 1. Try the saved login first
    if (fs.existsSync(SESSION_FILE)) {
        const context = await browser.newContext({ storageState: SESSION_FILE, baseURL });
        const check = await context.newPage();
        await check.goto('/home');
        await check.waitForLoadState('networkidle').catch(() => {});
        const stillLoggedIn = !new URL(check.url()).pathname.startsWith('/login');
        await context.close();
        if (stillLoggedIn) {
            console.log('✅ Reusing your saved login.');
            return;
        }
        console.log('Saved login has expired — signing in again.');
    }

    const username = process.env.DRINKPAK_USERNAME;
    const password = process.env.DRINKPAK_PASSWORD;

    if (username && password) {
        // 2. Username + password from .env
        const context = await browser.newContext({ baseURL });
        const page = await context.newPage();
        await loginAs(page, username, password, facility);
        await context.storageState({ path: SESSION_FILE });
        await context.close();
    } else {
        // 3. Microsoft SSO — always in a visible window, using the remembered Microsoft profile
        const context = await chromium.launchPersistentContext(MICROSOFT_PROFILE_DIR, {
            headless: false,
            baseURL,
            viewport: { width: 1280, height: 860 },
        });
        try {
            const page = context.pages()[0] ?? (await context.newPage());
            await loginWithMicrosoft(page, facility);
            await context.storageState({ path: SESSION_FILE });
        } finally {
            await context.close().catch(() => {});
        }
    }

    console.log('✅ Login saved — the tests will reuse it until PAKYARD logs you out (about 7 days).');
});
