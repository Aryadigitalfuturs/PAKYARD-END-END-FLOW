import fs from 'fs';
import path from 'path';
import type { FullConfig, FullResult, Reporter, TestCase, TestResult, TestStep } from '@playwright/test/reporter';

/**
 * Builds a one-file dashboard after every run: dashboard-report/index.html
 *   - Pass / Fail / Flaky / Skipped cards (click one to filter the test list)
 *   - the inbound flow stage by stage (click a stage to jump to its step)
 *   - plain-language reasons for failures, with the screenshot shown inside the page
 *   - every test with all its steps, retries, notes and links to videos/traces
 *   - a trend chart of the last runs, "new" vs "still failing", dark/light mode,
 *     "Copy summary for Teams", JSON download and Print / PDF
 *
 * To add or rename a stage: edit STAGES below. "steps" are the numbers of the
 * test.step('N. …') blocks in tests/inbound-flow.spec.ts that belong to the stage.
 *
 * The previous (simpler) version of this file is kept next to it as
 * dashboard-reporter.original.ts.bak
 */

type StageStatus = 'passed' | 'failed' | 'not-run';
type Status = 'passed' | 'failed' | 'skipped' | 'flaky';

const STAGES: { name: string; steps: number[] }[] = [
    { name: 'Login', steps: [] }, // taken from the sign-in (setup) test
    { name: 'Appointment', steps: [1] },
    { name: 'Check In', steps: [2, 3] }, // check-in + dock door
    { name: 'Seal', steps: [4] },
    { name: 'Inspection', steps: [5] },
    { name: 'Upload Document', steps: [6] },
    { name: 'Unloading', steps: [7] },
    { name: 'Document Verification', steps: [8] },
    { name: 'Check Out', steps: [9] },
];

const MAX_EMBED_BYTES = 1_500_000; // screenshots bigger than this are linked, not embedded

type StepRec = { n: number | null; title: string; depth: number; durationMs: number; error: string };
type Attempt = { retry: number; status: string; durationMs: number; error: string; startedAt: string };
type Shot = { name: string; dataUri?: string; href: string };

type Rec = {
    id: string;
    idx: number;
    title: string;
    project: string;
    file: string;
    line: number;
    status: Status;
    durationMs: number;
    startedAt: string;
    worker: number;
    errorText: string;
    friendly: { what?: string; where?: string; check?: string };
    annotations: { type: string; description: string }[];
    links: { label: string; href: string }[];
    shots: Shot[];
    steps: StepRec[];
    attempts: Attempt[];
};

type HistoryEntry = {
    when: string;
    total: number;
    passed: number;
    failed: number;
    skipped: number;
    flaky?: number;
    durationMs: number;
    failedTests?: string[];
};

const strip = (s: string) => s.replace(/\u001b\[[0-9;]*m/g, '');
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const dur = (ms: number) => {
    if (ms < 1000) return `${Math.round(ms)} ms`;
    const s = Math.round(ms / 1000);
    return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
};
const when = (d: Date | string) => new Date(d).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
const firstLine = (s: string) => s.split('\n').map((l) => l.trim()).find(Boolean) ?? '';

const LABEL: Record<string, string> = { passed: 'Passed', flaky: 'Passed after retry', failed: 'Failed', skipped: 'Skipped', 'not-run': 'Not run' };
const ICON: Record<string, string> = { passed: '✓', flaky: '↻', failed: '✕', skipped: '–', 'not-run': '–' };
const CLS: Record<string, string> = { passed: 'ok', flaky: 'warn', failed: 'bad', skipped: 'mute', 'not-run': 'mute' };
const chip = (s: string) => `<span class="chip ${CLS[s]}"><span aria-hidden="true">${ICON[s]}</span>${LABEL[s]}</span>`;

class DashboardReporter implements Reporter {
    private config!: FullConfig;
    private startedAt = new Date();
    private records = new Map<string, Rec>();
    private outDir = path.resolve(process.cwd(), 'dashboard-report');

    onBegin(config: FullConfig) {
        this.config = config;
        this.startedAt = new Date();
    }

    onTestEnd(test: TestCase, result: TestResult) {
        // Retries call this again for the same test — the last attempt wins, earlier ones are kept in "attempts"
        const failed = result.status === 'failed' || result.status === 'timedOut' || result.status === 'interrupted';
        const status: Status = result.status === 'skipped' ? 'skipped' : failed ? 'failed' : result.retry > 0 ? 'flaky' : 'passed';
        const errorText = strip(result.errors.map((e) => e.message ?? '').join('\n\n')).trim();

        // All test.step blocks; the numbered ones ("4. Seal") drive the stage view
        const steps: StepRec[] = [];
        const walk = (list: TestStep[], depth: number) => {
            for (const s of list) {
                const isStep = s.category === 'test.step';
                if (isStep) {
                    const m = s.title.match(/^(\d+)\.\s/);
                    steps.push({
                        n: m ? Number(m[1]) : null,
                        title: s.title,
                        depth,
                        durationMs: s.duration,
                        error: s.error ? strip(s.error.message ?? '').trim() : '',
                    });
                }
                walk(s.steps, isStep ? depth + 1 : depth);
            }
        };
        walk(result.steps, 0);

        const ann = (needle: string) => test.annotations.find((a) => a.type.includes(needle))?.description;
        const links: Rec['links'] = [];
        const shots: Shot[] = [];
        for (const a of result.attachments) {
            if (!a.path) continue;
            const href = encodeURI(path.relative(this.outDir, a.path).split(path.sep).join('/'));
            const label = a.name === 'screenshot' ? 'Screenshot' : a.name === 'video' ? 'Video' : a.name === 'trace' ? 'Trace' : '';
            if (label) links.push({ label, href });
            if (a.contentType?.startsWith('image/')) {
                let dataUri: string | undefined;
                try {
                    if (fs.statSync(a.path).size <= MAX_EMBED_BYTES) dataUri = `data:${a.contentType};base64,${fs.readFileSync(a.path).toString('base64')}`;
                } catch {
                    /* file missing: link only */
                }
                shots.push({ name: a.name, dataUri, href });
            }
        }

        const attempt: Attempt = {
            retry: result.retry,
            status: result.status,
            durationMs: result.duration,
            error: firstLine(errorText),
            startedAt: result.startTime.toISOString(),
        };

        this.records.set(test.id, {
            id: test.id,
            idx: 0,
            title: test.titlePath().slice(3).join(' › ') || test.title,
            project: test.parent.project()?.name ?? '',
            file: path.basename(test.location.file),
            line: test.location.line,
            status,
            durationMs: result.duration,
            startedAt: result.startTime.toISOString(),
            worker: result.workerIndex,
            errorText,
            friendly: { what: ann('What went wrong'), where: ann('Where'), check: ann('What to check') },
            annotations: test.annotations.map((a) => ({ type: a.type, description: a.description ?? '' })),
            links,
            shots,
            steps,
            attempts: [...(this.records.get(test.id)?.attempts ?? []), attempt],
        });
    }

    async onEnd(result: FullResult) {
        const total = this.records.size;
        if (total === 0) {
            // Nothing ran (for example a "--list" run). Keep the last real dashboard instead of replacing it with an empty one.
            return;
        }

        const setup = [...this.records.values()].find((r) => r.project === 'setup' || /auth\.setup/.test(r.file));
        const flows = [...this.records.values()].filter((r) => /inbound-flow\.spec\.ts$/.test(r.file));
        const others = [...this.records.values()].filter((r) => !flows.includes(r) && r !== setup);
        const all = [...flows, ...(setup ? [setup] : []), ...others];
        all.forEach((r, i) => (r.idx = i));

        const count = (s: Status) => all.filter((r) => r.status === s).length;
        const nPassed = count('passed');
        const nFlaky = count('flaky');
        const nFailed = count('failed');
        const nSkipped = count('skipped');
        const nOk = nPassed + nFlaky;
        const rate = total ? Math.round((nOk / total) * 1000) / 10 : 0;
        const failures = all.filter((r) => r.status === 'failed');
        const flakies = all.filter((r) => r.status === 'flaky');
        const overallOk = nFailed === 0 && result.status !== 'failed' && total > 0;
        const runMs = Date.now() - this.startedAt.getTime();
        const finishedAt = new Date();

        // ---- stages for the inbound flow
        const loginStatus: StageStatus = !setup ? 'not-run' : setup.status === 'failed' ? 'failed' : setup.status === 'skipped' ? 'not-run' : 'passed';
        const stageOf = (r: Rec, idx: number) => {
            if (idx === 0) return { status: loginStatus, ms: setup?.durationMs ?? 0, target: setup ? `t${setup.idx}` : '' };
            const mine = r.steps.filter((s) => s.n !== null && STAGES[idx].steps.includes(s.n));
            if (!mine.length) return { status: 'not-run' as StageStatus, ms: 0, target: '' };
            const bad = mine.find((s) => s.error);
            return {
                status: (bad ? 'failed' : 'passed') as StageStatus,
                ms: mine.reduce((t, s) => t + s.durationMs, 0),
                target: `t${r.idx}-s${(bad ?? mine[0]).n}`,
            };
        };
        const failedStage = (r: Rec) => {
            const i = STAGES.findIndex((_, k) => stageOf(r, k).status === 'failed');
            return i >= 0 ? STAGES[i].name : '';
        };

        // ---- history (kept in history.json, last 15 real runs)
        const historyFile = path.join(this.outDir, 'history.json');
        let history: HistoryEntry[] = [];
        try {
            history = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
        } catch {
            history = [];
        }
        history = history.filter((h) => h.total > 0);
        const prev = history[history.length - 1];
        const prevFailed = new Set(prev?.failedTests ?? []);
        history.push({
            when: this.startedAt.toISOString(),
            total,
            passed: nPassed,
            failed: nFailed,
            skipped: nSkipped,
            flaky: nFlaky,
            durationMs: runMs,
            failedTests: failures.map((f) => f.title),
        });
        history = history.slice(-15);

        const site = (this.config.projects[0]?.use as { baseURL?: string } | undefined)?.baseURL ?? process.env.PAKYARD_URL ?? '';
        const projects = [...new Set(all.map((r) => r.project).filter(Boolean))];

        // ================= HTML pieces =================
        const donut = () => {
            const r = 54, c = 2 * Math.PI * r;
            const ok = (rate / 100) * c;
            return `<svg class="donut" viewBox="0 0 140 140" role="img" aria-label="${nOk} of ${total} tests passed">
<circle cx="70" cy="70" r="${r}" fill="none" stroke="${nFailed ? 'var(--bad)' : 'var(--line)'}" stroke-width="14"/>
<circle cx="70" cy="70" r="${r}" fill="none" stroke="var(--ok)" stroke-width="14" stroke-dasharray="${ok.toFixed(2)} ${(c - ok).toFixed(2)}" transform="rotate(-90 70 70)"/>
<text x="70" y="68" text-anchor="middle" class="d-num">${rate}%</text><text x="70" y="88" text-anchor="middle" class="d-lbl">pass rate</text></svg>`;
        };

        const deltaText = prev
            ? `Previous run (${esc(when(prev.when))}): ${prev.passed + (prev.flaky ?? 0)} of ${prev.total} passed, ${prev.failed} failed, took ${dur(prev.durationMs)}`
            : 'First run on record.';

        const kpi = (label: string, num: number | string, cls: string, filter: string) =>
            `<a class="kpi ${cls}" href="#tests" data-filter="${filter}"><span>${label}</span><strong>${num}</strong></a>`;

        // needs attention
        const attention = failures.length || flakies.length
            ? `<h3 class="h">Needs attention</h3><div class="card list">${[
                  ...failures.map((f) => {
                      const tag = prev ? (prevFailed.has(f.title) ? '<span class="chip bad">Still failing</span>' : '<span class="chip bad">New failure</span>') : '';
                      const at = failedStage(f) || f.steps.find((s) => s.error)?.title || '';
                      return `<a class="row" href="#fail-${f.idx}"><span class="chip bad"><span aria-hidden="true">✕</span><span class="sr">Failed</span></span><span class="grow"><b>${esc(f.title)}</b><small>${esc(f.project)} · ${esc(f.file)}${at ? ` · failed at <b>${esc(at)}</b>` : ''}</small><small class="why">${esc(f.friendly.what ?? firstLine(f.errorText))}</small></span>${tag}<span class="chev" aria-hidden="true">›</span></a>`;
                  }),
                  ...flakies.map(
                      (f) => `<a class="row" href="#t${f.idx}"><span class="chip warn"><span aria-hidden="true">↻</span><span class="sr">Passed after retry</span></span><span class="grow"><b>${esc(f.title)}</b><small>Needed ${f.attempts.length} attempts to pass. This test is unreliable (flaky).</small></span><span class="chev" aria-hidden="true">›</span></a>`,
                  ),
              ].join('')}</div>`
            : '';

        // inbound flow pipeline
        const pipeline = (f: Rec) =>
            `<div class="pipe">${STAGES.map((st, i) => {
                const s = stageOf(f, i);
                const inner = `<span class="nm">${esc(st.name)}</span><span class="sub">${s.status === 'not-run' ? 'Not run' : s.status === 'failed' ? '✕ Failed' : '✓ Passed'}${s.ms ? ` · ${dur(s.ms)}` : ''}</span>`;
                return s.target
                    ? `<a class="node ${CLS[s.status]}" href="#${s.target}" title="Jump to ${esc(st.name)}">${inner}</a>`
                    : `<span class="node ${CLS[s.status]}">${inner}</span>`;
            }).join('')}</div>`;

        const stageStats = STAGES.map((st, i) => {
            const cells = flows.map((f) => stageOf(f, i));
            const done = cells.filter((c) => c.status !== 'not-run');
            return {
                name: st.name,
                passed: cells.filter((c) => c.status === 'passed').length,
                failed: cells.filter((c) => c.status === 'failed').length,
                avg: done.length ? done.reduce((t, c) => t + c.ms, 0) / done.length : 0,
            };
        });
        const maxAvg = Math.max(1, ...stageStats.map((s) => s.avg));
        const slowestStage = stageStats.reduce((a, b) => (b.avg > a.avg ? b : a), stageStats[0]);

        const flowSection = flows.length
            ? `${flows
                  .map(
                      (f) => `<div class="card flow ${f.status === 'failed' ? 'has-fail' : ''}"><div class="flow-h"><div><b>${esc(f.title)}</b><div class="sub">${esc(f.file)} · ${dur(f.durationMs)}</div></div><div>${chip(f.status)} <a class="btn ghost" href="#t${f.idx}">Open details</a></div></div>${pipeline(f)}</div>`,
                  )
                  .join('')}
<h3 class="h">Where the time goes <span class="sub">average per stage</span></h3>
<div class="card scroll"><table class="tbl"><thead><tr><th>Stage</th><th class="n">Passed</th><th class="n">Failed</th><th class="n">Avg time</th><th class="bc"><span class="sr">Time</span></th></tr></thead><tbody>${stageStats
                  .map(
                      (s) => `<tr><td>${esc(s.name)}${s === slowestStage && s.avg > 0 ? ' <span class="chip mute">slowest</span>' : ''}</td><td class="n">${s.passed}</td><td class="n ${s.failed ? 'bad-text' : ''}">${s.failed}</td><td class="n">${s.avg ? dur(s.avg) : '–'}</td><td class="bc"><span class="meter"><i style="width:${(s.avg / maxAvg) * 100}%"></i></span></td></tr>`,
                  )
                  .join('')}</tbody></table></div>`
            : '<p class="sub">The inbound flow was not part of this run.</p>';

        // failures
        const failureCard = (r: Rec, n: number) => {
            const fr = r.friendly;
            const bad = r.steps.find((s) => s.error);
            const tag = prev ? (prevFailed.has(r.title) ? '<span class="chip bad">Still failing since previous run</span>' : '<span class="chip bad">New failure</span>') : '';
            const shot = r.shots.find((s) => s.name === 'screenshot') ?? r.shots[0];
            return `<article class="fail" id="fail-${r.idx}">
<header><h3><span class="idx">${n}</span>${esc(r.title)}</h3><div>${chip('failed')} ${tag}</div></header>
<p class="sub path">${esc(r.project)} · ${esc(r.file)}:${r.line} · ran ${dur(r.durationMs)}${r.attempts.length > 1 ? ` · ${r.attempts.length} attempts` : ''}${failedStage(r) ? ` · failed at <b>${esc(failedStage(r))}</b>` : ''}</p>
<div class="plain">
${fr.what ? `<p><b>What went wrong:</b> ${esc(fr.what)}</p>` : ''}
${fr.where || bad ? `<p><b>Where:</b> ${esc(fr.where ?? `Step "${bad?.title}"`)}</p>` : ''}
${fr.check ? `<p><b>What to check:</b> ${esc(fr.check)}</p>` : ''}
${!fr.what && !fr.where && !fr.check ? `<p><b>What went wrong:</b> ${esc(firstLine(r.errorText) || 'No error text recorded.')}</p>` : ''}
</div>
${shot ? `<h4>Screenshot at the moment of failure</h4>${shot.dataUri ? `<button type="button" class="zoom"><img src="${shot.dataUri}" alt="Screenshot of ${esc(r.title)} when it failed" loading="lazy"></button>` : `<p><a href="${shot.href}" target="_blank">Open screenshot</a> <span class="sub">(too large to embed)</span></p>`}` : ''}
<div class="actions">${r.links.filter((l) => l.label !== 'Screenshot').map((l) => `<a class="btn ghost" href="${l.href}" target="_blank">${l.label}</a>`).join('')}<a class="btn ghost" href="#t${r.idx}">All steps</a></div>
<div class="bh"><h4>Technical error <span class="sub">(for developers)</span></h4><button type="button" class="copy" data-copy="${esc(r.errorText)}">Copy</button></div>
<pre>${esc(r.errorText || 'No error text recorded.')}</pre>
</article>`;
        };

        // test cards
        const stepList = (r: Rec) => {
            if (!r.steps.length) return '<p class="sub">This test has no named steps.</p>';
            return `<ol class="steps">${r.steps
                .map((s) => {
                    const w = r.durationMs ? Math.max(2, Math.min(100, (s.durationMs / r.durationMs) * 100)) : 0;
                    const id = s.n !== null ? ` id="t${r.idx}-s${s.n}"` : '';
                    return `<li${id} class="${s.error ? 'bad' : ''}" style="--d:${s.depth}"><span class="ic" aria-label="${s.error ? 'Failed' : 'Passed'}">${s.error ? '✕' : '✓'}</span><div class="st">${esc(s.title)}${s.error ? `<p class="err">${esc(firstLine(s.error))}</p>` : ''}</div><span class="t">${dur(s.durationMs)}<i style="width:${w}%"></i></span></li>`;
                })
                .join('')}</ol>`;
        };
        const attemptList = (r: Rec) =>
            r.attempts.length > 1
                ? `<h4>Attempts</h4><ul class="attempts">${r.attempts
                      .map((a) => `<li>${a.retry === 0 ? 'First try' : `Retry ${a.retry}`}: <b class="${a.status === 'passed' ? 'ok-text' : 'bad-text'}">${esc(a.status)}</b> · ${dur(a.durationMs)}${a.error ? ` · <span class="sub">${esc(a.error)}</span>` : ''}</li>`)
                      .join('')}</ul>`
                : '';
        const testCard = (r: Rec) => {
            const isFlow = flows.includes(r);
            return `<details class="tc ${r.status}" id="t${r.idx}" data-status="${r.status}" data-project="${esc(r.project)}" data-dur="${Math.round(r.durationMs)}" data-text="${esc((r.title + ' ' + r.file + ' ' + r.project).toLowerCase())}"${r.status === 'failed' ? ' open' : ''}>
<summary>${chip(r.status)}<span class="nm">${esc(r.title)}<small>${esc(r.project)} · ${esc(r.file)}</small></span>${r.attempts.length > 1 ? `<span class="chip mute">${r.attempts.length} attempts</span>` : ''}<span class="dur">${dur(r.durationMs)}</span></summary>
<div class="body">
<dl class="meta"><div><dt>File</dt><dd>${esc(r.file)}:${r.line}</dd></div><div><dt>Project</dt><dd>${esc(r.project || '–')}</dd></div><div><dt>Started</dt><dd>${esc(when(r.startedAt))}</dd></div><div><dt>Duration</dt><dd>${dur(r.durationMs)}</dd></div><div><dt>Worker</dt><dd>#${r.worker}</dd></div></dl>
${isFlow ? `<h4>Flow</h4>${pipeline(r)}` : ''}
${r.status === 'failed' ? `<p class="more"><a href="#fail-${r.idx}">View what went wrong →</a></p>` : ''}
<h4>Steps</h4>${stepList(r)}
${attemptList(r)}
${r.annotations.length ? `<h4>Notes</h4><ul class="attempts">${r.annotations.map((a) => `<li><b>${esc(a.type)}</b>${a.description ? `: ${esc(a.description)}` : ''}</li>`).join('')}</ul>` : ''}
${r.links.length ? `<div class="actions">${r.links.map((l) => `<a class="btn ghost" href="${l.href}" target="_blank">${l.label}</a>`).join('')}</div>` : ''}
</div></details>`;
        };

        // trends
        const trend = () => {
            const W = 640, H = 150, pad = 22, n = history.length;
            const maxT = Math.max(1, ...history.map((h) => h.total));
            const maxD = Math.max(1, ...history.map((h) => h.durationMs));
            const bw = Math.min(34, (W - pad * 2) / n - 6);
            const x = (i: number) => pad + (i + 0.5) * ((W - pad * 2) / n);
            const bars = history
                .map((h, i) => {
                    const ok = h.passed + (h.flaky ?? 0), tot = h.total;
                    const hOk = ((H - 30) * ok) / maxT, hBad = ((H - 30) * h.failed) / maxT, hSk = ((H - 30) * h.skipped) / maxT;
                    const base = H - 20;
                    const tip = `${when(h.when)}: ${ok} of ${tot} passed, ${h.failed} failed, ${dur(h.durationMs)}`;
                    return `<g><title>${esc(tip)}</title>
<rect x="${(x(i) - bw / 2).toFixed(1)}" y="${(base - hOk).toFixed(1)}" width="${bw}" height="${hOk.toFixed(1)}" fill="var(--ok)" rx="2"/>
<rect x="${(x(i) - bw / 2).toFixed(1)}" y="${(base - hOk - hBad).toFixed(1)}" width="${bw}" height="${hBad.toFixed(1)}" fill="var(--bad)" rx="2"/>
<rect x="${(x(i) - bw / 2).toFixed(1)}" y="${(base - hOk - hBad - hSk).toFixed(1)}" width="${bw}" height="${hSk.toFixed(1)}" fill="var(--line)" rx="2"/>
<text x="${x(i).toFixed(1)}" y="${H - 6}" text-anchor="middle" class="ax">${esc(new Date(h.when).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }))}</text></g>`;
                })
                .join('');
            const pts = history.map((h, i) => `${x(i).toFixed(1)},${(H - 20 - ((H - 40) * h.durationMs) / maxD).toFixed(1)}`).join(' ');
            return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Pass and fail counts for the last ${n} runs">${bars}<polyline points="${pts}" fill="none" stroke="var(--accent)" stroke-width="2" stroke-dasharray="4 3"/></svg>
<p class="sub legend"><span class="sw g"></span>Passed <span class="sw r"></span>Failed <span class="sw m"></span>Skipped <span class="sw l"></span>Run time (dashed line, slowest = ${dur(maxD)})</p>`;
        };
        const historyList = [...history]
            .reverse()
            .map((h, i) => {
                const ok = h.passed + (h.flaky ?? 0);
                const ft = h.failedTests ?? [];
                return `<details class="run"><summary><span class="chip ${h.failed ? 'bad' : 'ok'}">${h.failed ? `${h.failed} failed` : 'All passed'}</span><span class="grow">${esc(when(h.when))}${i === 0 ? ' <span class="chip mute">this run</span>' : ''}</span><span class="sub">${ok}/${h.total} passed · ${dur(h.durationMs)}</span></summary>${
                    ft.length ? `<ul class="attempts">${ft.map((t) => `<li class="bad-text">${esc(t)}</li>`).join('')}</ul>` : `<p class="sub" style="margin:8px 0 0">${h.failed ? 'Failed test names were not recorded for this older run.' : 'No failures.'}</p>`
                }</details>`;
            })
            .join('');

        // environment
        const env: [string, string][] = [
            ['Website tested', site ? `<a href="${esc(site)}" target="_blank">${esc(site)}</a>` : '–'],
            ['Started', esc(when(this.startedAt))],
            ['Finished', esc(when(finishedAt))],
            ['Run time', dur(runMs)],
            ['Playwright', esc(this.config.version ?? '–')],
            ['Node.js', esc(process.version)],
            ['Computer', esc(`${process.platform} (${process.arch})`)],
            ['Parallel workers', String(this.config.workers)],
            ['Projects', esc(projects.join(', ') || '–')],
            ['Retries allowed', String(this.config.projects[0]?.retries ?? 0)],
        ];

        // Teams summary text
        const summary = [
            `PAKYARD test run, ${when(this.startedAt)}`,
            `${overallOk ? '✅ ALL PASSED' : '❌ FAILURES FOUND'}: ${nOk} of ${total} passed (${rate}%), ${nFailed} failed, ${nSkipped} skipped${nFlaky ? `, ${nFlaky} passed only after a retry` : ''}.`,
            `Run time: ${dur(runMs)}${site ? ` · Site: ${site}` : ''}`,
            ...failures.map((f) => `• ${f.title}${failedStage(f) ? ` (failed at ${failedStage(f)})` : ''}: ${f.friendly.what ?? firstLine(f.errorText)}`),
        ].join('\n');

        // data for the JSON download (screenshots left out to keep it small)
        const exportData = {
            generatedAt: finishedAt.toISOString(),
            site,
            summary: { total, passed: nPassed, flaky: nFlaky, failed: nFailed, skipped: nSkipped, passRate: rate, durationMs: runMs },
            tests: all.map((r) => ({ ...r, shots: r.shots.map((s) => ({ name: s.name, href: s.href })) })),
            history,
        };
        const exportJson = JSON.stringify(exportData).replace(/</g, '\\u003c');

        // ================= page =================
        const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark">
<title>PAKYARD Test Dashboard</title>
<script>try{var t=localStorage.getItem('pky-theme');if(t==='light'||t==='dark')document.documentElement.setAttribute('data-theme',t)}catch(e){}</script>
<style>${CSS}</style></head><body>
<header class="top">
  <div><h1>PAKYARD Test Dashboard</h1><p>${esc(when(this.startedAt))} · ${site ? `<a href="${esc(site)}" target="_blank">${esc(site)}</a> · ` : ''}run time ${dur(runMs)}</p></div>
  <div class="tools">
    <span class="banner ${overallOk ? 'ok' : 'bad'}">${overallOk ? '✓ ALL PASSED' : '✕ FAILURES FOUND'}</span>
    <div class="themes" role="group" aria-label="Colour theme"><button type="button" data-theme="auto" aria-pressed="true">Auto</button><button type="button" data-theme="light" aria-pressed="false">Light</button><button type="button" data-theme="dark" aria-pressed="false">Dark</button></div>
  </div>
</header>
<nav class="tabs" aria-label="Dashboard sections"><a href="#summary">Summary</a><a href="#flow">Inbound flow</a><a href="#failures">Failures${nFailed ? ` <span class="pill">${nFailed}</span>` : ''}</a><a href="#tests">All tests <span class="pill n">${total}</span></a><a href="#trends">Trends</a><a href="#env">Environment</a>
<span class="spacer"></span><button type="button" class="copy big" data-copy="${esc(summary)}">Copy summary for Teams</button><button type="button" id="dl">Download JSON</button><button type="button" id="print">Print / PDF</button></nav>
<main>

<section id="summary" class="sec"><h2 class="sr">Summary</h2>
<div class="hero card ${overallOk ? 'good' : 'badc'}">${donut()}<div class="hero-text"><p class="eyebrow">Run summary</p>
<h3>${overallOk ? `All ${total} tests passed` : `${nFailed} of ${total} tests failed`}</h3>
<p>${nOk} passed${nFlaky ? ` (${nFlaky} only after a retry)` : ''} · ${nFailed} failed · ${nSkipped} skipped · run time ${dur(runMs)}</p>
<p class="sub">${deltaText}</p>
${nFailed ? '<a class="btn" href="#failures">Review failures</a>' : ''}</div></div>
<div class="kpis">${kpi('Total tests', total, '', '')}${kpi('Passed', nPassed, 'good', 'passed')}${kpi('Passed after retry', nFlaky, nFlaky ? 'warn' : '', 'flaky')}${kpi('Failed', nFailed, nFailed ? 'bad' : '', 'failed')}${kpi('Skipped', nSkipped, '', 'skipped')}${kpi('Run time', dur(runMs), '', '')}</div>
<p class="sub hint">Tip: click a number card to see only those tests.</p>
${attention}
</section>

<section id="flow" class="sec"><h2>Inbound flow, stage by stage</h2><p class="sub">Click any stage to jump to its steps.</p>${flowSection}</section>

<section id="failures" class="sec"><h2>What went wrong ${nFailed ? `<span class="pill">${nFailed}</span>` : ''}</h2>
${failures.length ? failures.map((f, i) => failureCard(f, i + 1)).join('') : '<div class="card empty">🎉 No failures in this run.</div>'}</section>

<section id="tests" class="sec"><h2>All tests</h2>
<div class="toolbar"><div class="seg" role="group" aria-label="Filter by result">
<button type="button" data-status="" aria-pressed="true">All <b>${total}</b></button><button type="button" data-status="passed" aria-pressed="false">Passed <b>${nPassed}</b></button><button type="button" data-status="flaky" aria-pressed="false">Retry <b>${nFlaky}</b></button><button type="button" data-status="failed" aria-pressed="false">Failed <b>${nFailed}</b></button><button type="button" data-status="skipped" aria-pressed="false">Skipped <b>${nSkipped}</b></button></div>
<label class="sr" for="proj">Project</label><select id="proj"><option value="">All projects</option>${projects.map((p) => `<option>${esc(p)}</option>`).join('')}</select>
<label class="sr" for="sort">Sort</label><select id="sort"><option value="">Default order</option><option value="failed">Failed first</option><option value="slow">Slowest first</option></select>
<label class="sr" for="q">Search</label><input type="search" id="q" placeholder="Search tests…" autocomplete="off">
<span class="spacer"></span><button type="button" class="ghost" id="expand">Expand all</button><button type="button" class="ghost" id="collapse">Collapse all</button></div>
<p class="sub" id="count" aria-live="polite">Showing ${total} of ${total} tests</p>
<div id="tlist">${all.map(testCard).join('')}</div><p class="sub" id="none" hidden>No tests match these filters.</p></section>

<section id="trends" class="sec"><h2>Trends <span class="sub">last ${history.length} runs</span></h2><div class="card pad">${trend()}</div>
<h3 class="h">Run history</h3><div class="card list2">${historyList}</div></section>

<section id="env" class="sec"><h2>Environment</h2><div class="card pad"><dl class="envl">${env.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join('')}</dl></div>
<p class="sub" style="margin-top:20px">Full technical report with traces and videos: run <code>npm run report</code>. This file was generated ${esc(when(finishedAt))}.</p></section>
</main>
<dialog id="viewer" aria-label="Screenshot"><button type="button" id="vclose">Close</button><img alt=""></dialog>
<script type="application/json" id="data">${exportJson}</script>
<script>${CLIENT}</script>
</body></html>`;

        fs.mkdirSync(this.outDir, { recursive: true });
        fs.writeFileSync(historyFile, JSON.stringify(history, null, 2));
        fs.writeFileSync(path.join(this.outDir, 'index.html'), html);
        console.log(`\n📊 Dashboard: ${path.join(this.outDir, 'index.html')}`);

        // ---- optional: send the summary + the HTML report to Power Automate (see POWER-AUTOMATE-SETUP.md)
        const url = process.env.POWER_AUTOMATE_URL?.trim();
        const only = (process.env.POWER_AUTOMATE_SEND ?? 'always').toLowerCase(); // "always" or "failures"
        if (url && (only !== 'failures' || nFailed > 0)) {
            const isSmoke = all.every((r) => /smoke\.spec\.ts$|auth\.setup\.ts$/.test(r.file));
            const isInbound = all.every((r) => /inbound-flow\.spec\.ts$|auth\.setup\.ts$/.test(r.file));
            const label = isSmoke ? 'Smoke test' : isInbound ? 'Inbound flow test' : 'Test run';
            const stamp = this.startedAt.toISOString().slice(0, 16).replace('T', '_').replace(':', '-');
            const payload = {
                title: `PAKYARD ${label}`,
                status: overallOk ? 'PASSED' : 'FAILED',
                statusEmoji: overallOk ? '✅' : '❌',
                startedAt: when(this.startedAt),
                runTime: dur(runMs),
                site,
                total,
                passed: nPassed,
                passedAfterRetry: nFlaky,
                failed: nFailed,
                skipped: nSkipped,
                passRate: rate,
                summaryText: summary.replace(/\n/g, '<br>'),
                failures: failures.map((f) => ({
                    test: f.title,
                    failedAt: failedStage(f),
                    whatWentWrong: f.friendly.what ?? firstLine(f.errorText),
                })),
                fileName: `PAKYARD-${label.toLowerCase().replace(/\s+/g, '-')}-report_${stamp}.html`,
                fileContentBase64: process.env.POWER_AUTOMATE_FORMAT?.toLowerCase() === 'full' ? Buffer.from(html, 'utf8').toString('base64') : '',
            };
            // Default: a Teams message card (works with a Teams "Workflows" webhook, no premium licence).
            // Set POWER_AUTOMATE_FORMAT=full to send the full data + HTML file instead (needs a premium flow).
            const full = (process.env.POWER_AUTOMATE_FORMAT ?? '').toLowerCase() === 'full';
            // ---- the Teams card: header, key numbers, details, then anything that needs attention
            const hasRetries = nFlaky > 0;
            const statusText = !overallOk ? 'FAILED' : hasRetries ? 'PASSED (some tests needed a retry)' : 'PASSED';
            const statusIcon = !overallOk ? '❌' : hasRetries ? '⚠️' : '✅';
            const cardTitle = `PAKYARD ${label}`.toUpperCase();
            const shortName = (t: string) => t.replace(/ opens without errors$/i, '');
            const short = (t: string, n = 170) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);
            const metric = (value: string, name: string, color?: string) => ({
                type: 'Column',
                width: 'stretch',
                items: [
                    { type: 'TextBlock', text: value, size: 'ExtraLarge', weight: 'Bolder', horizontalAlignment: 'Center', ...(color ? { color } : {}) },
                    { type: 'TextBlock', text: name, size: 'Small', isSubtle: true, horizontalAlignment: 'Center', spacing: 'None' },
                ],
            });
            const body: any[] = [
                {
                    type: 'Container',
                    style: !overallOk ? 'attention' : hasRetries ? 'warning' : 'good',
                    bleed: true,
                    items: [
                        { type: 'TextBlock', text: cardTitle, weight: 'Bolder', size: 'Large', wrap: true },
                        { type: 'TextBlock', text: `${statusIcon} ${statusText}`, weight: 'Bolder', wrap: true, spacing: 'None' },
                    ],
                },
                {
                    type: 'ColumnSet',
                    spacing: 'Medium',
                    columns: [
                        metric(String(total), 'Tests'),
                        metric(String(nOk), 'Passed', 'Good'),
                        metric(String(nFailed), 'Failed', nFailed ? 'Attention' : undefined),
                        metric(String(nFlaky), 'Retried', nFlaky ? 'Warning' : undefined),
                        metric(`${rate}%`, 'Pass rate'),
                    ],
                },
                {
                    type: 'FactSet',
                    separator: true,
                    spacing: 'Medium',
                    facts: [
                        { title: 'Environment', value: site || 'n/a' },
                        { title: 'Started', value: when(this.startedAt) },
                        { title: 'Duration', value: dur(runMs) },
                        ...(nSkipped ? [{ title: 'Skipped', value: String(nSkipped) }] : []),
                    ],
                },
            ];

            // Smoke run: how each area of the site did (the part of the test name before the first "›")
            const areas = new Map<string, { ok: number; n: number }>();
            for (const r of all.filter((x) => x.project !== 'setup' && x.title.includes(' › '))) {
                const area = r.title.split(' › ')[0];
                const a = areas.get(area) ?? { ok: 0, n: 0 };
                a.n++;
                if (r.status === 'passed' || r.status === 'flaky') a.ok++;
                areas.set(area, a);
            }
            if (isSmoke && areas.size) {
                body.push(
                    { type: 'TextBlock', text: 'Coverage by area', weight: 'Bolder', separator: true, spacing: 'Medium' },
                    { type: 'FactSet', facts: [...areas].map(([area, v]) => ({ title: area, value: `${v.ok === v.n ? '✅' : '❌'} ${v.ok} of ${v.n} passed` })) }
                );
            }

            // Inbound run: which steps of the flow worked
            const inboundRec = all.find((r) => /inbound-flow\.spec\.ts$/.test(r.file));
            if (inboundRec) {
                const stageLine = STAGES.map((st, i) => {
                    const state = stageOf(inboundRec, i).status;
                    return `${state === 'passed' ? '✅' : state === 'failed' ? '❌' : '➖'} ${st.name}`;
                }).join('   ');
                body.push(
                    { type: 'TextBlock', text: 'Process steps', weight: 'Bolder', separator: true, spacing: 'Medium' },
                    { type: 'TextBlock', text: stageLine, wrap: true, spacing: 'Small' }
                );
            }

            if (failures.length) {
                body.push(
                    { type: 'TextBlock', text: 'Needs attention', weight: 'Bolder', color: 'Attention', separator: true, spacing: 'Medium' },
                    ...failures.slice(0, 8).map((f) => ({
                        type: 'TextBlock',
                        wrap: true,
                        spacing: 'Small',
                        text: `❌ **${shortName(f.title)}**${failedStage(f) ? ` (at ${failedStage(f)})` : ''}\n\n${short(f.friendly.what ?? firstLine(f.errorText))}`,
                    }))
                );
            }
            if (flakies.length) {
                body.push(
                    { type: 'TextBlock', text: 'Passed on retry', weight: 'Bolder', color: 'Warning', separator: true, spacing: 'Medium' },
                    ...flakies.slice(0, 8).map((f) => ({ type: 'TextBlock', wrap: true, spacing: 'Small', text: `⚠️ ${shortName(f.title)}` }))
                );
            }

            // Compared with the run before this one
            if (prev) {
                const newFail = failures.filter((f) => !prevFailed.has(f.title));
                const fixed = [...prevFailed].filter((t) => !failures.some((f) => f.title === t));
                body.push({
                    type: 'TextBlock',
                    wrap: true,
                    isSubtle: true,
                    size: 'Small',
                    separator: true,
                    spacing: 'Medium',
                    text: `Previous run (${when(prev.when)}): ${prev.passed + (prev.flaky ?? 0)} of ${prev.total} passed. Since then: ${newFail.length ? `${newFail.length} new failure(s)` : 'no new failures'}${fixed.length ? `, ${fixed.length} fixed` : ''}.`,
                });
            }

            body.push({ type: 'TextBlock', text: `Full HTML report: ${path.join(this.outDir, 'index.html')}`, isSubtle: true, wrap: true, size: 'Small', separator: true, spacing: 'Medium' });

            const card = {
                type: 'message',
                attachments: [
                    {
                        contentType: 'application/vnd.microsoft.card.adaptive',
                        contentUrl: null,
                        content: {
                            $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
                            type: 'AdaptiveCard',
                            version: '1.4',
                            body,
                        },
                    },
                ],
            };
            // Optional (POWER_AUTOMATE_ATTACH=yes): also send a lighter copy of the HTML report (screenshots removed so it
            // stays under Teams' 256 KB limit). The flow can save it to OneDrive and link it in the message.
            const cardBody: Record<string, unknown> = { ...card };
            if (!full && (process.env.POWER_AUTOMATE_ATTACH ?? '').toLowerCase() === 'yes') {
                const lean = html
                    .replace(/<button type="button" class="zoom"><img src="data:image[^"]*"[^>]*><\/button>/g, '<p class="sub">Screenshot left out of this shared copy. It is in the full report on the test computer.</p>')
                    .replace(/data:image\/[a-z+.-]+;base64,[A-Za-z0-9+/=]+/g, '');
                const b64 = Buffer.from(lean, 'utf8').toString('base64');
                if (b64.length <= 190_000) {
                    cardBody.fileName = payload.fileName;
                    cardBody.fileContentBase64 = b64;
                    // The flow saves the file to OneDrive and posts a clickable link in the next message,
                    // so don't show the (unclickable) path on this computer
                    const noteBlock = (card.attachments[0].content.body as any[]).find((b) => String(b.text ?? '').startsWith('Full HTML report'));
                    if (noteBlock) noteBlock.text = '📄 The clickable link to the HTML report follows in the next message.';
                } else {
                    console.log(`ℹ️ The shared report copy is too big to send (${Math.round(b64.length / 1024)} KB); sending the summary only.`);
                }
            }
            try {
                const res = await fetch(url, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(full ? payload : cardBody),
                    signal: AbortSignal.timeout(60_000),
                });
                console.log(res.ok ? `📨 Sent the report to Power Automate (HTTP ${res.status}).` : `⚠️ Power Automate answered HTTP ${res.status}. The report was NOT delivered, but your tests are unaffected.`);
            } catch (e) {
                console.log(`⚠️ Could not reach Power Automate (${(e as Error).message}). Your tests are unaffected.`);
            }
        }
    }
}

/* ---------------- styles ---------------- */
const LIGHT = '--bg:#f5f7fa;--card:#fff;--card2:#eef2f6;--line:#dce2e9;--ink:#131c28;--mute:#586475;--accent:#1f62ac;--accent-ink:#fff;--ok:#14a84a;--ok-ink:#0b6b27;--ok-bg:#e0f5e8;--bad:#d93a3b;--bad-ink:#b02425;--bad-bg:#fdecec;--warn-ink:#8a5a00;--warn-bg:#fff1cf;--note:#eaf2fb;--code:#f2f5f8;--shadow:0 1px 2px rgba(16,24,40,.06),0 1px 3px rgba(16,24,40,.06);';
const DARK = '--bg:#0d1218;--card:#161c24;--card2:#1e2630;--line:#2b3541;--ink:#e8edf2;--mute:#9eabba;--accent:#7db4f0;--accent-ink:#0d1218;--ok:#3ec16a;--ok-ink:#6fdb92;--ok-bg:#10301d;--bad:#ef5a5b;--bad-ink:#ff9c9c;--bad-bg:#3a1b1e;--warn-ink:#ffd27a;--warn-bg:#3b2f10;--note:#182739;--code:#0f151b;--shadow:none;';

const CSS = `
:root{${LIGHT}color-scheme:light}
@media (prefers-color-scheme:dark){:root:not([data-theme=light]){${DARK}color-scheme:dark}}
:root[data-theme=dark]{${DARK}color-scheme:dark}
*{box-sizing:border-box}[hidden]{display:none!important}html{scroll-behavior:smooth;scroll-padding-top:64px}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
a{color:var(--accent);text-underline-offset:2px}code,pre{font-family:ui-monospace,Consolas,monospace}code{font-size:.9em}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px;border-radius:4px}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
h2{font-size:22px;margin:0 0 10px}h3{margin:0}h4{margin:18px 0 6px;font-size:12px;color:var(--mute);text-transform:uppercase;letter-spacing:.05em}
p{margin:0 0 8px}.sub{color:var(--mute);font-size:13px}.spacer{flex:1}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;box-shadow:var(--shadow)}.pad{padding:18px 22px}
.top{background:#0a2a52;color:#fff;padding:16px max(20px,calc((100% - 1280px)/2));display:flex;flex-wrap:wrap;gap:10px 24px;align-items:center;justify-content:space-between}
.top h1{margin:0;font-size:22px}.top p{margin:2px 0 0;color:#c4d4e8;font-size:13px}.top a{color:#cfe1ff}
.tools{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
.banner{padding:5px 14px;border-radius:99px;font-weight:700;font-size:13px}.banner.ok{background:#bff0d0;color:#0b5a24}.banner.bad{background:#ffd3d3;color:#8f1d1e}
.themes{display:flex;border:1px solid rgba(255,255,255,.35);border-radius:8px;overflow:hidden}
.themes button{background:transparent;color:#fff;border:0;font:inherit;font-size:13px;padding:5px 11px;cursor:pointer}.themes button+button{border-left:1px solid rgba(255,255,255,.35)}
.themes button[aria-pressed=true]{background:#fff;color:#0a2a52;font-weight:600}
.tabs{position:sticky;top:0;z-index:10;background:var(--card);border-bottom:1px solid var(--line);display:flex;flex-wrap:wrap;gap:2px;align-items:center;padding:6px max(14px,calc((100% - 1280px)/2))}
.tabs a{color:var(--ink);text-decoration:none;padding:7px 12px;border-radius:8px;font-size:14px}.tabs a:hover{background:var(--card2)}
.tabs a.on{background:var(--accent);color:var(--accent-ink);font-weight:600}
.tabs button{font:inherit;font-size:13px;background:none;border:1px solid var(--line);border-radius:8px;color:var(--ink);padding:6px 12px;cursor:pointer}.tabs button:hover{background:var(--card2)}
.pill{display:inline-block;min-width:20px;text-align:center;padding:0 7px;border-radius:99px;background:var(--bad);color:#fff;font-size:12px;font-weight:700;line-height:20px}.pill.n{background:var(--card2);color:var(--mute)}
.tabs a.on .pill.n{background:rgba(255,255,255,.25);color:inherit}
main{max-width:1280px;margin:0 auto;padding:24px 16px 80px}.sec{margin-bottom:44px}
.hero{display:flex;gap:28px;align-items:center;padding:22px 28px;margin-bottom:14px;border-left:6px solid var(--ok)}.hero.badc{border-left-color:var(--bad)}
.donut{width:140px;height:140px;flex:none}.d-num{font-size:26px;font-weight:700;fill:var(--ink)}.d-lbl{font-size:11px;fill:var(--mute)}
.hero h3{font-size:24px;margin:2px 0 6px}.eyebrow{text-transform:uppercase;letter-spacing:.08em;font-size:12px;font-weight:600;color:var(--mute);margin:0}
.btn{display:inline-block;background:var(--accent);color:var(--accent-ink);text-decoration:none;padding:7px 14px;border-radius:8px;font-weight:600;font-size:14px;border:1px solid var(--accent)}.btn:hover{filter:brightness(1.08)}
.btn.ghost{background:none;color:var(--accent);border-color:var(--line)}.btn.ghost:hover{background:var(--card2);filter:none}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px}
.kpi{display:block;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px 18px;text-decoration:none;color:var(--ink);box-shadow:var(--shadow);transition:transform .12s,border-color .12s}
.kpi:hover{transform:translateY(-2px);border-color:var(--accent)}.kpi span{display:block;color:var(--mute);font-size:13px}.kpi strong{font-size:28px;line-height:1.3}
.kpi.good strong{color:var(--ok-ink)}.kpi.bad strong{color:var(--bad-ink)}.kpi.warn strong{color:var(--warn-ink)}.hint{margin-top:8px}
.h{font-size:17px;margin:26px 0 10px}
.list .row{display:flex;gap:14px;align-items:center;padding:12px 18px;text-decoration:none;color:var(--ink);border-bottom:1px solid var(--line)}.list .row:last-child{border-bottom:0}.list .row:hover{background:var(--card2)}
.grow{flex:1;min-width:0}.row small{display:block;color:var(--mute);font-size:13px}.row .why{color:var(--bad-ink)}.chev{color:var(--mute);font-size:22px}
.chip{display:inline-flex;gap:5px;align-items:center;padding:2px 10px;border-radius:99px;font-size:12px;font-weight:600;white-space:nowrap}
.chip.ok{background:var(--ok-bg);color:var(--ok-ink)}.chip.bad{background:var(--bad-bg);color:var(--bad-ink)}.chip.warn{background:var(--warn-bg);color:var(--warn-ink)}.chip.mute{background:var(--card2);color:var(--mute)}
.ok-text{color:var(--ok-ink)}.bad-text{color:var(--bad-ink)}
.flow{padding:16px 18px;margin-bottom:12px}.flow.has-fail{border-color:var(--bad)}.flow-h{display:flex;justify-content:space-between;gap:12px;align-items:center;flex-wrap:wrap;margin-bottom:12px}
.pipe{display:flex;flex-wrap:wrap;gap:18px 22px}
.node{flex:1 1 112px;min-width:112px;border:1px solid var(--line);border-radius:10px;padding:9px 12px;text-decoration:none;color:var(--ink);position:relative;background:var(--card2)}
.node:not(:last-child)::after{content:"›";position:absolute;right:-16px;top:50%;transform:translateY(-50%);color:var(--mute);font-size:20px}
.node .nm{display:block;font-weight:600;font-size:14px}.node .sub{display:block;font-size:12px}
.node.ok{background:var(--ok-bg);border-color:var(--ok)}.node.ok .sub{color:var(--ok-ink)}.node.bad{background:var(--bad-bg);border-color:var(--bad)}.node.bad .sub{color:var(--bad-ink)}
a.node:hover{filter:brightness(.96);box-shadow:0 0 0 2px var(--accent)}
.scroll{overflow-x:auto}.tbl{width:100%;border-collapse:collapse;min-width:520px}.tbl th,.tbl td{padding:10px 16px;text-align:left;border-bottom:1px solid var(--line)}.tbl tr:last-child td{border-bottom:0}
.tbl thead th{font-size:12px;color:var(--mute);text-transform:uppercase;letter-spacing:.04em}.tbl .n{text-align:right;font-variant-numeric:tabular-nums}.tbl .bc{width:32%}
.meter{display:block;height:8px;border-radius:4px;background:var(--card2);overflow:hidden}.meter i{display:block;height:100%;background:var(--accent);border-radius:4px}
.fail{background:var(--card);border:1px solid var(--line);border-left:5px solid var(--bad);border-radius:12px;padding:20px 24px;margin-bottom:20px;box-shadow:var(--shadow)}
.fail header{display:flex;justify-content:space-between;gap:14px;align-items:flex-start;flex-wrap:wrap}.fail h3{font-size:18px;display:flex;gap:10px;align-items:baseline}
.idx{display:inline-grid;place-items:center;min-width:26px;height:26px;border-radius:50%;background:var(--bad);color:#fff;font-size:13px;flex:none}.path{margin:4px 0 0 36px}
.plain{background:var(--note);border-radius:10px;padding:12px 16px;margin-top:12px}.plain p{margin:3px 0}
.zoom{padding:0;border:1px solid var(--line);border-radius:8px;overflow:hidden;background:none;cursor:zoom-in;max-width:640px;display:block}.zoom img{display:block;width:100%}
.actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:14px}.bh{display:flex;justify-content:space-between;align-items:end}
.copy{font:inherit;font-size:12px;background:none;border:1px solid var(--line);border-radius:6px;color:var(--ink);padding:3px 10px;cursor:pointer}.copy:hover{background:var(--card2)}.copy.big{font-size:13px;padding:6px 12px;border-radius:8px;background:var(--accent);color:var(--accent-ink);border-color:var(--accent)}.copy.big:hover{filter:brightness(1.08)}
pre{margin:6px 0 0;padding:12px 14px;background:var(--code);border:1px solid var(--line);border-radius:8px;font-size:12.5px;line-height:1.55;white-space:pre-wrap;overflow-wrap:anywhere;max-height:340px;overflow:auto}
.toolbar{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin:12px 0 6px}
.seg{display:flex;border:1px solid var(--line);border-radius:8px;overflow:hidden;background:var(--card)}.seg button{border:0;background:none;color:var(--ink);font:inherit;padding:7px 12px;cursor:pointer}.seg button+button{border-left:1px solid var(--line)}
.seg b{color:var(--mute);margin-left:4px}.seg [aria-pressed=true]{background:var(--accent);color:var(--accent-ink)}.seg [aria-pressed=true] b{color:inherit}
select,input[type=search]{font:inherit;color:var(--ink);background:var(--card);border:1px solid var(--line);border-radius:8px;padding:7px 12px}input[type=search]{width:230px;max-width:100%}
.ghost{font:inherit;font-size:13px;background:none;border:1px solid var(--line);border-radius:8px;color:var(--ink);padding:7px 12px;cursor:pointer}.ghost:hover{background:var(--card2)}
#tlist{display:flex;flex-direction:column;gap:8px;margin-top:8px}
.tc{background:var(--card);border:1px solid var(--line);border-radius:10px}.tc.failed{border-color:var(--bad)}.tc.flaky{border-color:var(--warn-ink)}
.tc>summary{display:flex;gap:12px;align-items:center;padding:11px 16px;cursor:pointer;list-style:none}.tc>summary::-webkit-details-marker{display:none}
.tc>summary::before{content:"▸";color:var(--mute);transition:transform .15s}.tc[open]>summary::before{transform:rotate(90deg)}.tc>summary:hover{background:var(--card2);border-radius:10px}
.nm{flex:1;min-width:0;font-weight:600}.nm small{display:block;font-weight:400;color:var(--mute);font-size:13px}.dur{color:var(--mute);font-variant-numeric:tabular-nums;white-space:nowrap}
.body{border-top:1px solid var(--line);padding:6px 18px 16px}
.meta,.envl{margin:8px 0 0;display:grid;grid-template-columns:repeat(auto-fill,minmax(190px,1fr));gap:4px 24px}.envl{grid-template-columns:repeat(auto-fill,minmax(260px,1fr))}
.meta div,.envl div{padding:6px 0;border-bottom:1px solid var(--line)}dt{color:var(--mute);font-size:12px}dd{margin:0;overflow-wrap:anywhere}
.steps{list-style:none;margin:0;padding:0}
.steps li{display:grid;grid-template-columns:22px minmax(0,1fr) 110px;gap:10px;padding:7px 0 7px calc(var(--d,0)*20px);border-bottom:1px dashed var(--line);scroll-margin-top:90px}
.steps li:last-child{border-bottom:0}.steps .ic{font-weight:700;color:var(--ok-ink)}.steps .bad .ic{color:var(--bad-ink)}
.steps li.bad{background:var(--bad-bg);border-radius:8px;margin:2px 0;padding-right:8px}
.steps .t{text-align:right;color:var(--mute);font-size:13px;font-variant-numeric:tabular-nums}.steps .t i{display:block;height:3px;margin:3px 0 0 auto;background:var(--accent);border-radius:2px;opacity:.6}
.err{margin:3px 0 0;color:var(--bad-ink);font-size:13px;overflow-wrap:anywhere}.attempts{margin:0;padding-left:20px}.attempts li{padding:2px 0}.more{margin:10px 0 0}
.flash{animation:flash 1.6s ease-out}@keyframes flash{0%{box-shadow:0 0 0 3px var(--accent)}100%{box-shadow:0 0 0 3px transparent}}
.chart{width:100%;height:auto;max-height:230px}.ax{font-size:9px;fill:var(--mute)}.legend{margin:6px 0 0}
.sw{display:inline-block;width:10px;height:10px;border-radius:2px;margin:0 4px 0 12px;vertical-align:-1px}.sw:first-child{margin-left:0}.sw.g{background:var(--ok)}.sw.r{background:var(--bad)}.sw.m{background:var(--line)}.sw.l{background:var(--accent)}
.list2 .run{border-bottom:1px solid var(--line);padding:0 18px}.list2 .run:last-child{border-bottom:0}.list2 summary{display:flex;gap:12px;align-items:center;padding:11px 0;cursor:pointer}.list2 .run ul,.list2 .run p{padding-bottom:12px}
.empty{padding:28px;text-align:center;color:var(--mute)}
dialog{border:0;padding:12px;border-radius:10px;max-width:96vw;max-height:96vh;background:var(--card);color:var(--ink)}dialog::backdrop{background:rgba(0,0,0,.72)}
dialog img{display:block;max-width:100%;max-height:calc(96vh - 70px);margin-top:10px}dialog button{font:inherit;color:inherit;background:none;border:1px solid var(--line);border-radius:6px;padding:5px 14px;cursor:pointer}
@media (max-width:760px){.hero{flex-direction:column;text-align:center}.steps li{grid-template-columns:22px minmax(0,1fr) 72px}.fail{padding:16px}.path{margin-left:0}.node:not(:last-child)::after{display:none}.tabs .spacer{display:none}}
@media print{.tabs,.toolbar,.tools .themes,.copy,.actions,.more,.hint{display:none!important}body{background:#fff}.top{background:#fff;color:#000;border-bottom:2px solid #000}.top p,.top a{color:#333}.sec{break-inside:avoid-page}.fail,.tc,.kpi{break-inside:avoid}pre{max-height:none}}
@media (prefers-reduced-motion:reduce){html{scroll-behavior:auto}.kpi{transition:none}.flash{animation:none}}
`;

/* ---------------- browser script (no backticks or dollar-brace in here) ---------------- */
const CLIENT = String.raw`
(function(){
  var root=document.documentElement;
  var tbtn=[].slice.call(document.querySelectorAll('.themes button'));
  function setTheme(t,save){
    if(t==='auto') root.removeAttribute('data-theme'); else root.setAttribute('data-theme',t);
    tbtn.forEach(function(b){b.setAttribute('aria-pressed', b.dataset.theme===t);});
    if(save){try{localStorage.setItem('pky-theme',t);}catch(e){}}
  }
  var saved='auto'; try{saved=localStorage.getItem('pky-theme')||'auto';}catch(e){}
  setTheme(saved,false);
  tbtn.forEach(function(b){b.addEventListener('click',function(){setTheme(b.dataset.theme,true);});});

  var cards=[].slice.call(document.querySelectorAll('.tc'));
  var segs=[].slice.call(document.querySelectorAll('.seg button'));
  var proj=document.getElementById('proj'), sort=document.getElementById('sort'), q=document.getElementById('q');
  var st='', pr='', term='';
  function apply(){
    var shown=0;
    cards.forEach(function(c,i){
      var ok=(!st||c.dataset.status===st)&&(!pr||c.dataset.project===pr)&&(!term||c.dataset.text.indexOf(term)>-1);
      c.hidden=!ok; if(ok) shown++;
      var o=i;
      if(sort.value==='failed') o=(c.dataset.status==='failed'?0:c.dataset.status==='flaky'?1:2)*1000+i;
      if(sort.value==='slow') o=-Number(c.dataset.dur);
      c.style.order=o;
    });
    segs.forEach(function(b){b.setAttribute('aria-pressed', b.dataset.status===st);});
    document.getElementById('count').textContent='Showing '+shown+' of '+cards.length+' tests';
    document.getElementById('none').hidden=shown>0;
  }
  segs.forEach(function(b){b.addEventListener('click',function(){st=b.dataset.status;apply();});});
  proj.addEventListener('change',function(){pr=proj.value;apply();});
  sort.addEventListener('change',apply);
  q.addEventListener('input',function(){term=q.value.trim().toLowerCase();apply();});
  document.getElementById('expand').addEventListener('click',function(){cards.forEach(function(c){if(!c.hidden)c.open=true;});});
  document.getElementById('collapse').addEventListener('click',function(){cards.forEach(function(c){c.open=false;});});
  [].slice.call(document.querySelectorAll('.kpi')).forEach(function(k){
    k.addEventListener('click',function(){st=k.dataset.filter||'';pr='';proj.value='';term='';q.value='';apply();});
  });

  /* jumping to a test or step: open what is closed, scroll to it, flash it */
  function go(){
    var id=decodeURIComponent(location.hash.slice(1)); if(!id) return;
    var el=document.getElementById(id); if(!el) return;
    var card=el.closest('.tc');
    if(card&&card.hidden){st='';pr='';term='';proj.value='';q.value='';apply();}
    var d=el; while(d){ if(d.tagName==='DETAILS') d.open=true; d=d.parentElement; }
    if(/^(t\d|fail-)/.test(id)){ setTimeout(function(){el.scrollIntoView({block:'center'});el.classList.add('flash');setTimeout(function(){el.classList.remove('flash');},1700);},30); }
  }
  window.addEventListener('hashchange',go); go();

  /* highlight current section in the top bar */
  var links=[].slice.call(document.querySelectorAll('.tabs a'));
  if('IntersectionObserver' in window){
    var io=new IntersectionObserver(function(es){es.forEach(function(e){
      if(e.isIntersecting){links.forEach(function(a){a.classList.toggle('on',a.getAttribute('href')==='#'+e.target.id);});}
    });},{rootMargin:'-20% 0px -70% 0px'});
    [].slice.call(document.querySelectorAll('.sec')).forEach(function(s){io.observe(s);});
  }

  /* copy buttons */
  document.addEventListener('click',function(e){
    var b=e.target.closest&&e.target.closest('.copy'); if(!b) return;
    var text=b.dataset.copy, old=b.textContent;
    function done(ok){b.textContent=ok?'Copied':'Copy failed';setTimeout(function(){b.textContent=old;},1600);}
    try{
      if(navigator.clipboard&&window.isSecureContext){navigator.clipboard.writeText(text).then(function(){done(true);},function(){done(false);});}
      else{var t=document.createElement('textarea');t.value=text;document.body.appendChild(t);t.select();var ok=document.execCommand('copy');document.body.removeChild(t);done(ok);}
    }catch(err){done(false);}
  });

  /* download results, print, screenshot viewer */
  document.getElementById('dl').addEventListener('click',function(){
    try{
      var blob=new Blob([document.getElementById('data').textContent],{type:'application/json'});
      var a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download='pakyard-test-results.json';
      document.body.appendChild(a);a.click();document.body.removeChild(a);
    }catch(err){alert('Could not create the download in this browser.');}
  });
  document.getElementById('print').addEventListener('click',function(){window.print();});
  window.addEventListener('beforeprint',function(){cards.forEach(function(c){c.open=true;});});
  var viewer=document.getElementById('viewer');
  [].slice.call(document.querySelectorAll('.zoom')).forEach(function(z){z.addEventListener('click',function(){
    var im=z.querySelector('img'); viewer.querySelector('img').src=im.src; viewer.querySelector('img').alt=im.alt; viewer.showModal();
  });});
  viewer.addEventListener('click',function(){viewer.close();});
})();
`;

export default DashboardReporter;
