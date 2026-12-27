// Builds one self-contained HTML report from report-data.js.
// Usage:  node build-report.js [data-file] [output-file]
const fs = require("fs");
const path = require("path");

const dataFile = path.resolve(process.argv[2] || path.join(__dirname, "report-data.js"));
const outFile = path.resolve(process.argv[3] || path.join(__dirname, "PQA-Test-Report.html"));
const data = require(dataFile);

/* ---------- helpers ---------- */
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const fmt = (s) => {
  if (s == null) return "";
  if (s < 60) return s.toFixed(1) + "s";
  const m = Math.floor(s / 60);
  return m + "m " + Math.round(s - m * 60) + "s";
};
const ICON = { passed: "✓", failed: "✕", skipped: "–" };
const LABEL = { passed: "Passed", failed: "Failed", skipped: "Skipped" };
const badge = (st) => `<span class="badge ${st}"><span aria-hidden="true">${ICON[st]}</span>${LABEL[st]}</span>`;
const STEP = { p: "passed", f: "failed", s: "skipped" };

/* ---------- numbers ---------- */
const sc = data.scenarios.map(([id, name, section, feature, secs, status]) => ({ id, name, section, feature, secs, status }));
const total = sc.length;
const passed = sc.filter((s) => s.status === "passed").length;
const failed = sc.filter((s) => s.status === "failed").length;
const rate = total ? (passed / total) * 100 : 0;
const rateText = (Math.round(rate * 10) / 10).toString().replace(/\.0$/, "") + "%";
const sections = [...new Set(sc.map((s) => s.section))].map((name) => {
  const rows = sc.filter((s) => s.section === name);
  const p = rows.filter((r) => r.status === "passed").length;
  return { name, slug: slug(name), total: rows.length, passed: p, failed: rows.length - p, rows };
});
const totalSecs = sc.reduce((a, s) => a + s.secs, 0);
const failedList = sc.filter((s) => s.status === "failed");
const slowest = [...sc].sort((a, b) => b.secs - a.secs).slice(0, 5);

/* ---------- pieces ---------- */
function donut() {
  const r = 54, c = 2 * Math.PI * r, ok = (rate / 100) * c;
  return `<svg class="donut" viewBox="0 0 140 140" role="img" aria-label="${passed} of ${total} scenarios passed, ${rateText}">
    <circle cx="70" cy="70" r="${r}" fill="none" stroke="var(--bad)" stroke-width="14"/>
    <circle cx="70" cy="70" r="${r}" fill="none" stroke="var(--good)" stroke-width="14" stroke-dasharray="${ok.toFixed(2)} ${(c - ok).toFixed(2)}" transform="rotate(-90 70 70)"/>
    <text x="70" y="68" text-anchor="middle" class="d-num">${esc(rateText)}</text>
    <text x="70" y="88" text-anchor="middle" class="d-lbl">pass rate</text>
  </svg>`;
}

function bar(p, f) {
  return `<span class="bar" role="img" aria-label="${p} passed, ${f} failed"><i class="g" style="flex:${p}"></i>${f ? `<i class="r" style="flex:${f}"></i>` : ""}</span>`;
}

function stepsHtml(id, secs) {
  const steps = data.steps[id];
  if (!steps) return `<p class="note">Step-by-step details were not included for this scenario in this sample.</p>`;
  const li = steps.map(([kw, text, s, st, table, err]) => {
    const status = STEP[st];
    const w = s && secs ? Math.max(2, Math.min(100, (s / secs) * 100)) : 0;
    const slow = s && secs && s / secs > 0.5 && steps.length > 3 ? " slow" : "";
    const tbl = table
      ? `<div class="scroll"><table class="data"><thead><tr>${table[0].map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead><tbody>${table.slice(1).map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`
      : "";
    return `<li class="${status}${slow}"><span class="ic" role="img" aria-label="${LABEL[status]}">${ICON[status]}</span>
      <div class="st"><b>${esc(kw)}</b> ${esc(text)}${err ? `<p class="step-err">${esc(err)}</p>` : ""}${tbl}</div>
      <span class="t">${s != null ? fmt(s) : ""}${w ? `<i style="width:${w}%"></i>` : ""}</span></li>`;
  }).join("");
  return `<ol class="steps">${li}</ol>`;
}

function scenarioHtml(s) {
  const f = data.failures[s.id];
  return `<details class="sc ${s.status}" id="scenario-${s.id}" data-status="${s.status}" data-section="${esc(s.section)}" data-text="${esc((s.name + " " + s.feature + " " + s.section).toLowerCase())}"${s.status === "failed" ? " open" : ""}>
    <summary><span class="num">#${s.id}</span><span class="nm">${esc(s.name)}<small>${esc(s.feature)}</small></span><span class="dur">${fmt(s.secs)}</span>${badge(s.status)}</summary>
    <div class="body">${stepsHtml(s.id, s.secs)}${f ? `<p class="more"><a href="#fail-${s.id}">View error, evidence and possible cause →</a></p>` : ""}</div>
  </details>`;
}

function failureHtml(s, n) {
  const f = data.failures[s.id];
  const traceCmd = 'npx playwright show-trace "' + f.trace + '"';
  return `<article class="fail" id="fail-${s.id}">
    <header>
      <div><h3><span class="idx">${n}</span>${esc(s.name)}</h3>
      <p class="path">${esc(s.section)} › ${esc(s.feature)} · <code>${esc(f.file)}</code> · ran ${fmt(s.secs)}</p></div>
      ${badge("failed")}
    </header>
    <div class="cause"><h4>Possible cause <span>suggested automatically · please confirm before acting</span></h4>
      <p><strong>${esc(f.cause)}</strong></p><p>${esc(f.causeDetail)}</p></div>
    ${f.evidence.length ? `<div class="evidence"><h4>Key evidence</h4><ul>${f.evidence.map((e) => `<li>${esc(e)}</li>`).join("")}</ul></div>` : ""}
    <h4>Failed step</h4>
    <p class="fstep"><b>${esc(f.failedStep[0])}</b> ${esc(f.failedStep[1])}</p>
    <div class="blockhead"><h4>Error message</h4><button type="button" class="copy" data-copy="${esc(f.error)}">Copy</button></div>
    <pre>${esc(f.error)}</pre>
    <details class="stack"><summary>Stack trace</summary><pre>${esc(f.stack)}</pre></details>
    <h4>Screenshot</h4>
    <p class="note">No screenshot in this sample. The real run embeds one here, and clicking it opens it full size.</p>
    <h4>Where it happened</h4>
    <p class="url"><code>${esc(f.pageUrl)}</code></p>
    <div class="blockhead"><h4>Playwright trace</h4><button type="button" class="copy" data-copy="${esc(traceCmd)}">Copy command</button></div>
    <pre>${esc(traceCmd)}</pre>
    <p class="more"><a href="#scenario-${s.id}">View all steps →</a></p>
  </article>`;
}

/* ---------- sections of the page ---------- */
const overview = `
<section class="view" id="overview" aria-labelledby="h-overview">
  <h2 id="h-overview" class="sr">Overview</h2>
  <div class="hero card ${failed ? "has-fail" : "all-pass"}">
    ${donut()}
    <div class="hero-text">
      <p class="eyebrow">Run summary</p>
      <h3>${failed ? `${failed} of ${total} scenarios failed` : `All ${total} scenarios passed`}</h3>
      <p>${passed} passed · ${failed} failed · 0 skipped · run time ${esc(data.runTime)} · started ${esc(data.startedAt)}</p>
      ${failed ? `<a class="btn" href="#failures">Review failed cases</a>` : ""}
    </div>
  </div>

  <div class="tiles">
    <div class="tile"><span>Total scenarios</span><strong>${total}</strong></div>
    <div class="tile good"><span>Passed</span><strong>${passed}</strong></div>
    <div class="tile bad"><span>Failed</span><strong>${failed}</strong></div>
    <div class="tile"><span>Run time</span><strong>${esc(data.runTime)}</strong></div>
    <div class="tile"><span>Average per scenario</span><strong>${fmt(totalSecs / total)}</strong></div>
  </div>

  ${failed ? `<h3 class="h">Needs attention</h3>
  <div class="card list">${failedList.map((s) => {
    const f = data.failures[s.id];
    return `<a class="row" href="#fail-${s.id}"><span class="badge failed"><span aria-hidden="true">✕</span><span class="sr">Failed</span></span>
      <span class="grow"><b>${esc(s.name)}</b><small>${esc(s.section)} › ${esc(s.feature)}</small><small class="why">${esc(f.cause)}${f.evidence[0] ? " — " + esc(f.evidence[0]) : ""}</small></span><span class="chev" aria-hidden="true">›</span></a>`;
  }).join("")}</div>` : ""}

  <h3 class="h">Results by section</h3>
  <div class="card scroll"><table class="tbl">
    <thead><tr><th>Section</th><th class="n">Total</th><th class="n">Passed</th><th class="n">Failed</th><th class="n">Pass rate</th><th class="bc"><span class="sr">Share passed</span></th></tr></thead>
    <tbody>${sections.map((x) => `<tr><td><a href="#s-${x.slug}">${esc(x.name)}</a></td><td class="n">${x.total}</td><td class="n">${x.passed}</td><td class="n ${x.failed ? "badtxt" : ""}">${x.failed}</td><td class="n">${Math.round((x.passed / x.total) * 1000) / 10}%</td><td class="bc">${bar(x.passed, x.failed)}</td></tr>`).join("")}</tbody>
  </table></div>

  <h3 class="h">Slowest scenarios</h3>
  <div class="card list">${slowest.map((s) => `<a class="row" href="#scenario-${s.id}"><span class="grow"><b>${esc(s.name)}</b><small>${esc(s.section)}</small></span>
    <span class="meter" aria-hidden="true"><i style="width:${(s.secs / slowest[0].secs) * 100}%"></i></span><span class="dur">${fmt(s.secs)}</span></a>`).join("")}</div>

  <details class="card tw" open><summary><h3 class="h inl">Testware details</h3></summary>
    <dl>${data.testware.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join("")}</dl>
  </details>
</section>`;

const failures = `
<section class="view" id="failures" aria-labelledby="h-fail">
  <h2 id="h-fail">Failed cases <span class="pill bad">${failed}</span></h2>
  <p class="lead">${failed} scenarios failed. Possible causes are suggested automatically from the error and logs, so please confirm them before acting.</p>
  ${failed ? `<ol class="jump">${failedList.map((s) => `<li><a href="#fail-${s.id}">${esc(s.name)}</a> <span>${esc(s.section)}</span></li>`).join("")}</ol>` : `<p class="note">Nothing failed in this run.</p>`}
  ${failedList.map((s, i) => failureHtml(s, i + 1)).join("")}
</section>`;

const scenarios = `
<section class="view" id="scenarios" aria-labelledby="h-sc">
  <h2 id="h-sc">All scenarios</h2>
  <div class="toolbar" role="search">
    <div class="seg" role="group" aria-label="Filter by status">
      <button type="button" data-status="" aria-pressed="true">All <b>${total}</b></button>
      <button type="button" data-status="passed" aria-pressed="false">Passed <b>${passed}</b></button>
      <button type="button" data-status="failed" aria-pressed="false">Failed <b>${failed}</b></button>
    </div>
    <label class="sr" for="sec">Section</label>
    <select id="sec"><option value="">All sections</option>${sections.map((x) => `<option value="${esc(x.name)}">${esc(x.name)} (${x.total})</option>`).join("")}</select>
    <label class="sr" for="q">Search scenarios</label>
    <input type="search" id="q" placeholder="Search scenarios…" autocomplete="off">
    <span class="spacer"></span>
    <button type="button" class="ghost" id="expand">Expand all</button>
    <button type="button" class="ghost" id="collapse">Collapse all</button>
  </div>
  <p class="count" id="count" aria-live="polite">Showing ${total} of ${total} scenarios</p>
  ${sections.map((x) => `<div class="group" id="s-${x.slug}" data-section="${esc(x.name)}">
    <h3>${esc(x.name)}<span class="gcount">${x.passed}/${x.total} passed</span>${bar(x.passed, x.failed)}</h3>
    ${x.rows.map(scenarioHtml).join("")}</div>`).join("")}
  <p class="empty" id="empty" hidden>No scenarios match these filters.</p>
</section>`;

const side = `
<nav class="side" aria-label="Report sections">
  <a href="#overview" data-view="overview">Overview</a>
  <a href="#failures" data-view="failures">Failed cases ${failed ? `<span class="pill bad">${failed}</span>` : ""}</a>
  <a href="#scenarios" data-view="scenarios">All scenarios <span class="pill">${total}</span></a>
  <p class="side-h">Sections</p>
  ${sections.map((x) => `<a href="#s-${x.slug}" data-section="${esc(x.name)}" class="sec">${esc(x.name)} ${x.failed ? `<span class="pill bad">${x.failed}</span>` : `<span class="ok" aria-label="all passed">✓</span>`}</a>`).join("")}
</nav>`;

/* ---------- styles ---------- */
const LIGHT = `--bg:#f4f6f9;--surface:#fff;--surface2:#eef2f6;--line:#dce2e9;--ink:#131c28;--muted:#586475;--accent:#1f62ac;--accent-ink:#fff;--good:#14a84a;--good-ink:#0b6b27;--good-bg:#e5f6ec;--bad:#d93a3b;--bad-ink:#b02425;--bad-bg:#fdecec;--note:#eaf2fb;--code:#f2f5f8;--shadow:0 1px 2px rgba(16,24,40,.06),0 1px 3px rgba(16,24,40,.06);`;
const DARK = `--bg:#0d1218;--surface:#161c24;--surface2:#1e2630;--line:#2b3541;--ink:#e8edf2;--muted:#9eabba;--accent:#7db4f0;--accent-ink:#0d1218;--good:#3ec16a;--good-ink:#6fdb92;--good-bg:#10301d;--bad:#ef5a5b;--bad-ink:#ff9c9c;--bad-bg:#3a1b1e;--note:#182739;--code:#0f151b;--shadow:none;`;

const css = `
:root{${LIGHT}color-scheme:light}
@media (prefers-color-scheme:dark){:root:not([data-theme=light]){${DARK}color-scheme:dark}}
:root[data-theme=dark]{${DARK}color-scheme:dark}
*{box-sizing:border-box}
[hidden]{display:none!important}
html{scroll-behavior:smooth}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.55 system-ui,"Segoe UI",Roboto,sans-serif}
a{color:var(--accent);text-underline-offset:2px}
code,pre{font-family:ui-monospace,Consolas,"Cascadia Mono",monospace}
code{font-size:.9em;overflow-wrap:anywhere}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px;border-radius:4px}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
h2{font-size:22px;margin:0 0 6px}h3{margin:0}h4{margin:18px 0 6px;font-size:13px;color:var(--muted);text-transform:uppercase;letter-spacing:.04em}
p{margin:0 0 8px}.lead,.note,.empty{color:var(--muted)}
.card{background:var(--surface);border:1px solid var(--line);border-radius:12px;box-shadow:var(--shadow)}

/* header */
.top{background:#0a2a52;color:#fff;padding:18px max(20px,calc((100% - 1320px)/2));display:flex;flex-wrap:wrap;gap:12px 24px;align-items:center;justify-content:space-between}
.top h1{margin:0;font-size:22px;line-height:1.25}
.top p{margin:2px 0 0;color:#c4d4e8;font-size:13px}
.tools{display:flex;gap:8px;align-items:center}
.themes{display:flex;border:1px solid rgba(255,255,255,.35);border-radius:8px;overflow:hidden}
.themes button,.tools>button{background:transparent;color:#fff;border:0;font:inherit;font-size:13px;padding:6px 11px;cursor:pointer}
.themes button+button{border-left:1px solid rgba(255,255,255,.35)}
.themes button[aria-pressed=true]{background:#fff;color:#0a2a52;font-weight:600}
.tools>button{border:1px solid rgba(255,255,255,.35);border-radius:8px}
.themes button:hover:not([aria-pressed=true]),.tools>button:hover{background:rgba(255,255,255,.14)}

/* layout */
.shell{max-width:1360px;margin:0 auto;display:grid;grid-template-columns:230px minmax(0,1fr);gap:28px;padding:20px 20px 64px}
.side{position:sticky;top:16px;align-self:start;display:flex;flex-direction:column;gap:2px;max-height:calc(100vh - 32px);overflow:auto}
.side a{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:8px 12px;border-radius:8px;color:var(--ink);text-decoration:none;font-size:14px}
.side a:hover{background:var(--surface2)}
.side a[aria-current=true]{background:var(--accent);color:var(--accent-ink);font-weight:600}
.side a[aria-current=true] .pill{background:rgba(255,255,255,.25);color:inherit}
.side-h{margin:16px 12px 4px;font-size:12px;color:var(--muted);text-transform:uppercase;letter-spacing:.06em}
.side .ok{color:var(--good-ink);font-weight:700}
.js .view:not(.active){display:none}
.view+.view{margin-top:40px}.js .view+.view{margin-top:0}
.pill{display:inline-block;min-width:22px;text-align:center;padding:0 7px;border-radius:99px;background:var(--surface2);color:var(--muted);font-size:12px;font-weight:600;line-height:20px}
.pill.bad{background:var(--bad);color:#fff}

/* overview */
.hero{display:flex;gap:28px;align-items:center;padding:24px 28px;margin-bottom:16px;border-left:6px solid var(--bad)}
.hero.all-pass{border-left-color:var(--good)}
.donut{width:140px;height:140px;flex:none}
.d-num{font-size:26px;font-weight:700;fill:var(--ink)}.d-lbl{font-size:11px;fill:var(--muted)}
.hero h3{font-size:24px;line-height:1.25;margin:2px 0 6px}.hero-text p{color:var(--muted);margin-bottom:12px}
.eyebrow{text-transform:uppercase;letter-spacing:.08em;font-size:12px;font-weight:600;margin:0!important}
.btn{display:inline-block;background:var(--accent);color:var(--accent-ink);text-decoration:none;padding:8px 16px;border-radius:8px;font-weight:600}
.btn:hover{filter:brightness(1.08)}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px}
.tile{background:var(--surface);border:1px solid var(--line);border-radius:12px;padding:14px 18px;box-shadow:var(--shadow)}
.tile span{display:block;color:var(--muted);font-size:13px}.tile strong{font-size:28px;font-weight:650;line-height:1.3}
.tile.good strong{color:var(--good-ink)}.tile.bad strong{color:var(--bad-ink)}
.h{font-size:17px;margin:28px 0 10px}.h.inl{display:inline;margin:0}
.list .row{display:flex;gap:14px;align-items:center;padding:12px 18px;text-decoration:none;color:var(--ink);border-bottom:1px solid var(--line)}
.list .row:last-child{border-bottom:0}.list .row:hover{background:var(--surface2)}
.row .grow{flex:1;min-width:0}.row small{display:block;color:var(--muted);font-size:13px}.row .why{color:var(--bad-ink)}
.chev{color:var(--muted);font-size:22px}
.meter{width:min(220px,25%);height:8px;border-radius:4px;background:var(--surface2);overflow:hidden}.meter i{display:block;height:100%;background:var(--accent);border-radius:4px}
.dur{color:var(--muted);font-variant-numeric:tabular-nums;white-space:nowrap}
.scroll{overflow-x:auto}
.tbl{width:100%;border-collapse:collapse}
.tbl th,.tbl td{padding:10px 16px;text-align:left;border-bottom:1px solid var(--line)}
.tbl tbody tr:last-child td{border-bottom:0}.tbl thead th{font-size:12px;color:var(--muted);text-transform:uppercase;letter-spacing:.04em}
.tbl .n{text-align:right;font-variant-numeric:tabular-nums}.tbl .bc{width:24%;min-width:110px}.badtxt{color:var(--bad-ink);font-weight:700}
.bar{display:flex;gap:2px;height:8px;min-width:90px;flex:1}.bar i{border-radius:4px}.bar .g{background:var(--good)}.bar .r{background:var(--bad)}
.tw{margin-top:28px;padding:14px 20px}.tw summary{cursor:pointer}
.tw dl{margin:12px 0 0;display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:4px 28px}
.tw dl div{padding:8px 0;border-bottom:1px solid var(--line)}dt{color:var(--muted);font-size:12px}dd{margin:0;overflow-wrap:anywhere}

/* badges */
.badge{display:inline-flex;gap:5px;align-items:center;white-space:nowrap;font-weight:600;font-size:13px;padding:2px 10px;border-radius:99px;background:var(--surface2);color:var(--muted)}
.badge.passed{background:var(--good-bg);color:var(--good-ink)}.badge.failed{background:var(--bad-bg);color:var(--bad-ink)}

/* scenarios */
.toolbar{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin:14px 0 8px;position:sticky;top:0;z-index:2;background:var(--bg);padding:8px 0}
.spacer{flex:1}
.seg{display:flex;border:1px solid var(--line);border-radius:8px;overflow:hidden;background:var(--surface)}
.seg button{border:0;background:none;color:var(--ink);font:inherit;padding:7px 14px;cursor:pointer}.seg button+button{border-left:1px solid var(--line)}
.seg b{color:var(--muted);font-weight:600;margin-left:4px}
.seg [aria-pressed=true]{background:var(--accent);color:var(--accent-ink)}.seg [aria-pressed=true] b{color:inherit}
select,input[type=search]{font:inherit;color:var(--ink);background:var(--surface);border:1px solid var(--line);border-radius:8px;padding:7px 12px}
input[type=search]{width:260px;max-width:100%}
.ghost{font:inherit;font-size:13px;background:none;border:1px solid var(--line);border-radius:8px;color:var(--ink);padding:7px 12px;cursor:pointer}.ghost:hover{background:var(--surface2)}
.count{font-size:13px;color:var(--muted)}
.group{margin-top:22px;scroll-margin-top:60px}
.group>h3{display:flex;align-items:center;gap:14px;font-size:17px;margin-bottom:10px}
.group>h3 .bar{max-width:200px}.gcount{font-size:13px;color:var(--muted);font-weight:500}
.sc{background:var(--surface);border:1px solid var(--line);border-radius:10px;margin-bottom:8px;scroll-margin-top:70px}
.sc.failed{border-color:var(--bad)}
.sc>summary{display:flex;gap:14px;align-items:center;padding:11px 16px;cursor:pointer;list-style:none}
.sc>summary::-webkit-details-marker{display:none}
.sc>summary::before{content:"▸";color:var(--muted);transition:transform .15s}.sc[open]>summary::before{transform:rotate(90deg)}
.sc>summary:hover{background:var(--surface2);border-radius:10px}
.num{color:var(--muted);font-variant-numeric:tabular-nums;min-width:30px}
.nm{flex:1;min-width:0;font-weight:600}.nm small{display:block;font-weight:400;color:var(--muted);font-size:13px}
.body{border-top:1px solid var(--line);padding:6px 18px 14px}
.steps{list-style:none;margin:0;padding:0}
.steps li{display:grid;grid-template-columns:22px minmax(0,1fr) 110px;gap:10px;padding:7px 0;border-bottom:1px dashed var(--line)}
.steps li:last-child{border-bottom:0}
.steps .ic{font-weight:700;color:var(--muted)}.steps .passed .ic{color:var(--good-ink)}.steps .failed .ic{color:var(--bad-ink)}
.steps .skipped{color:var(--muted)}
.steps .failed{background:var(--bad-bg);border-radius:8px;padding:7px 8px;margin:2px -8px;border-bottom:0}
.steps .t{text-align:right;color:var(--muted);font-size:13px;font-variant-numeric:tabular-nums}
.steps .t i{display:block;height:3px;margin-top:3px;margin-left:auto;background:var(--accent);border-radius:2px;opacity:.55}
.steps .slow .t i{opacity:1}
.step-err{margin:4px 0 0;color:var(--bad-ink);overflow-wrap:anywhere}
.data{border-collapse:collapse;margin:8px 0 2px;font-size:13px}.data th,.data td{border:1px solid var(--line);padding:4px 10px;text-align:left}.data th{background:var(--surface2)}
.more{margin:10px 0 0}

/* failures */
.jump{background:var(--surface);border:1px solid var(--line);border-radius:12px;padding:14px 18px 14px 40px;margin:12px 0 24px}.jump li{padding:3px 0}.jump span{color:var(--muted);font-size:13px}
.fail{background:var(--surface);border:1px solid var(--line);border-left:5px solid var(--bad);border-radius:12px;padding:20px 24px;margin-bottom:22px;scroll-margin-top:16px;box-shadow:var(--shadow)}
.fail header{display:flex;justify-content:space-between;gap:16px;align-items:flex-start}
.fail h3{font-size:18px;display:flex;gap:10px;align-items:baseline}
.idx{display:inline-grid;place-items:center;min-width:26px;height:26px;border-radius:50%;background:var(--bad);color:#fff;font-size:13px;flex:none}
.path{color:var(--muted);font-size:13px;margin:4px 0 0 36px}
.cause{background:var(--note);border-radius:10px;padding:12px 16px;margin-top:14px}.cause h4{margin:0 0 4px}.cause h4 span{text-transform:none;letter-spacing:0;font-weight:400}.cause p{margin:0}
.evidence{background:var(--bad-bg);border-radius:10px;padding:10px 16px;margin-top:10px}.evidence h4{margin:0 0 4px;color:var(--bad-ink)}.evidence ul{margin:0;padding-left:20px}
.fstep{margin:0}
.blockhead{display:flex;justify-content:space-between;align-items:end}
.copy{font:inherit;font-size:12px;background:none;border:1px solid var(--line);border-radius:6px;color:var(--ink);padding:3px 10px;cursor:pointer}.copy:hover{background:var(--surface2)}
pre{margin:6px 0 8px;padding:12px 14px;background:var(--code);border:1px solid var(--line);border-radius:8px;font-size:12.5px;line-height:1.55;white-space:pre-wrap;overflow-wrap:anywhere;max-height:360px;overflow:auto}
.stack summary{cursor:pointer;color:var(--accent)}
.url{margin:0}

/* responsive */
@media (max-width:900px){
  .shell{grid-template-columns:1fr;gap:12px;padding:12px 14px 48px}
  .side{position:sticky;top:0;z-index:5;flex-direction:row;overflow-x:auto;background:var(--bg);padding:6px 0;max-height:none;border-bottom:1px solid var(--line)}
  .side a{flex:none}.side-h{display:none}.side .sec{display:none}
  .hero{flex-direction:column;text-align:center;padding:20px}
  .toolbar{position:static}
  .steps li{grid-template-columns:22px minmax(0,1fr) 70px}
  .fail{padding:16px}.fail header{flex-direction:column}.path{margin-left:0}
}
@media print{
  .top .tools,.side,.toolbar,.more,.copy{display:none!important}
  .view{display:block!important;break-before:page}.view:first-of-type{break-before:auto}
  body{background:#fff}.top{background:#fff;color:#000;border-bottom:2px solid #000}.top p{color:#333}
  .shell{display:block}pre{max-height:none}.fail,.sc,.tile{break-inside:avoid}
}
@media (prefers-reduced-motion:reduce){html{scroll-behavior:auto}.sc>summary::before{transition:none}}
`;

/* ---------- browser script (no backticks or dollar-brace in here) ---------- */
const client = String.raw`
(function(){
  var root=document.documentElement; root.classList.add('js');
  var views=[].slice.call(document.querySelectorAll('.view'));
  var links=[].slice.call(document.querySelectorAll('.side a'));

  /* theme: auto / light / dark, remembered when the browser allows it */
  var tbtn=[].slice.call(document.querySelectorAll('.themes button'));
  function setTheme(t,save){
    if(t==='auto') root.removeAttribute('data-theme'); else root.setAttribute('data-theme',t);
    tbtn.forEach(function(b){b.setAttribute('aria-pressed', b.dataset.theme===t);});
    if(save){try{localStorage.setItem('pqa-theme',t);}catch(e){}}
  }
  var saved='auto'; try{saved=localStorage.getItem('pqa-theme')||'auto';}catch(e){}
  setTheme(saved,false);
  tbtn.forEach(function(b){b.addEventListener('click',function(){setTheme(b.dataset.theme,true);});});

  /* views and links, all driven by the address bar so Back works and anything can be linked */
  var status='', section='', query='';
  var items=[].slice.call(document.querySelectorAll('.sc'));
  var groups=[].slice.call(document.querySelectorAll('.group'));
  var segs=[].slice.call(document.querySelectorAll('.seg button'));
  var sec=document.getElementById('sec'), q=document.getElementById('q');

  function show(id,sectionName){
    views.forEach(function(v){v.classList.toggle('active',v.id===id);});
    links.forEach(function(a){
      var on = sectionName ? a.dataset.section===sectionName : (!a.dataset.section && a.dataset.view===id);
      if(on) a.setAttribute('aria-current','true'); else a.removeAttribute('aria-current');
    });
  }
  function apply(){
    var shown=0;
    items.forEach(function(it){
      var ok=(!status||it.dataset.status===status)&&(!section||it.dataset.section===section)&&(!query||it.dataset.text.indexOf(query)>-1);
      it.hidden=!ok; if(ok) shown++;
    });
    groups.forEach(function(g){g.hidden=!g.querySelector('.sc:not([hidden])');});
    document.getElementById('count').textContent='Showing '+shown+' of '+items.length+' scenarios';
    document.getElementById('empty').hidden=shown>0;
    segs.forEach(function(b){b.setAttribute('aria-pressed', b.dataset.status===status);});
    sec.value=section;
  }
  function route(){
    var h=decodeURIComponent(location.hash.slice(1))||'overview';
    var el=document.getElementById(h), view=el&&el.closest('.view');
    if(!el||!view){view=document.getElementById('overview');el=view;}
    var sectionName=null;
    if(view.id==='scenarios'){
      if(el.classList.contains('group')){sectionName=el.dataset.section;section=sectionName;status='';query='';q.value='';}
      else if(el.classList.contains('sc')){status='';section='';query='';q.value='';el.open=true;}
      apply();
    }
    show(view.id,sectionName);
    document.documentElement.style.scrollPaddingTop='70px';
    if(el===view||el.id==='scenarios'){window.scrollTo(0,0);} else {el.scrollIntoView();}
  }
  window.addEventListener('hashchange',route); route();

  segs.forEach(function(b){b.addEventListener('click',function(){status=b.dataset.status;apply();});});
  sec.addEventListener('change',function(){section=sec.value;apply();});
  q.addEventListener('input',function(){query=q.value.trim().toLowerCase();apply();});
  document.getElementById('expand').addEventListener('click',function(){items.forEach(function(i){if(!i.hidden)i.open=true;});});
  document.getElementById('collapse').addEventListener('click',function(){items.forEach(function(i){i.open=false;});});

  /* copy buttons */
  document.addEventListener('click',function(e){
    var b=e.target.closest&&e.target.closest('.copy'); if(!b) return;
    var text=b.dataset.copy, old=b.textContent;
    function done(ok){b.textContent=ok?'Copied':'Copy failed';setTimeout(function(){b.textContent=old;},1500);}
    try{
      if(navigator.clipboard&&window.isSecureContext){navigator.clipboard.writeText(text).then(function(){done(true);},function(){done(false);});}
      else{var t=document.createElement('textarea');t.value=text;document.body.appendChild(t);t.select();var ok=document.execCommand('copy');document.body.removeChild(t);done(ok);}
    }catch(err){done(false);}
  });

  /* print: show everything */
  document.getElementById('print').addEventListener('click',function(){window.print();});
  window.addEventListener('beforeprint',function(){items.forEach(function(i){i.open=true;});});
})();
`;

/* ---------- page ---------- */
const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${esc(data.title)}</title>
<script>try{var t=localStorage.getItem('pqa-theme');if(t==='light'||t==='dark')document.documentElement.setAttribute('data-theme',t)}catch(e){}</script>
<style>${css}</style>
</head>
<body>
<header class="top">
  <div><h1>${esc(data.title)}</h1><p>Run started ${esc(data.startedAt)} · ${total} scenarios · ${esc(data.runTime)}</p></div>
  <div class="tools">
    <div class="themes" role="group" aria-label="Colour theme">
      <button type="button" data-theme="auto" aria-pressed="true">Auto</button>
      <button type="button" data-theme="light" aria-pressed="false">Light</button>
      <button type="button" data-theme="dark" aria-pressed="false">Dark</button>
    </div>
    <button type="button" id="print">Print / PDF</button>
  </div>
</header>
<div class="shell">
${side}
<main>
${overview}
${failures}
${scenarios}
</main>
</div>
<script>${client}</script>
</body>
</html>
`;

fs.writeFileSync(outFile, html);
console.log("Wrote " + outFile + " (" + Math.round(html.length / 1024) + " KB) — " + total + " scenarios, " + failed + " failed");
