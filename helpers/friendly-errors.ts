import fs from 'fs';
import type { TestInfo } from '@playwright/test';

/**
 * Turns a technical Playwright error into plain language for the HTML report.
 * The technical error is still shown below it, for developers.
 *
 * To teach it a new error: add one entry to RULES (a word/phrase to look for, and what to say).
 */

const stripColours = (s: string) => s.replace(/\u001b\[[0-9;]*m/g, '');

/** "getByRole('button', { name: 'Verify Seal' })" → the button "Verify Seal" */
function readable(locator: string): string {
    const role = locator.match(/getByRole\('(\w+)'(?:,\s*\{\s*name:\s*(?:'([^']+)'|\/([^/]+)\/))?/);
    if (role) return `the ${role[1]}${role[2] || role[3] ? ` "${role[2] ?? role[3]}"` : ''}`;
    const text = locator.match(/getByText\('([^']+)'|getByText\(\/([^/]+)\//);
    if (text) return `the text "${text[1] ?? text[2]}"`;
    const placeholder = locator.match(/getByPlaceholder\('([^']+)'/);
    if (placeholder) return `the field "${placeholder[1]}"`;
    const heading = locator.match(/heading', \{ name: (?:'([^']+)'|\/([^/]+)\/)/);
    if (heading) return `the heading "${heading[1] ?? heading[2]}"`;
    return 'an item on the page';
}

type Rule = { when: RegExp; say: (m: RegExpMatchArray) => { what: string; check: string } };

const RULES: Rule[] = [
    {
        when: /Was redirected away from (\S+)/,
        say: (m) => ({
            what: `The page ${m[1]} did not open. PAKYARD sent the test user to a different page instead.`,
            check: 'Usually the test user has no permission for that page, or the page has been moved or renamed. Check the user\'s role, then the menu.',
        }),
    },
    {
        when: /session=expired|Session was lost|sent to login|waitForResponse.*check-in-list/i,
        say: () => ({
            what: 'PAKYARD logged the test user out in the middle of the test.',
            check: 'The saved login has expired. Run "npm run login" to sign in again, then run the test again.',
        }),
    },
    {
        when: /unexpected error occurred|Page not found/i,
        say: () => ({
            what: 'The page opened but PAKYARD showed an error screen ("An unexpected error occurred" or "Page not found").',
            check: 'Open the screenshot below. If the page fails for a real user too, report it to the developers with the screenshot.',
        }),
    },
    {
        when: /JavaScript|pageerror|crash/i,
        say: () => ({
            what: 'The page opened but something on it crashed in the background.',
            check: 'Report it to the developers with the screenshot and the technical error below.',
        }),
    },
    {
        when: /5\d\d https?:\/\//,
        say: () => ({
            what: 'The page opened, but the server answered with an error while loading its data (a "5xx" error).',
            check: 'This is a server problem, not a test problem. Check whether the DEV site is up, then report it to the developers.',
        }),
    },
    {
        when: /PAKYARD refused the appointment for Receipt (\S+): (.*)/,
        say: (m) => ({
            what: `PAKYARD refused to book the appointment for receipt ${m[1]}. Its reason: "${m[2].trim()}".`,
            check: 'Check the receipt ID in test-data/inbound-appointments.json (is it valid, and not already used?). Then try again.',
        }),
    },
    {
        when: /No free time slot found for (\S+)/,
        say: (m) => ({
            what: `No time slot could be booked for receipt ${m[1]}, today or tomorrow.`,
            check: 'The calendar may be full or closed. Try again at another time, or pick a different building or day.',
        }),
    },
    {
        when: /Small Package carrier/i,
        say: () => ({
            what: 'The carrier chosen in the test data is a Small Package carrier, which this flow does not support.',
            check: 'Open test-data/inbound-appointments.json and pick a normal carrier.',
        }),
    },
    {
        when: /PAKYARD said: (.*)/,
        say: (m) => ({
            what: `PAKYARD answered with an error: "${m[1].trim()}".`,
            check: 'Read the message above. It usually says what is wrong with the data or the step.',
        }),
    },
    {
        when: /status code (4\d\d|5\d\d)/,
        say: (m) => ({
            what: `The server turned down the request (code ${m[1]}).`,
            check: 'Code 4xx means PAKYARD did not accept the data sent. Code 5xx means a server problem. Report it with the technical error below.',
        }),
    },
    {
        when: /waiting for ([^\n]+)\n[\s\S]*?(?:Timeout|timeout)|Timeout \d+ms exceeded[\s\S]*?waiting for ([^\n]+)/,
        say: (m) => ({
            what: `The test waited for ${readable(m[1] ?? m[2] ?? '')} to appear on the screen, but it never did.`,
            check: 'Open the screenshot and video below to see what the page showed. The page may be slow, the item may have been renamed, or an earlier step did not finish.',
        }),
    },
    {
        when: /Timeout \d+ms exceeded|Test timeout/i,
        say: () => ({
            what: 'The test ran out of time before it finished.',
            check: 'The site may be slow. Run the test again. If it keeps happening, report it with the video below.',
        }),
    },
];

/** Finds the "N. Step name" the failure happened in, using the line of the error in the test file. */
function stepName(testInfo: TestInfo, line: number | undefined): string | null {
    if (!line) return null;
    try {
        const lines = fs.readFileSync(testInfo.file, 'utf8').split('\n');
        for (let i = Math.min(line, lines.length) - 1; i >= 0; i--) {
            const m = lines[i].match(/test\.step\(\s*['"`]([^'"`]+)['"`]/);
            if (m) return m[1];
        }
    } catch {
        // can't read the file — just leave the step out
    }
    return null;
}

/** Call this from an afterEach. Adds a plain-language box to the report when the test failed. */
export function addFriendlyFailure(testInfo: TestInfo) {
    if (testInfo.status === testInfo.expectedStatus || testInfo.status === 'skipped') return;

    const error = testInfo.errors[0];
    const text = stripColours(`${error?.message ?? ''}\n${error?.stack ?? ''}`);

    let say: { what: string; check: string } = {
        what: 'The test stopped because something on the page did not happen as expected.',
        check: 'Open the screenshot and video below to see what the page showed. If it is not clear, send the report to a developer.',
    };
    for (const rule of RULES) {
        const m = text.match(rule.when);
        if (m) {
            say = rule.say(m);
            break;
        }
    }

    const step = stepName(testInfo, error?.location?.line);
    testInfo.annotations.push({ type: '❌ What went wrong', description: say.what });
    if (step) testInfo.annotations.push({ type: '📍 Where', description: `Step "${step}"` });
    testInfo.annotations.push({ type: '🔎 What to check', description: say.check });
}
