// Port of src/climate_claims/{analysis,evidence}: same prompts, same checks, same result shape
// as the Python pipeline, so the interface can show either.
import { chatJson, ModelOutputError } from './llm.js';
import { LLMError } from './providers.js';

export const STANCES = ['supports', 'refutes', 'context'];
export const MAX_WINDOWS = 8;         // passages shown to the model per implied argument
export const MAX_ARGUMENTS = 6;
export const MAX_QUERIES = 4;
export const MAX_QUOTE_WORDS = 40;
export const DEFAULT_WORKERS = 4;     // parallel LLM calls

const isObject = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const strings = (xs) => xs.map((x) => String(x ?? '').trim()).filter(Boolean);

/** 'A01', 'A02' ... the id of the n-th implied argument (1-based). */
export const argumentId = (n) => `A${String(n).padStart(2, '0')}`;

// ---------- stages 1-3: climate analysis, questions, implied arguments ----------
export function validateAnalysis(d) {
  const bad = (what) => new ModelOutputError(`LLM output missing or invalid field: ${what}`);
  if (!Array.isArray(d?.key_terms)) throw bad('key_terms');
  if (typeof d.expanded_claim !== 'string') throw bad('expanded_claim');
  if (!Array.isArray(d.questions)) throw bad('questions');
  if (!Array.isArray(d.arguments)) throw bad('arguments');
  const a = {
    key_terms: d.key_terms.map((x) => {
      if (!isObject(x) || x.expression == null || x.interpretation == null) throw bad('key_terms');
      return { expression: String(x.expression).trim(), interpretation: String(x.interpretation).trim() };
    }),
    expanded_claim: d.expanded_claim.trim(),
    questions: strings(d.questions),
    arguments: strings(d.arguments).slice(0, MAX_ARGUMENTS),
  };
  if (!a.key_terms.length || !a.expanded_claim) throw new ModelOutputError('The climate analysis (key terms and expanded claim) is empty');
  if (!a.questions.length) throw new ModelOutputError('No questions were derived from the claim');
  if (!a.arguments.length) throw new ModelOutputError('No implied arguments were derived from the claim');
  return a;
}

export async function analyze(cfg, claim, prompts, { signal, fetchImpl } = {}) {
  const data = await chatJson(cfg, prompts.analyze, `Claim: ${claim}`,
                              { validate: validateAnalysis, signal, fetchImpl });
  return { claim, ...data };
}

// ---------- stage 4a: how to search for evidence on each argument ----------
/** Fallback for argument n (1-based): search with the argument and the expanded claim. */
export function basicNeed(a, n) {
  const text = a.arguments[n - 1];
  return { id: argumentId(n), proposition: text, supporting: '', refuting: '',
           queries: [...new Set([text, a.expanded_claim].filter(Boolean))] };
}
export const basicNeeds = (a) => a.arguments.map((_, i) => basicNeed(a, i + 1));

/** One need per argument, in argument order. Malformed or missing plan items fall back to the
 *  basic need for that argument; a plan with no usable item at all is an error. */
export function parseNeeds(data, a) {
  const raw = isObject(data) ? data.arguments : null;
  if (!Array.isArray(raw)) throw new ModelOutputError("The plan has no 'arguments' list");
  const planned = new Map();
  for (const item of raw) {
    if (!isObject(item) || !Array.isArray(item.queries)) continue;
    const n = Number.parseInt(item.n, 10);
    const queries = [...new Set(item.queries.filter((q) => typeof q === 'string' && q.trim()).map((q) => q.trim()))];
    if (n >= 1 && n <= a.arguments.length && queries.length && !planned.has(n)) {
      planned.set(n, { ...item, queries: queries.slice(0, MAX_QUERIES) });
    }
  }
  if (!planned.size) throw new ModelOutputError('The plan contains no valid entry for any argument');
  return a.arguments.map((text, i) => {
    const p = planned.get(i + 1);
    if (!p) return basicNeed(a, i + 1);
    return { id: argumentId(i + 1), proposition: text, supporting: String(p.supporting ?? '').trim(),
             refuting: String(p.refuting ?? '').trim(), queries: p.queries };
  });
}

export function planPayload(a, documents) {
  return {
    analysis: {
      claim: a.claim, expanded_claim: a.expanded_claim, questions: a.questions,
      arguments: a.arguments.map((argument, i) => ({ n: i + 1, argument })),
    },
    available_documents: documents,
  };
}

export async function makePlan(cfg, analysis, documents, prompts, { signal, fetchImpl } = {}) {
  return chatJson(cfg, prompts.plan, JSON.stringify(planPayload(analysis, documents), null, 1),
                  { temperature: 0.2, validate: (d) => parseNeeds(d, analysis), signal, fetchImpl });
}

/** The search plan for every argument, or basic queries (and the reason) if the model cannot make one. */
export async function planNeeds(cfg, analysis, documents, prompts, opts) {
  try {
    return { needs: await makePlan(cfg, analysis, documents, prompts, opts), planError: null };
  } catch (e) {
    if (!(e instanceof ModelOutputError || e instanceof LLMError)) throw e;
    return { needs: basicNeeds(analysis), planError: `Could not plan the evidence search, searched with the arguments themselves (${e.message})` };
  }
}

// ---------- stage 4b: retrieve, extract, verify ----------
export const windowId = (w) => `${w.doc}:${w.lo}-${w.hi}`;
export const windowText = (w) => w.sentences.map(([, t]) => t).join(' ');

export function formatWindows(windows) {
  return windows.map((w) =>
    `[${windowId(w)}]\nKey sentences: ${w.hitSentences.join(' | ')}\nFull passage: ${windowText(w)}`).join('\n\n');
}

/** Search with every query of the need; keep each passage once, best score first. */
export async function gatherWindows(retriever, need, limit = MAX_WINDOWS) {
  const best = new Map();
  for (const q of need.queries) {
    for (const w of await retriever.search(q)) {
      const id = windowId(w);
      if (!best.has(id) || w.score > best.get(id).score) best.set(id, w);
    }
  }
  return [...best.values()].sort((a, b) => b.score - a.score).slice(0, limit);
}

export function needPrompt(need, windows) {
  const lines = [`ARGUMENT: ${need.proposition}`];
  if (need.supporting) lines.push(`A SOURCE IN FAVOUR OF IT WOULD SAY: ${need.supporting}`);
  if (need.refuting) lines.push(`A SOURCE AGAINST IT WOULD SAY: ${need.refuting}`);
  return `${lines.join('\n')}\n\nPASSAGES:\n${formatWindows(windows)}`;
}

export const norm = (s) => s.toLowerCase().split(/\s+/).filter(Boolean).join(' ');

/** Pages spanned by `quote` if it appears verbatim in the window, else null. */
export function locate(quote, window) {
  const q = norm(quote);
  if (!q) return null;
  const sents = window.sentences.map(([, t]) => norm(t));
  const starts = [];
  let pos = 0;
  for (const s of sents) { starts.push(pos); pos += s.length + 1; }
  const at = sents.join(' ').indexOf(q);
  if (at < 0) return null;
  const end = at + q.length - 1;
  const lastStartBefore = (p) => starts.reduce((acc, s, i) => (s <= p ? i : acc), 0);
  const pages = new Set();
  for (let i = lastStartBefore(at); i <= lastStartBefore(end); i++) pages.add(window.sentences[i][0]);
  return [...pages].sort((x, y) => x - y);
}

const NUMBER = /\d+(?:[.,]\d+)?/g;
/** Every number in the statement must also appear in the quote (catches paraphrase drift). */
export function numbersSupported(statement, quote) {
  const inQuote = new Set(quote.match(NUMBER) ?? []);
  return (statement.match(NUMBER) ?? []).every((n) => inQuote.has(n));
}

// Strength of evidence, read from the quote itself (no LLM).
const LIKELIHOOD = /\b(exceptionally unlikely|extremely unlikely|very unlikely|unlikely|virtually certain|extremely likely|very likely|more likely than not|about as likely as not|likely)\b/i;
const CONFIDENCE = /\b(very high|high|medium|low|very low) confidence\b/i;
export function strength(quote) {
  const lik = LIKELIHOOD.exec(quote), conf = CONFIDENCE.exec(quote);
  return {
    likelihood: lik ? lik[1].toLowerCase() : null,
    confidence: conf ? conf[1].toLowerCase() : null,
    stated_as_fact: quote.toLowerCase().includes('unequivocal'),
  };
}

/** Keep only findings whose quote literally appears in the cited window, is short enough,
 *  and whose statement adds no numbers the quote lacks. */
export function verify(raw, windows) {
  const byId = new Map(windows.map((w) => [windowId(w), w]));
  const good = [];
  for (const f of raw) {
    if (!isObject(f)) continue;
    const w = byId.get(f.passage_id);
    const quote = String(f.quote ?? ''), statement = String(f.statement ?? '');
    if (!(w && statement) || quote.split(/\s+/).filter(Boolean).length > MAX_QUOTE_WORDS) continue;
    if (!numbersSupported(statement, quote)) continue;
    const pages = locate(quote, w);
    if (!pages) continue;
    good.push({
      statement, quote, document: w.doc, pages, passage_id: windowId(w),
      label: '', url: '', ...strength(quote),
      also_in: [], stance: STANCES.includes(f.stance) ? f.stance : null,
    });
  }
  return good;
}

/** Label and link (to the cited page) from sources.json. */
export function addLink(finding, sources) {
  const info = sources?.[finding.document] ?? {};
  finding.label = info.label ?? finding.document;
  finding.url = info.url ? `${info.url}#page=${finding.pages[0]}` : '';
  return finding;
}

// ---------- collapse copies of one finding across documents (see evidence/dedupe.py) ----------
const RANKS = [[/chapter|_ch\d/i, 0], [/(^|[_\W])TS([_\W]|$)|technical.?summary/i, 1],
               [/SYR|synthesis/i, 3], [/SPM|summary.?for.?policy/i, 2]];   // SYR before SPM: SYR_SPM is a synthesis

export function sourceRank(doc) {
  for (const [pattern, rank] of RANKS) if (pattern.test(doc)) return rank;
  return 1;
}

export function dedupeFindings(entries) {
  const groups = new Map();
  entries.forEach((e, ei) => e.findings.forEach((f, fi) => {
    const key = norm(f.quote);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push([ei, fi]);
  }));

  const drop = new Set();
  for (const members of groups.values()) {
    if (members.length === 1) continue;
    const rank = (m) => sourceRank(entries[m[0]].findings[m[1]].document);
    const keep = [...members].sort((a, b) => rank(a) - rank(b) || a[0] - b[0] || a[1] - b[1])[0];
    const primary = entries[keep[0]].findings[keep[1]];
    const seen = new Set([`${primary.document}|${primary.pages}`]);
    for (const m of members) {
      if (m === keep) continue;
      const f = entries[m[0]].findings[m[1]];
      const key = `${f.document}|${f.pages}`;
      if (!seen.has(key)) {
        seen.add(key);
        (primary.also_in ??= []).push({ document: f.document, pages: f.pages });
      }
      drop.add(`${m[0]}:${m[1]}`);
    }
  }
  return entries.map((e, ei) => ({ ...e, findings: e.findings.filter((_, fi) => !drop.has(`${ei}:${fi}`)) }));
}

// ---------- stage 4: the whole evidence run ----------
async function ask(cfg, system, need, windows, sources, { signal, fetchImpl }) {
  const entry = { argument_id: need.id, argument: need.proposition,
                  supporting: need.supporting, refuting: need.refuting, queries: need.queries, findings: [] };
  try {
    const data = await chatJson(cfg, system, needPrompt(need, windows), { temperature: 0.1, signal, fetchImpl });
    const verified = verify(Array.isArray(data.findings) ? data.findings : [], windows);
    entry.findings = verified.map((f) => addLink(f, sources));
  } catch (e) {
    if (!(e instanceof ModelOutputError || e instanceof LLMError)) throw e;     // aborts and bugs propagate
    entry.error = e.message;                                                     // a failing argument is recorded, not fatal
  }
  return entry;
}

/** Evidence for and against each implied argument: plan, retrieve, extract and verify.
 *  `onEntry(entry, done, total)` is called as results arrive, always in argument order
 *  (an entry that finishes early waits for the ones before it). */
export async function runEvidence(cfg, analysis, retriever, prompts, sources = {},
                                  { signal, fetchImpl, onEntry, workers = DEFAULT_WORKERS } = {}) {
  const io = { signal, fetchImpl };
  const documents = retriever.meta.docs.map((d) => d.name);
  const { needs, planError } = await planNeeds(cfg, analysis, documents, prompts, io);

  const jobs = [];                                     // retrieval is sequential, the slow LLM calls are not
  for (const need of needs) jobs.push([need, await gatherWindows(retriever, need)]);

  const total = jobs.length;
  const results = new Array(total).fill(null);
  let nextJob = 0, nextEmit = 0, done = 0;
  const worker = async () => {
    for (let i = nextJob++; i < total; i = nextJob++) {
      results[i] = await ask(cfg, prompts.evidence, jobs[i][0], jobs[i][1], sources, io);
      done++;
      while (nextEmit < total && results[nextEmit]) {
        const entry = results[nextEmit++];       // (not inside `onEntry?.(...)`: optional calls skip their arguments)
        onEntry?.(entry, done, total);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, workers), total) }, worker));

  // collapse copies of one finding across documents *within* an argument; the same quote can legitimately
  // appear under several arguments (it may support one and contradict another)
  const evidence = results.map((e) => dedupeFindings([e])[0]);
  return {
    claim: analysis.claim,
    llm_provider: cfg.provider,
    llm_model: cfg.model,
    embedding_model: retriever.meta.emb_model,
    context_sentences: retriever.meta.context,
    index_documents: Object.fromEntries(retriever.meta.docs.map((d) => [d.name, d.sha])),
    plan: needs,
    plan_error: planError,
    evidence,
  };
}
