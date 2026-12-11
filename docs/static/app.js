import { detectServer, createServerBackend } from "./js/server-backend.js";
import { createBrowserBackend } from "./js/browser-backend.js";
import { initSettings } from "./js/settings.js";

const $ = (id) => document.getElementById(id);
const STAGES = ["analysis", "questions", "arguments", "evidence"];
const STANCE_GROUPS = [["supports", "Evidence in favour"], ["refutes", "Evidence against"], ["context", "Context"]];
let evidenceArgument = null;     // the argument shown in the evidence tab (A01, A02 ...)
let evidenceView = null;         // re-renders the evidence tab with the latest entries

let run = 0;            // increments with every new claim, so stale responses are ignored
let abort = null;       // cancels the requests of the claim being replaced
let backend = null;     // server (claims serve) or browser (GitHub Pages)
let settings = null;    // the Language model box; only in browser mode

/* ---------- tiny DOM helper (all text goes through textContent: model output is untrusted) ---------- */
function el(tag, props = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (typeof v === "function") node[k] = v;          // onclick etc.
    else if (v !== false && v != null) node.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) if (kid != null) node.append(kid);
  return node;
}
function clear(node) { node.replaceChildren(); return node; }

/* ---------- tabs: one per stage ---------- */
function showTab(name) {
  for (const t of STAGES) {
    const on = t === name;
    $("tab-" + t).setAttribute("aria-selected", on);
    $("tab-" + t).tabIndex = on ? 0 : -1;
    $("panel-" + t).hidden = !on;
  }
}
for (const t of STAGES) $("tab-" + t).onclick = () => showTab(t);
document.querySelector(".tabs").addEventListener("keydown", (e) => {
  if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
  const now = STAGES.findIndex((t) => $("tab-" + t).getAttribute("aria-selected") === "true");
  const next = STAGES[(now + (e.key === "ArrowRight" ? 1 : STAGES.length - 1)) % STAGES.length];
  showTab(next); $("tab-" + next).focus();
});

/* ---------- claim with its key expressions marked ---------- */
function claimNodes(claim, terms) {
  const spans = [];
  const lower = claim.toLowerCase();
  terms.forEach((t) => {
    const at = t.expression ? lower.indexOf(t.expression.toLowerCase()) : -1;
    if (at >= 0) spans.push({ s: at, e: at + t.expression.length });
  });
  spans.sort((a, b) => a.s - b.s);
  const out = []; let pos = 0;
  for (const sp of spans) {
    if (sp.s < pos) continue;                       // overlapping expression: skip
    out.push(claim.slice(pos, sp.s), el("mark", { text: claim.slice(sp.s, sp.e) }));
    pos = sp.e;
  }
  out.push(claim.slice(pos));
  return out;
}

/* ---------- stages 1-3 ---------- */
const argLabel = (id) => `Argument ${id.slice(1)}`;
const pad = (n) => String(n).padStart(2, "0");

function stageHead(n, title, objective) {
  return [
    el("div", { class: "sheet-head mono" }, el("span", { text: `STAGE ${pad(n)} · ${title.toUpperCase()}` })),
    el("p", { class: "objective", text: objective }),
  ];
}
function nextButton(label, tab) {
  return el("div", { class: "foot" }, el("span", { text: "Next stage" }),
    el("button", { class: "btn", type: "button", text: label + " →", onclick: () => showTab(tab) }));
}

function renderAnalysis(a) {
  clear($("panel-analysis")).append(
    ...stageHead(1, "Climate analysis", "Expand the original claim in context, establish its literal meaning and identify the key concepts."),
    el("h1", { class: "claim-text" }, claimNodes(a.claim, a.key_terms)),
    el("table", { class: "terms" },
      el("thead", {}, el("tr", {}, el("th", { scope: "col", text: "Original expression" }), el("th", { scope: "col", text: "Expanded interpretation" }))),
      el("tbody", {}, a.key_terms.map((t) => el("tr", {}, el("th", { scope: "row", text: t.expression }), el("td", { text: t.interpretation }))))),
    el("div", { class: "expanded" }, el("h2", { class: "mono", text: "EXPANDED CLAIM" }), el("p", { text: a.expanded_claim })),
    nextButton("Questions arising from the claim", "questions"));
}

function renderQuestions(a) {
  clear($("panel-questions")).append(
    ...stageHead(2, "Questions arising from the claim", "Transform the claim into scientific and analytical questions that need investigating."),
    el("p", { class: "claim-text small", text: a.expanded_claim }),
    el("ol", { class: "numbered" }, a.questions.map((q, i) =>
      el("li", {}, el("span", { class: "num mono", text: pad(i + 1) }), el("span", { text: q })))),
    nextButton("Implied arguments", "arguments"));
}

function renderArguments(a) {
  clear($("panel-arguments")).append(
    ...stageHead(3, "Implied and debatable arguments", "Arguments someone might derive from the claim, particularly when it is used in the wider climate debate."),
    el("p", { class: "claim-text small", text: a.claim }),
    el("ol", { class: "numbered args" }, a.arguments.map((text, i) => {
      const id = "A" + pad(i + 1);
      return el("li", {},
        el("span", { class: "num mono", text: argLabel(id).toUpperCase() }),
        el("span", { class: "arg-text", text }),
        el("button", { class: "link-btn small", type: "button", text: "Evidence →",
          onclick: () => { evidenceArgument = id; evidenceView?.(); showTab("evidence"); } }));
    })),
    nextButton("Scientific evidence", "evidence"));
}

function renderLoading(claim) {
  for (const t of ["analysis", "questions", "arguments"]) {
    clear($("panel-" + t)).append(
      el("h1", { class: "claim-text", text: claim }),
      el("p", { class: "loading", role: "status", text: "Reading the claim…", style: "margin-top:32px" }));
  }
}
function renderError(panel, message, retry) {
  panel.append(el("p", { class: "errline", role: "alert", text: message }),
    retry ? el("button", { class: "btn quiet", type: "button", text: "Try again", onclick: retry, style: "margin-top:16px" }) : null);
}

/* ---------- evidence ---------- */
function prettyDoc(name) {
  return name.replace(/\.pdf$/i, "").replace(/_/g, " ").replace(/Chapter(\d+)/i, (_, n) => "Chapter " + parseInt(n, 10));
}
function pageText(p) { return p.length === 1 ? `p. ${p[0]}` : `pp. ${p[0]}–${p[p.length - 1]}`; }

function referenceNode(f) {
  const text = `${f.label || prettyDoc(f.document)} · ${pageText(f.pages)}`;
  return /^https:\/\//.test(f.url || "")
    ? el("a", { href: f.url, target: "_blank", rel: "noopener noreferrer", text })
    : el("span", { text });
}

function findingNode(f) {
  const strength = [f.likelihood, f.confidence && `${f.confidence} confidence`, f.stated_as_fact && "stated as fact"].filter(Boolean);
  const also = f.also_in || [];
  return el("div", { class: "finding" },
    el("p", { class: "stmt", text: f.statement }),
    el("blockquote", { text: `“${f.quote}”` }),
    el("div", { class: "meta" },
      referenceNode(f),
      strength.length ? el("span", { class: "strength", text: strength.join(" · ") }) : null),
    also.length ? el("details", { class: "also" },
      el("summary", { text: `Also stated in ${also.length} other ${also.length === 1 ? "document" : "documents"}` }),
      el("ul", {}, also.map((o) => el("li", { text: `${prettyDoc(o.document)} · ${pageText(o.pages)}` })))) : null);
}
const stanceOf = (f) => (STANCE_GROUPS.some(([k]) => k === f.stance) ? f.stance : "context");

function entryNode(e) {
  const groups = STANCE_GROUPS.map(([key, title]) => [key, title, e.findings.filter((f) => stanceOf(f) === key)]);
  return el("section", { class: "q" },
    el("h2", {}, el("span", { class: "tag", text: argLabel(e.argument_id).toUpperCase() }), e.argument),
    e.error ? el("p", { class: "errline", text: "The model could not search this argument (" + e.error + ")." })
      : !e.findings.length ? el("p", { class: "empty", text: "No verified evidence in the indexed documents." })
      : groups.filter(([key, , fs]) => fs.length || key !== "context").map(([key, title, fs]) =>
          el("div", { class: "stance-group " + key },
            el("h3", { class: "mono" }, el("span", { class: "stance " + key, text: title }), el("span", { class: "muted", text: String(fs.length) })),
            fs.length ? fs.map(findingNode)
              : el("p", { class: "empty", text: key === "supports" ? "No evidence in favour was found in the indexed documents." : "No evidence against was found in the indexed documents." }))));
}

function renderEvidence(analysis, entries, state) {
  evidenceView = () => renderEvidence(analysis, entries, state);
  const ids = analysis.arguments.map((_, i) => "A" + pad(i + 1));
  if (!ids.includes(evidenceArgument)) evidenceArgument = ids[0];
  const panel = clear($("panel-evidence"));
  panel.append(
    ...stageHead(4, "Scientific evidence", "Evidence in favour of and against each implied argument, quoted from official documents. Every quote is verified against its source."),
    el("p", { class: "claim-text small", text: analysis.claim }));
  if (state.running) {
    const pct = state.total ? Math.round((100 * state.done) / state.total) : 5;
    panel.append(el("div", { class: "progress", role: "status" },
      el("span", { class: "mono muted", text: state.total ? `SEARCHING OFFICIAL DOCUMENTS · ${state.done} OF ${state.total} ARGUMENTS` : (state.status || "SEARCHING OFFICIAL DOCUMENTS…").toUpperCase() }),
      el("div", { class: "bar" }, el("i", { style: `width:${pct}%` }))));
  }
  panel.append(el("div", { class: "chips", role: "tablist", "aria-label": "Evidence by argument" },
    ids.map((id) => {
      const e = entries.find((x) => x.argument_id === id);
      const count = (k) => e ? e.findings.filter((f) => stanceOf(f) === k).length : 0;
      return el("button", {
        class: "chip", type: "button", role: "tab", "aria-selected": id === evidenceArgument ? "true" : "false",
        title: analysis.arguments[ids.indexOf(id)],
        onclick: () => { evidenceArgument = id; renderEvidence(analysis, entries, state); },
      }, argLabel(id), el("span", { class: "count mono", text: e ? `${count("supports")} for · ${count("refutes")} against` : "…" }));
    })));
  if (state.notice) panel.append(el("p", { class: "empty", role: "status", text: state.notice }));
  const shown = entries.find((e) => e.argument_id === evidenceArgument);
  panel.append(el("div", { class: "rows" }, shown ? entryNode(shown)
    : state.running ? el("p", { class: "loading", role: "status", text: "Searching for evidence on this argument…", style: "margin-top:24px" })
    : null));
  if (state.error) renderError(panel, "Could not complete the evidence search: " + state.error, state.retry);
  const total = entries.reduce((n, e) => n + e.findings.length, 0);
  const badge = $("evidence-badge");
  badge.hidden = state.running || state.error ? true : !total;
  badge.textContent = total;
}

/* ---------- flow ---------- */
const aborted = (err) => err && err.name === "AbortError";

async function startEvidence(analysis, myRun, signal) {
  let entries = [];
  const retry = () => startEvidence(analysis, myRun, signal);
  renderEvidence(analysis, entries, { running: true, done: 0, total: 0 });
  try {
    await backend.evidence(analysis, {
      signal,
      onUpdate: (u) => {
        if (myRun !== run) return;
        entries = u.entries;
        renderEvidence(analysis, entries, { ...u, retry });
      },
    });
  } catch (err) {
    if (myRun !== run || aborted(err)) return;
    renderEvidence(analysis, entries, { running: false, error: err.message, retry });
  }
}

async function analyseClaim(claim) {
  await backendReady;
  const myRun = ++run;
  if (abort) abort.abort();
  abort = new AbortController();
  const { signal } = abort;
  $("home").hidden = true; $("result").hidden = false; $("new-claim").hidden = false; $("tagline").hidden = true;
  $("evidence-badge").hidden = true;
  evidenceArgument = null; evidenceView = null;
  clear($("panel-evidence")).append(el("p", { class: "empty", text: "The evidence search starts once the implied arguments are ready." }));
  showTab("analysis");

  if (backend.needsSettings && !settings.ready()) {
    clear($("panel-analysis")).append(el("h1", { class: "claim-text", text: claim }));
    renderError($("panel-analysis"), "Connect a language model first: open the “Language model” box at the top right, add your API key and the model name, then try again.", () => analyseClaim(claim));
    settings.open();
    return;
  }
  renderLoading(claim);
  try {
    backend.prepare();               // browser mode: start loading the index while the model reads the claim
    const analysis = await backend.analyze(claim, { signal });
    if (myRun !== run) return;
    renderAnalysis(analysis); renderQuestions(analysis); renderArguments(analysis);
    startEvidence(analysis, myRun, signal);          // evidence loads in the background
  } catch (err) {
    if (myRun !== run || aborted(err)) return;
    for (const t of ["analysis", "questions", "arguments"]) {
      clear($("panel-" + t)).append(el("h1", { class: "claim-text", text: claim }));
      renderError($("panel-" + t), err.message, () => analyseClaim(claim));
    }
  }
}

function reset() {
  run++;
  if (abort) abort.abort();
  $("result").hidden = true; $("home").hidden = false; $("new-claim").hidden = true; $("tagline").hidden = false;
  $("claim").focus();
}

function showNotice(text) {
  const n = $("index-notice");
  n.textContent = text;
  n.hidden = !text;
}

$("claim-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const claim = $("claim").value.trim();
  if (claim.length >= 3) analyseClaim(claim);
});
$("claim").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); $("claim-form").requestSubmit(); }
});
$("new-claim").onclick = reset;
for (const b of document.querySelectorAll("[data-example]")) {
  b.onclick = () => { $("claim").value = b.dataset.example; $("claim").focus(); };
}
document.querySelector(".brand").addEventListener("click", (e) => { e.preventDefault(); reset(); });

/* ---------- which backend? ---------- */
const NEEDS_MODEL = "This page has no server. Connect your own language model with the “Language model” box at the top right; your key stays in your browser.";

const backendReady = (async () => {
  const health = await detectServer();
  if (health) {                                       // `claims serve`: the server owns the model settings
    backend = createServerBackend(health);
    $("llm").hidden = true;
    showNotice(backend.notice);
    return;
  }
  settings = initSettings();
  backend = createBrowserBackend({ getConfig: settings.get });
  const refresh = () => showNotice(settings.ready() ? "" : NEEDS_MODEL);
  $("llm-form").addEventListener("input", refresh);
  refresh();
})();
