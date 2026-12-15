# PAKYARD automated tests (Playwright)

These tests open a real Chrome browser, use the PAKYARD website the way a person would, and report anything that's broken.

## One-time setup (already done on this Mac)
1. Node.js installed (`brew install node`)
2. In this folder: `npm install` and `npx playwright install chromium`

## Before your first run
Open the `.env` file in this folder and fill in a **DrinkPak Admin test account**:
```
DRINKPAK_USERNAME=your-test-user
DRINKPAK_PASSWORD=your-test-password
```
Keep `.env` private. Don't paste it into chat or email.

## Running the tests
Open a terminal in this folder (`PAKYARD/pakyard-e2e`), then:

| Command | What it does |
|---|---|
| `npm test` | Run everything (hidden browser) |
| `npm run test:watch` | Run everything and **watch** the browser do it |
| `npm run test:ui` | Opens Playwright's visual app: pick tests, click to run, step through |
| `npm run test:login` | Only the login screen checks |
| `npm run test:smoke` | Only the "open every page" check |
| `npm run report` | Open the last results in your web browser (with screenshots) |

## What is tested
**Login page** (`tests/login.spec.ts`)
- Username, password, Log In and Forgot Password are shown
- Empty form shows "Username is required" / "Password is required"
- A wrong login is rejected
- The password field is hidden
- A logged-out visitor is sent to the login page
- The DrinkPak test user can log in and reach Home

**Menu smoke test** (`tests/smoke.spec.ts`): opens each of 34 DrinkPak pages (Home, Dashboard, Appointments, Internal BOL, Internal Fleet, Parking/Door, Reports, Settings…) and checks:
- the page loads and you are still logged in
- you weren't redirected away (which usually means a permission problem)
- the "An unexpected error occurred" or "Page not found" screen isn't showing
- no JavaScript crashes and no server (5xx) errors happened in the background
- a screenshot of each page is saved in the report

## Reading results
- ✓ = passed, ✘ = failed, - = skipped
- For a failure, run `npm run report`, click the failed test, and you'll see the error message, a screenshot, a video and a step-by-step "trace".
- A failed test is retried once automatically, so a failure is usually real.

## Adding a page to the smoke test
In `tests/smoke.spec.ts`, add one line to the `PAGES` list, e.g.
`{ section: 'Main', name: 'My New Page', path: '/my-new-page' },`

## Changing the website
Change `PAKYARD_URL` in `.env` (for example, to the QA site address).
