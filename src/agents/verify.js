const store = require('../store');
const audit = require('../audit');
const queue = require('../queue');
const llm = require('../llm');
const { record } = require('./recorder');

// Verify agent. This is the gate that makes the desk safe to leave running: a
// draft is checked against the evidence rows before a human ever sees it, and
// it fails closed. Every money figure must exist in the evidence, every
// citation must resolve, and the denial code and claim number must be right.
const BANNED = [
  /guarantee/i, /\bwill be paid\b/i, /bad faith/i, /fraud/i,
  /\bI (certify|swear)\b/i, /legal action/i,
];

function moneyTokens(text) {
  const out = new Set();
  for (const m of String(text).matchAll(/\$?\s?(\d{1,3}(?:,\d{3})*(?:\.\d{2})|\d+\.\d{2})/g)) {
    out.add(canonical(m[1]));
  }
  return [...out];
}

// One canonical form for an amount, so "$1,120.00", "1120.0" and "1120" match.
function canonical(v) {
  const n = Number(String(v).replace(/[$,\s]/g, ''));
  return Number.isFinite(n) ? n.toFixed(2) : String(v);
}

function normalise(v) {
  return canonical(v);
}

async function run({ orgId, caseId }) {
  const started = Date.now();
  const kase = await store.getCase(orgId, caseId);
  if (!kase) throw new Error(`case ${caseId} not found`);
  const evidence = await store.evidenceFor(orgId, caseId);
  const cited = evidence.map((e, i) => ({ id: `E${i + 1}`, ...e }));
  const body = kase.draft_body || '';

  const checks = [];
  const evidenceNumbers = new Set(cited.map((e) => normalise(e.value)).filter(Boolean));
  const allowed = new Set([
    ...evidenceNumbers,
    normalise(kase.line_billed_cents / 100),
    normalise(kase.paid_cents / 100),
    normalise(kase.at_risk_cents / 100),
    normalise(kase.patient_resp_cents / 100),
    normalise(kase.expected_recovery_cents / 100),
  ]);

  const untraceable = moneyTokens(body).filter((t) => !allowed.has(t));
  checks.push({
    name: 'every_amount_traces_to_evidence',
    ok: untraceable.length === 0,
    detail: untraceable.length ? `no evidence row for ${untraceable.join(', ')}` : `${moneyTokens(body).length} amounts traced`,
  });

  const citations = [...body.matchAll(/\[(E\d+)\]/g)].map((m) => m[1]);
  const badCitations = citations.filter((c) => !cited.some((e) => e.id === c));
  checks.push({
    name: 'citations_resolve',
    ok: badCitations.length === 0 && citations.length > 0,
    detail: badCitations.length ? `unknown ids ${[...new Set(badCitations)].join(', ')}` : `${new Set(citations).size} distinct evidence ids cited`,
  });

  checks.push({
    name: 'claim_number_present',
    ok: body.includes(kase.claim_number),
    detail: kase.claim_number,
  });

  const carcPresent = kase.carc ? body.includes(kase.carc) : true;
  checks.push({ name: 'denial_code_present', ok: carcPresent, detail: kase.carc || 'no code' });

  const bannedHits = BANNED.filter((re) => re.test(body)).map((re) => re.source);
  checks.push({ name: 'no_prohibited_claims', ok: bannedHits.length === 0, detail: bannedHits.join(', ') || 'clean' });

  const missing = [...body.matchAll(/\[MISSING:([^\]]+)\]/g)].map((m) => m[1].trim());
  checks.push({
    name: 'no_unresolved_placeholders',
    ok: missing.length === 0,
    detail: missing.length ? missing.join('; ') : 'none',
  });

  const minLength = kase.action === 'appeal' || kase.action === 'underpayment' ? 400 : 120;
  const lengthOk = body.length >= minLength && body.length <= 6000;
  checks.push({ name: 'length_in_range', ok: lengthOk, detail: `${body.length} chars` });

  // Model cross-check: ask a second call whether each sentence is supported.
  // It can only add failures, never clear one the deterministic checks raised.
  let model = 'rules-only';
  let llmNote = null;
  if (llm.provider() && (kase.action === 'appeal' || kase.action === 'underpayment')) {
    try {
      const out = await llm.chat({
        system: 'You audit appeal letters. For each sentence that asserts a fact, decide whether the EVIDENCE supports it. Reply as JSON: {"unsupported": [{"sentence": string, "why": string}]}. An empty array means everything is supported.',
        user: `EVIDENCE:\n${cited.map((e) => `${e.id}. ${e.label}: ${e.value}`).join('\n')}\n\nLETTER:\n${body}`,
        temperature: 0,
        maxTokens: 1400,
      });
      model = out.model;
      const unsupported = Array.isArray(out.parsed?.unsupported) ? out.parsed.unsupported : [];
      checks.push({
        name: 'model_support_check',
        ok: unsupported.length === 0,
        detail: unsupported.length ? unsupported.slice(0, 3).map((u) => u.why || u.sentence).join(' | ') : 'no unsupported sentences',
      });
    } catch (err) {
      llmNote = err.message;
    }
  }

  const failed = checks.filter((c) => !c.ok);
  const ok = failed.length === 0;
  const feedback = failed.map((f) => `${f.name}: ${f.detail}`).join('; ').slice(0, 600);
  const report = { ok, checks, model, feedback: ok ? null : feedback, checked_at: new Date().toISOString(), llm_note: llmNote };

  let status;
  let requeue = false;
  if (ok) status = 'awaiting_approval';
  else if (Number(kase.draft_version) < 2) { status = 'revision_required'; requeue = true; }
  else status = 'needs_review';

  await store.setCase(orgId, caseId, { status, verify_report: JSON.stringify(report) });
  await audit.append({
    orgId, actor: 'verify-agent', action: ok ? 'case.verified' : 'case.verification_failed',
    entity: 'case', entityId: caseId,
    payload: { ok, failed: failed.map((f) => f.name), status, model },
  });
  await record({
    orgId, caseId, stage: 'verify', agent: 'verify-agent', model, status: ok ? 'ok' : 'failed',
    latencyMs: Date.now() - started,
    input: { draft_version: kase.draft_version },
    output: report,
    error: ok ? null : feedback,
  });
  if (requeue) await queue.enqueue(orgId, caseId, 'draft', { delaySeconds: 1 });
  return { ok, status, failed: failed.map((f) => f.name), report };
}

module.exports = { run, moneyTokens, normalise };
