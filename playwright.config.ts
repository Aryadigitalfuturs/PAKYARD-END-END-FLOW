import { defineConfig, devices } from '@playwright/test';
import 'dotenv/config';

/**
 * Playwright settings for PAKYARD.
 * The website address and logins come from the `.env` file in this folder.
 */
export default defineConfig({
    testDir: './tests',
    timeout: 90_000, // max time for one test
    expect: { timeout: 20_000 }, // max time to wait for something to appear
    fullyParallel: false,
    workers: 2, // open 2 browser windows at once (gentle on the dev server)
    retries: 1, // re-try a failed test once, to rule out a slow network blip
    reporter: [['list'], ['html', { open: 'never' }]],

    use: {
        baseURL: process.env.PAKYARD_URL || 'https://dev.pakyard.drinkpak.com',
        viewport: { width: 1440, height: 900 },
        screenshot: 'only-on-failure',
        video: 'retain-on-failure',
        trace: 'retain-on-failure',
        actionTimeout: 30_000, // a click/fill gives up after 30s instead of waiting forever
    },

    projects: [
        // Step 1: log in once and remember the session
        // (never retried, so you only ever get ONE Microsoft sign-in)
        { name: 'setup', testMatch: /auth\.setup\.ts/, retries: 0 },

        // Login screen checks (runs logged-out). Waits until the sign-in above is done,
        // so these windows don't pop up while you are signing in to Microsoft.
        {
            name: 'login-page',
            testMatch: /login\.spec\.ts/,
            dependencies: ['setup'],
            use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } },
        },

        // Everything a DrinkPak (internal) user can open — reuses the saved login
        {
            name: 'drinkpak',
            testMatch: /(smoke|inbound-flow)\.spec\.ts/,
            dependencies: ['setup'],
            use: {
                ...devices['Desktop Chrome'],
                viewport: { width: 1440, height: 900 },
                storageState: '.auth/drinkpak.json',
            },
        },
    ],
});
