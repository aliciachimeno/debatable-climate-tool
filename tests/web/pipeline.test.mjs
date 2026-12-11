import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  locate, verify, strength, validateAnalysis, basicNeeds, parseNeeds, planPayload, formatWindows, windowId,
  dedupeFindings, sourceRank, gatherWindows, needPrompt, addLink, runEvidence, analyze, argumentId, MAX_ARGUMENTS,
} from '../../src/climate_claims/web/static/js/pipeline.js';

// the reference case, shared with the Python tests
const REFERENCE = JSON.parse(await readFile(new URL('../fixtures/climate_has_always_changed.json', import.meta.url), 'utf8'));
const { claim: _claim, ...ANALYSIS } = REFERENCE;

const win = () => ({ doc: 'doc.pdf', lo: 0, hi: 2, score: 0.9, hitSentences: ['Gamma delta.'],
  sentences: [[1, 'Alpha beta.'], [1, 'Gamma delta.'], [2, 'Epsilon zeta.']] });

// ---- same cases as tests/test_verify.py ----
test('locate: exact, spanning pages, case/whitespace, altered', () => {
  assert.deepEqual(locate('Gamma delta.', win()), [1]);
  assert.deepEqual(locate('Gamma delta. Epsilon zeta.', win()), [1, 2]);
  assert.deepEqual(locate('gamma   DELTA.', win()), [1]);
  assert.equal(locate('Gamma delta changed.', win()), null);
  assert.equal(locate('', win()), null);
});

test('verify keeps only findings whose quote is in the cited window', () => {
  const w = win();
  const out = verify([
    { statement: 'sa', passage_id: windowId(w), quote: 'Gamma delta.', stance: 'refutes' },
    { statement: 'sb', passage_id: windowId(w), quote: 'made up' },
    { statement: 'sc', passage_id: 'other:0-1', quote: 'Gamma delta.' },
    { statement: '', passage_id: windowId(w), quote: 'Gamma delta.' },
    'junk', null,
  ], [w]);
  assert.equal(out.length, 1);
  assert.deepEqual({ ...out[0] }, { statement: 'sa', quote: 'Gamma delta.', document: 'doc.pdf', pages: [1],
    passage_id: 'doc.pdf:0-2', label: '', url: '', likelihood: null, confidence: null, stated_as_fact: false,
    also_in: [], stance: 'refutes' });
});

test('invalid stance falls back to null', () => {
  const w = win();
  const [f] = verify([{ statement: 's', passage_id: windowId(w), quote: 'Gamma delta.', stance: 'banana' }], [w]);
  assert.equal(f.stance, null);
});

test('long quote rejected', () => {
  const words = Array.from({ length: 41 }, (_, i) => `w${i}`).join(' ');
  const w = { doc: 'd.pdf', lo: 0, hi: 0, score: 1, hitSentences: [words], sentences: [[1, words]] };
  assert.deepEqual(verify([{ statement: 's', passage_id: windowId(w), quote: words }], [w]), []);
});

test('numbers in the statement must be in the quote', () => {
  const t = 'Warming reached 1.1 degrees.';
  const w = { doc: 'd.pdf', lo: 0, hi: 0, score: 1, hitSentences: [t], sentences: [[1, t]] };
  assert.equal(verify([{ statement: 'It reached 1.1 degrees.', passage_id: windowId(w), quote: t }], [w]).length, 1);
  assert.deepEqual(verify([{ statement: 'It reached 1.5 degrees.', passage_id: windowId(w), quote: t }], [w]), []);
});

test('strength is extracted from the quote', () => {
  assert.equal(strength('It is unequivocal that human influence has warmed the atmosphere.').stated_as_fact, true);
  assert.deepEqual(strength('It is extremely likely that humans caused it (very high confidence).'),
    { likelihood: 'extremely likely', confidence: 'very high', stated_as_fact: false });
  assert.deepEqual(strength('Warming was observed.'), { likelihood: null, confidence: null, stated_as_fact: false });
  assert.equal(strength('It is very unlikely that this occurred.').likelihood, 'very unlikely');
});

// ---- same cases as tests/test_dedupe.py ----
const finding = (doc, pages, quote = 'It is unequivocal that human influence has warmed the atmosphere.') =>
  ({ statement: 's', quote, document: doc, pages, passage_id: `${doc}:0-1` });

test('source rank prefers chapters over summaries', () => {
  const ranks = ['IPCC_AR6_WGI_Chapter03.pdf', 'IPCC_AR6_WGI_TS.pdf', 'IPCC_AR6_WGI_SPM.pdf', 'IPCC_AR6_SYR_SPM.pdf'].map(sourceRank);
  assert.deepEqual(ranks, [0, 1, 2, 3]);
});

test('duplicates collapse to the chapter', () => {
  const entries = [
    { argument_id: 'A01', findings: [finding('IPCC_AR6_SYR_SPM.pdf', [11])] },
    { argument_id: 'A02', findings: [finding('IPCC_AR6_WGI_Chapter03.pdf', [3]), finding('IPCC_AR6_WGI_Chapter01.pdf', [26])] },
  ];
  const out = dedupeFindings(entries);
  const kept = out.flatMap((e) => e.findings);
  assert.equal(kept.length, 1);
  assert.match(kept[0].document, /^IPCC_AR6_WGI_Chapter0/);
  assert.ok(kept[0].also_in.some((a) => a.document === 'IPCC_AR6_SYR_SPM.pdf'));
  assert.deepEqual(out[0].findings, []);
});

test('distinct quotes are kept', () => {
  const entries = [{ argument_id: 'A01', findings: [finding('a.pdf', [1], 'One thing.'), finding('a.pdf', [2], 'Another thing.')] }];
  assert.equal(dedupeFindings(entries)[0].findings.length, 2);
});

// ---- stages 1-3 + the stage 4 plan (same cases as tests/test_analysis.py) ----
test('validateAnalysis accepts the reference case and rejects bad output', () => {
  const a = validateAnalysis(ANALYSIS);
  assert.deepEqual(a.key_terms.map((t) => t.expression), ['Always', 'Climate', 'Changed']);
  assert.equal(a.questions.length, 4);
  assert.equal(a.arguments.length, 2);
  assert.throws(() => validateAnalysis({ ...ANALYSIS, key_terms: [] }), /climate analysis/);
  assert.throws(() => validateAnalysis({ ...ANALYSIS, expanded_claim: ' ' }), /climate analysis/);
  assert.throws(() => validateAnalysis({ ...ANALYSIS, questions: [''] }), /questions/);
  assert.throws(() => validateAnalysis({ ...ANALYSIS, arguments: [] }), /arguments/);
  assert.throws(() => validateAnalysis({ ...ANALYSIS, key_terms: [{ expression: 'x' }] }), /key_terms/);
  assert.equal(validateAnalysis({ ...ANALYSIS, arguments: Array.from({ length: 10 }, (_, i) => `a${i}`) }).arguments.length, MAX_ARGUMENTS);
});

test('the reference case is the example in the analyze prompt', async () => {
  const prompt = await readFile(new URL('../../src/climate_claims/prompts/analyze.md', import.meta.url), 'utf8');
  for (const t of [ANALYSIS.expanded_claim, ...ANALYSIS.questions, ...ANALYSIS.arguments]) assert.ok(prompt.includes(t), t);
});

test('argument ids, basic needs and prompt layout match the Python ones', () => {
  const a = REFERENCE;
  assert.deepEqual([argumentId(1), argumentId(12)], ['A01', 'A12']);
  assert.deepEqual(basicNeeds(a).map((n) => [n.id, n.proposition, n.queries]), [
    ['A01', a.arguments[0], [a.arguments[0], a.expanded_claim]],
    ['A02', a.arguments[1], [a.arguments[1], a.expanded_claim]]]);
  assert.equal(formatWindows([win()]), '[doc.pdf:0-2]\nKey sentences: Gamma delta.\nFull passage: Alpha beta. Gamma delta. Epsilon zeta.');
  assert.equal(needPrompt({ proposition: 'P', supporting: 'S', refuting: '' }, [win()]),
    'ARGUMENT: P\nA SOURCE IN FAVOUR OF IT WOULD SAY: S\n\nPASSAGES:\n' + formatWindows([win()]));
  assert.deepEqual(planPayload(a, ['d.pdf']).analysis.arguments[1], { n: 2, argument: a.arguments[1] });
});

test('parseNeeds: one need per argument in order, never reworded, missing ones fall back', () => {
  const a = REFERENCE;
  const needs = parseNeeds({ arguments: [
    { n: 2, supporting: 's2', refuting: 'r2', queries: ['q', 'q', ' q2 ', 3, 'q3', 'q4', 'q5'] },
    { n: 9, queries: ['out of range'] },
    'junk',
  ] }, a);
  assert.deepEqual(needs.map((n) => n.id), ['A01', 'A02']);
  assert.deepEqual(needs.map((n) => n.proposition), a.arguments);
  assert.deepEqual(needs[1].queries, ['q', 'q2', 'q3', 'q4']);
  assert.deepEqual(needs[0].queries, [a.arguments[0], a.expanded_claim]);      // left out of the plan
  assert.throws(() => parseNeeds({}, a), /no 'arguments'/);
  assert.throws(() => parseNeeds({ arguments: [{ n: 1, queries: [] }] }, a), /no valid entry/);
});

test('addLink uses label and the cited page', () => {
  const f = addLink({ document: 'd.pdf', pages: [7, 8] }, { 'd.pdf': { label: 'Report D', url: 'https://x.org/d.pdf' } });
  assert.deepEqual([f.label, f.url], ['Report D', 'https://x.org/d.pdf#page=7']);
  const g = addLink({ document: 'z.pdf', pages: [1] }, {});
  assert.deepEqual([g.label, g.url], ['z.pdf', '']);
});

// ---- gatherWindows + the whole run (mirrors tests/test_evidence_parallel.py) ----
const OPENAI_CFG = { provider: 'openai', baseUrl: '', apiKey: 'k', model: 'm' };
const content = (obj) => ({ ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: typeof obj === 'string' ? obj : JSON.stringify(obj) } }] }) });
const prompts = { analyze: 'A', plan: 'P', evidence: 'E' };
const makeRetriever = () => ({
  meta: { emb_model: 'x', context: 7, docs: [{ name: 'doc.pdf', sha: 'abc' }] },
  search: async (q) => [{ ...win(), score: q === 'low' ? 0.1 : 0.9 }],
});

test('gatherWindows keeps each passage once with its best score', async () => {
  const got = await gatherWindows(makeRetriever(), { queries: ['low', 'high'] });
  assert.equal(got.length, 1);
  assert.equal(got[0].score, 0.9);
});

test('plan failure falls back to basic needs; order preserved; errors isolated', async () => {
  const analysis = { claim: 'c', ...ANALYSIS, arguments: ['a1', 'h1', 'a3'] };
  const w = win();
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    const system = body.messages[0].content, user = body.messages[1].content;
    if (system === 'P') return content('not json');                       // the plan never works
    if (user.includes('ARGUMENT: h1')) throw new TypeError('Failed to fetch');    // h1 call dies
    await new Promise((r) => setTimeout(r, user.includes('ARGUMENT: a1') ? 30 : 0));   // the first finishes last
    return content({ findings: [{ statement: 's', quote: 'Gamma delta.', passage_id: windowId(w), stance: 'supports' }] });
  };
  const order = [];
  const result = await runEvidence(OPENAI_CFG, analysis, makeRetriever(), prompts, { 'doc.pdf': { label: 'Doc', url: 'https://x.org/doc.pdf' } },
    { fetchImpl, onEntry: (e, done, total) => order.push([e.argument_id, done, total]) });

  assert.deepEqual(result.evidence.map((e) => e.argument_id), ['A01', 'A02', 'A03']);
  assert.deepEqual(order.map((o) => o[0]), ['A01', 'A02', 'A03']);        // argument order, even though A01 was slowest
  assert.ok(order.every((o) => o[2] === 3));
  assert.match(result.plan_error, /^Could not plan the evidence search/);
  assert.ok(result.evidence[1].error);                                    // h1 failed, the run went on
  assert.ok(result.evidence[2].findings.length);                          // a3 fine
  const f = result.evidence[0].findings[0];
  assert.deepEqual([f.pages, f.stance, f.label, f.url], [[1], 'supports', 'Doc', 'https://x.org/doc.pdf#page=1']);
  assert.deepEqual(result.index_documents, { 'doc.pdf': 'abc' });
});

test('a good plan is used and sent the arguments and available documents', async () => {
  const analysis = REFERENCE;
  const seen = [];
  const fetchImpl = async (_url, init) => {
    const [sys, usr] = JSON.parse(init.body).messages.map((m) => m.content);
    seen.push([sys, usr]);
    if (sys === 'P') return content({ arguments: [{ n: 1, supporting: 'sup', refuting: 'ref', queries: ['q'] }, { n: 2, queries: ['q2'] }] });
    return content({ findings: [] });
  };
  const result = await runEvidence(OPENAI_CFG, analysis, makeRetriever(), prompts, {}, { fetchImpl });
  const plan = JSON.parse(seen[0][1]);
  assert.deepEqual(plan.available_documents, ['doc.pdf']);
  assert.equal(plan.analysis.claim, analysis.claim);
  assert.equal(plan.analysis.arguments.length, 2);
  assert.equal(result.plan_error, null);
  assert.deepEqual(result.plan.map((n) => n.id), ['A01', 'A02']);
  const first = seen.slice(1).find(([, u]) => u.startsWith(`ARGUMENT: ${analysis.arguments[0]}`));
  assert.match(first[1], /\nA SOURCE IN FAVOUR OF IT WOULD SAY: sup\nA SOURCE AGAINST IT WOULD SAY: ref/);
});

test('analyze adds the claim and retries invalid structure', async () => {
  const answers = [content({ key_terms: 'x' }), content(ANALYSIS)];
  const a = await analyze(OPENAI_CFG, 'The climate has always changed', prompts, { fetchImpl: async () => answers.shift() });
  assert.equal(a.claim, 'The climate has always changed');
  assert.equal(answers.length, 0);
});
