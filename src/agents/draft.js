const store = require('../store');
const audit = require('../audit');
const queue = require('../queue');
const llm = require('../llm');
const { record } = require('./recorder');

// Draft agent. Each action gets the artifact it actually needs, and the model
// only writes the one artifact it is good at: the appeal letter. It may not
// write a number there either. Every figure, code and date has to be cited to
// an evidence row, and the verify agent rejects anything it cannot trace.
const CORRECTIONS = {
  '4': ['Add the modifier the payer requires for this procedure code', 'Resubmit with the corrected procedure/modifier pair'],
  '11': ['Correct the diagnosis pointer so it matches the procedure performed', 'Resubmit the claim with the amended diagnosis'],
  '16': ['Supply the missing data element named on the remittance advice', 'Resubmit the completed claim within the filing window'],
  '151': ['Correct the subscriber or patient identifiers so they match the payer record', 'Resubmit with the verified eligibility data'],
};

async function run({ orgId, caseId }) {
  const started = Date.now();
  const kase = await store.getCase(orgId, caseId);
  if (!kase) throw new Error(`case ${caseId} not found`);
  const evidence = await store.evidenceFor(orgId, caseId);
  const cited = evidence.map((e, i) => ({ id: `E${i + 1}`, ...e }));
  const feedback = kase.verify_report && kase.verify_report.feedback ? kase.verify_report.feedback : null;

  if (kase.action === 'review') {
    await store.setCase(orgId, caseId, {
      status: 'needs_review',
      verify_report: JSON.stringify({ ok: false, checks: [], feedback: 'triage returned review: a human decides this line', checked_at: new Date().toISOString() }),
    });
    await audit.append({
      orgId, actor: 'draft-agent', action: 'case.routed_to_human', entity: 'case', entityId: caseId,
      payload: { action: kase.action, reason: 'no automatic artifact for a review decision' },
    });
    await record({
      orgId, caseId, stage: 'draft', agent: 'draft-agent', model: 'rules-only', status: 'skipped',
      latencyMs: Date.now() - started, input: { action: kase.action },
      output: { status: 'needs_review', reason: 'triage returned review' },
    });
    return { version: kase.draft_version, model: 'none', chars: 0, routed: 'needs_review' };
  }

  let body = null;
  let model = 'template';
  let llmError = null;

  if (kase.action === 'appeal' || kase.action === 'underpayment') {
    try {
      const out = await llm.chat({
        system: [
          'You write first-level appeal letters for a US medical billing team.',
          'Hard rules:',
          '- Use only facts listed in EVIDENCE. Never invent an amount, date, code, name, authorization number or clinical detail.',
          '- Cite the evidence id in square brackets after each factual sentence, for example [E2].',
          '- If a fact the letter needs is not in the evidence, write [MISSING: what is needed] and continue.',
          '- Never promise an outcome, never claim the payer acted in bad faith, never cite a policy you were not given.',
          '- 180 to 320 words, plain professional English, no marketing language.',
          'Reply as JSON: {"letter": string}.',
        ].join('\n'),
        user: [
          `Claim ${kase.claim_number}, CPT ${kase.cpt}, date of service ${kase.dos}.`,
          `Payer: ${kase.payer_name}. Provider NPI: ${kase.provider_npi || 'not on file'}.`,
          `Action requested: ${kase.action}.`,
          `EVIDENCE:\n${cited.map((e) => `${e.id}. ${e.label}: ${e.value}`).join('\n')}`,
          feedback ? `A previous draft failed verification for: ${feedback}. Fix that.` : '',
        ].filter(Boolean).join('\n'),
        temperature: 0.2,
        maxTokens: 2200,
      });
      const letter = out.parsed && out.parsed.letter;
      if (!letter || String(letter).trim().length < 120) throw new Error('model returned an unusable letter');
      body = String(letter).trim();
      model = out.model;
    } catch (err) {
      llmError = err.code === 'NO_PROVIDER' ? null : err.message;
    }
    if (!body) body = templateLetter(kase, cited);
  } else if (kase.action === 'corrected_claim') {
    body = correctedClaimSheet(kase, cited);
    model = 'rules-only';
  } else {
    body = dispositionNote(kase, cited);
    model = 'rules-only';
  }

  const version = Number(kase.draft_version || 0) + 1;
  await store.setCase(orgId, caseId, { draft_body: body, draft_version: version, status: 'drafted' });
  await audit.append({
    orgId, actor: 'draft-agent', action: 'case.drafted', entity: 'case', entityId: caseId,
    payload: { version, model, chars: body.length, action: kase.action },
  });
  await record({
    orgId, caseId, stage: 'draft', agent: 'draft-agent', model, status: llmError ? 'degraded' : 'ok',
    latencyMs: Date.now() - started,
    input: { action: kase.action, evidence: cited.map((e) => e.id) },
    output: { version, chars: body.length, preview: body.slice(0, 400) },
    error: llmError,
  });
  await queue.enqueue(orgId, caseId, 'verify');
  return { version, model, chars: body.length };
}

function usd(cents) { return `$${(Number(cents || 0) / 100).toFixed(2)}`; }

function templateLetter(kase, evidence) {
  const find = (label) => evidence.find((e) => e.label.toLowerCase().includes(label.toLowerCase()));
  const cite = (label) => {
    const hit = find(label);
    return hit ? ` [${hit.id}]` : '';
  };
  const auth = find('authorization');
  const clinical = find('clinical documentation');
  const contract = find('contracted rate');
  const deadline = find('deadline');
  const basis = [];

  if (kase.action === 'underpayment' && contract) {
    basis.push(`The service was paid below the contracted rate for CPT ${kase.cpt}. The agreement rate is ${contract.value}${cite('Contracted rate')}, and the remittance shows ${usd(kase.paid_cents)} paid${cite('Paid amount')}.`);
  } else if (auth) {
    basis.push(`Authorization was in place before the service. Our records hold authorization ${auth.value}${cite('Authorization')}, issued for the date of service on this claim.`);
  } else if (clinical) {
    basis.push(`The clinical documentation supporting medical necessity is on file under reference ${clinical.value}${cite('Clinical documentation')}, and it is attached to this appeal.`);
  } else {
    basis.push('[MISSING: clinical documentation or authorization supporting this service]');
  }
  basis.push(`The remittance applies adjustment ${kase.carc_group || ''}-${kase.carc || ''} to a service that was rendered and documented${cite('Denial reason')}.`);

  return [
    `${kase.payer_name} - Appeals Department`,
    `Re: claim ${kase.claim_number}, CPT ${kase.cpt}, date of service ${kase.dos}`,
    `Provider NPI ${kase.provider_npi || '[MISSING: provider NPI]'}`,
    '',
    'To the appeals reviewer,',
    '',
    `We are requesting review of claim ${kase.claim_number}, which was billed at ${usd(kase.line_billed_cents)}${cite('Billed amount')} and paid at ${usd(kase.paid_cents)}${cite('Paid amount')}.`,
    '',
    'Basis for the appeal',
    ...basis.map((b, i) => `${i + 1}. ${b}`),
    '',
    `Requested action: reprocess the claim and pay ${usd(kase.at_risk_cents)}.`,
    '',
    `This appeal is filed within the ${kase.appeal_window_days}-day appeal window for this payer; the filing deadline is ${kase.deadline || '[MISSING: deadline]'}${deadline ? ` [${deadline.id}]` : ''}.`,
    '',
    'The claim copy, the remittance advice and the supporting documentation are attached.',
    '',
    'Regards,',
    'Revenue Cycle - Appeals',
  ].join('\n');
}

function correctedClaimSheet(kase, evidence) {
  const ref = (label) => {
    const hit = evidence.find((e) => e.label.toLowerCase().includes(label.toLowerCase()));
    return hit ? ` [${hit.id}]` : '';
  };
  const steps = CORRECTIONS[kase.carc] || ['Correct the defect named on the remittance advice', 'Resubmit the corrected claim'];
  return [
    `CORRECTED CLAIM WORKSHEET - claim ${kase.claim_number}`,
    `Payer: ${kase.payer_name}   CPT ${kase.cpt}   DOS ${kase.dos}   Billed ${usd(kase.line_billed_cents)}${ref('Billed amount')}`,
    `Denial applied: ${kase.carc_group || ''}-${kase.carc || ''}${ref('Denial reason')}`,
    '',
    'Work to do before resubmission',
    ...steps.map((s, i) => `${i + 1}. ${s}`),
    '',
    `Resubmission deadline: ${kase.deadline || 'not on file'}${ref('deadline')}`,
    '',
    'Nothing is filed with the payer until a biller has made these corrections and attached the corrected claim form.',
  ].join('\n');
}

function dispositionNote(kase, evidence) {
  const ref = (label) => {
    const hit = evidence.find((e) => e.label.toLowerCase().includes(label.toLowerCase()));
    return hit ? ` [${hit.id}]` : '';
  };
  const why = kase.action === 'write_off'
    ? 'Nothing is recoverable from the payer on this line, so it is written off as a contractual adjustment.'
    : 'This balance belongs to the patient, so it moves to patient responsibility rather than to an appeal.';
  return [
    `DISPOSITION NOTE - claim ${kase.claim_number}`,
    `Payer: ${kase.payer_name}   CPT ${kase.cpt}   DOS ${kase.dos}`,
    `Billed ${usd(kase.line_billed_cents)}${ref('Billed amount')}   Paid ${usd(kase.paid_cents)}${ref('Paid amount')}   Denial ${kase.carc_group || ''}-${kase.carc || ''}${ref('Denial reason')}`,
    '',
    why,
    '',
    `Recorded action: ${kase.action}. Dollars the desk expects to recover: ${usd(kase.expected_recovery_cents)}.`,
  ].join('\n');
}

module.exports = { run, templateLetter, correctedClaimSheet, dispositionNote };
