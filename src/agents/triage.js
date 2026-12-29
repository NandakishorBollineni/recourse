const store = require('../store');
const audit = require('../audit');
const queue = require('../queue');
const llm = require('../llm');
const carcRules = require('../rules/carc');
const { record } = require('./recorder');

// Planning weights, not measured outcomes: how often this desk's playbook wins
// on each denial category. They drive the recovery estimate and are labelled as
// estimates everywhere they surface.
const RECOVERY_WEIGHT = {
  auth: 0.7, clinical: 0.55, timely_filing: 0.6, contract: 0.95, coding: 0.8, data: 0.85,
  duplicate: 0, coverage: 0.15, eligibility: 0.1, patient: 0.05, unknown: 0.4, cob: 0.3,
  bundling: 0.4, credentialing: 0.2,
};

const ACTIONS = ['appeal', 'underpayment', 'corrected_claim', 'patient_responsibility', 'write_off', 'review'];

// Same idea at the action level: a planning weight, not a measured outcome.
const ACTION_WEIGHT = {
  appeal: 0.6, underpayment: 0.95, corrected_claim: 0.8,
  patient_responsibility: 0.05, write_off: 0, review: 0.4,
};

async function run({ orgId, caseId }) {
  const started = Date.now();
  const kase = await store.getCase(orgId, caseId);
  if (!kase) throw new Error(`case ${caseId} not found`);

  const rule = carcRules.lookup(kase.carc, kase.carc_group);
  const contract = await store.contractRate(orgId, kase.payer_id, kase.cpt);
  const unpaid = Math.max(0, kase.line_billed_cents - kase.paid_cents - kase.patient_resp_cents);

  let action = rule.action;
  let atRisk = unpaid;
  let note = '';

  if (rule.action === 'underpayment') {
    if (contract && kase.paid_cents < contract.contracted_rate_cents) {
      atRisk = contract.contracted_rate_cents - kase.paid_cents;
      note = `Paid ${usd(kase.paid_cents)} against a contracted ${usd(contract.contracted_rate_cents)} for CPT ${kase.cpt}.`;
    } else if (contract) {
      action = 'write_off';
      atRisk = 0;
      note = `Paid ${usd(kase.paid_cents)} meets the contracted ${usd(contract.contracted_rate_cents)} for CPT ${kase.cpt}; the difference is a contractual adjustment, not a recovery.`;
    } else {
      action = 'review';
      note = `No contracted rate on file for CPT ${kase.cpt}, so the desk cannot prove an underpayment.`;
    }
  } else if (action === 'patient_responsibility' || action === 'write_off') {
    atRisk = 0;
  }

  let confidence = rule.known ? 0.9 : 0.55;
  let rationale = buildRationale(kase, rule, contract, action, atRisk, note);
  let model = 'rules-only';
  let llmError = null;

  // A code the table does not know, or a case the table sends to a human, is
  // where a model earns its place: it reads the evidence and picks from a
  // closed action set. Its answer is validated, never trusted.
  if (!rule.known || action === 'review') {
    try {
      const evidence = await store.evidenceFor(orgId, caseId);
      const out = await llm.chat({
        system:
          'You triage US medical claim denials for a billing team. Choose exactly one action from: ' +
          ACTIONS.join(', ') +
          '. Rules: appeal = the payer was wrong or the denial is contestable with documents on hand; ' +
          'underpayment = the payer paid less than the contracted rate; corrected_claim = the claim itself needs fixing; ' +
          'patient_responsibility = the balance belongs to the patient; write_off = nothing is recoverable; ' +
          'review = a human must decide. Use only the facts given. Reply as JSON: ' +
          '{"action": string, "confidence": number between 0 and 1, "rationale": string under 60 words}.',
        user: [
          `Claim ${kase.claim_number}, CPT ${kase.cpt}, DOS ${kase.dos}.`,
          `Billed ${usd(kase.line_billed_cents)}, paid ${usd(kase.paid_cents)}, patient responsibility ${usd(kase.patient_resp_cents)}.`,
          `Adjustment ${kase.carc_group || 'n/a'}-${kase.carc || 'n/a'}: ${rule.title}.`,
          contract ? `Contracted rate for this CPT: ${usd(contract.contracted_rate_cents)}.` : 'No contracted rate on file.',
          `Evidence on hand: ${evidence.map((e) => `${e.label}=${e.value}`).join('; ')}`,
        ].join('\n'),
        temperature: 0.1,
        maxTokens: 900,
      });
      const picked = out.parsed && String(out.parsed.action || '').trim();
      if (ACTIONS.includes(picked)) {
        action = picked;
        if (typeof out.parsed.confidence === 'number') confidence = Math.max(0.3, Math.min(0.98, out.parsed.confidence));
        if (out.parsed.rationale) rationale = `${String(out.parsed.rationale).slice(0, 400)} (${note || rule.title})`;
        model = out.model;
      }
    } catch (err) {
      llmError = err.code === 'NO_PROVIDER' ? null : err.message;
    }
  }

  // The model may have changed the action, so the money follows the final
  // decision, not the one the rules table proposed.
  if (action === 'underpayment') {
    if (contract) {
      atRisk = Math.max(0, contract.contracted_rate_cents - kase.paid_cents);
    } else {
      action = 'review';
      atRisk = unpaid;
    }
  } else if (action === 'patient_responsibility' || action === 'write_off') {
    atRisk = 0;
  } else {
    atRisk = unpaid;
  }

  const weight = ACTION_WEIGHT[action] ?? 0.4;
  const expected = Math.round(atRisk * weight);

  await store.setCase(orgId, caseId, {
    action, status: 'triaged', at_risk_cents: atRisk, expected_recovery_cents: expected,
    confidence, rationale,
  });

  const evidence = [
    { kind: 'policy', ref: `CARC-${kase.carc || 'n/a'}`, label: 'Denial reason', value: `${kase.carc_group || ''}-${kase.carc || ''} ${rule.title}`, source_table: 'remittance_lines', source_id: kase.remittance_line_id },
    { kind: 'decision', ref: 'triage', label: 'Chosen action', value: action, source_table: 'cases', source_id: caseId },
    { kind: 'decision', ref: 'triage', label: 'Dollars at risk', value: (atRisk / 100).toFixed(2), source_table: 'cases', source_id: caseId },
  ];
  if (contract) {
    evidence.push({ kind: 'contract', ref: `contract/${kase.payer_id}/${kase.cpt}`, label: `Contracted rate CPT ${kase.cpt}`, value: (contract.contracted_rate_cents / 100).toFixed(2), source_table: 'contracts', source_id: `${kase.payer_id}:${kase.cpt}` });
  }
  if (kase.auth_number) {
    evidence.push({ kind: 'claim', ref: 'auth_number', label: 'Authorization on file', value: kase.auth_number, source_table: 'claims', source_id: kase.claim_id });
  }
  if (kase.note_ref) {
    evidence.push({ kind: 'claim', ref: 'note_ref', label: 'Clinical documentation on file', value: kase.note_ref, source_table: 'claims', source_id: kase.claim_id });
  }
  await store.addEvidence(orgId, caseId, evidence);

  await audit.append({
    orgId, actor: 'triage-agent', action: 'case.triaged', entity: 'case', entityId: caseId,
    payload: { action, at_risk_cents: atRisk, expected_recovery_cents: expected, confidence, model },
  });
  await record({
    orgId, caseId, stage: 'triage', agent: 'triage-agent', model, status: llmError ? 'degraded' : 'ok',
    latencyMs: Date.now() - started,
    input: { carc: kase.carc, carc_group: kase.carc_group, billed_cents: kase.line_billed_cents, paid_cents: kase.paid_cents },
    output: { action, at_risk_cents: atRisk, expected_recovery_cents: expected, confidence, rationale },
    error: llmError,
  });
  await queue.enqueue(orgId, caseId, 'policy');
  return { action, atRisk, expected, model };
}

function usd(cents) { return `$${(Number(cents || 0) / 100).toFixed(2)}`; }

function buildRationale(kase, rule, contract, action, atRisk, note) {
  const parts = [
    `${kase.carc_group || ''}-${kase.carc || ''} ${rule.title}.`,
    `Billed ${usd(kase.line_billed_cents)}, paid ${usd(kase.paid_cents)}${kase.patient_resp_cents ? `, patient responsibility ${usd(kase.patient_resp_cents)}` : ''}.`,
  ];
  if (note) parts.push(note);
  if (action === 'appeal' && kase.auth_number && rule.category === 'auth') {
    parts.push(`The claim master holds authorization ${kase.auth_number}, which is the document this denial turns on.`);
  }
  if (atRisk === 0) parts.push('Nothing is recoverable from the payer on this line.');
  return parts.join(' ');
}

module.exports = { run, RECOVERY_WEIGHT, ACTION_WEIGHT, ACTIONS };
