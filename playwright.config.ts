import { defineConfig, devices } from '@playwright/test';
import 'dotenv/config';

// When you watch the test (--headed / --ui) the browser window must fit a laptop screen,
// so the page is smaller. Hidden runs keep the larger size.
const watching = process.argv.includes('--headed') || process.argv.includes('--ui');
// 1280x700 + the browser's toolbar (~85px) fits a MacBook Air screen even when the Dock / other windows take space
const VIEWPORT = watching ? { width: 1280, height: 700 } : { width: 1440, height: 900 };
// Open the visible browser window in the top-left corner so it is never pushed off the right edge of the screen
const WINDOW_ARGS = watching ? ['--window-position=0,0', `--window-size=${VIEWPORT.width},${VIEWPORT.height + 90}`] : [];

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
    // list = progress in the terminal, html = full technical report, dashboard = one-page summary (dashboard-report/index.html)
    reporter: [['list'], ['html', { open: 'never' }], ['./reporters/dashboard-reporter.ts']],

    use: {
        baseURL: process.env.PAKYARD_URL || 'https://dev.pakyard.drinkpak.com',
        viewport: VIEWPORT,
        screenshot: 'only-on-failure',
        video: 'retain-on-failure',
        trace: 'retain-on-failure',
        launchOptions: { args: WINDOW_ARGS },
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
            use: { ...devices['Desktop Chrome'], viewport: VIEWPORT },
        },

        // Everything a DrinkPak (internal) user can open — reuses the saved login
        {
            name: 'drinkpak',
            testMatch: /(smoke|inbound-flow|outbound-flow)\.spec\.ts/,
            dependencies: ['setup'],
            use: {
                ...devices['Desktop Chrome'],
                viewport: VIEWPORT,
                storageState: '.auth/drinkpak.json',
            },
        },
    ],
});
