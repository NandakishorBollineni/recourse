const store = require('../store');
const audit = require('../audit');
const queue = require('../queue');
const policyRules = require('../rules/policy');
const { record } = require('./recorder');

// Policy agent: turns the chosen action into a deadline, an appeal level and a
// required-attachment list, using the payer's own window and this desk's
// packet rules. No model: deadlines are arithmetic and must not drift.
async function run({ orgId, caseId, today = new Date().toISOString().slice(0, 10) }) {
  const started = Date.now();
  const kase = await store.getCase(orgId, caseId);
  if (!kase) throw new Error(`case ${caseId} not found`);

  const payer = {
    appeal_window_days: kase.appeal_window_days,
    timely_filing_days: kase.timely_filing_days,
    appeal_address: kase.appeal_address,
  };
  const resolved = policyRules.resolve({
    payer,
    line: { dos: kase.dos },
    action: kase.action || 'review',
    today,
  });
  const prio = policyRules.priority({ daysLeft: resolved.days_left ?? null, atRiskCents: kase.at_risk_cents });

  const status = resolved.expired ? 'needs_review' : 'priced';
  await store.setCase(orgId, caseId, { deadline: resolved.deadline || null, priority: prio, status });

  if (resolved.deadline) {
    await store.addEvidence(orgId, caseId, [
      { kind: 'policy', ref: `payer/${kase.payer_id}/window`, label: `Appeal window (${kase.payer_name})`, value: `${resolved.window_days} days from date of service`, source_table: 'payers', source_id: kase.payer_id },
      { kind: 'policy', ref: 'deadline', label: 'Filing deadline', value: resolved.deadline, source_table: 'cases', source_id: caseId },
      { kind: 'policy', ref: 'level', label: 'Appeal level', value: resolved.level, source_table: 'cases', source_id: caseId },
      { kind: 'policy', ref: 'packet', label: 'Required attachments', value: resolved.attachments.join(', '), source_table: 'cases', source_id: caseId },
    ]);
  }

  await audit.append({
    orgId, actor: 'policy-agent', action: 'case.priced', entity: 'case', entityId: caseId,
    payload: { deadline: resolved.deadline, days_left: resolved.days_left, level: resolved.level, priority: prio, expired: resolved.expired },
  });
  await record({
    orgId, caseId, stage: 'policy', agent: 'policy-agent', model: 'rules-only', status: resolved.ok ? 'ok' : 'blocked',
    latencyMs: Date.now() - started,
    input: { action: kase.action, dos: kase.dos, payer: kase.payer_name },
    output: resolved,
    error: resolved.ok ? null : resolved.reason || 'appeal window closed',
  });

  if (resolved.expired) {
    await audit.append({
      orgId, actor: 'policy-agent', action: 'case.window_expired', entity: 'case', entityId: caseId,
      payload: { deadline: resolved.deadline, days_left: resolved.days_left },
    });
    return { status, resolved };
  }

  await queue.enqueue(orgId, caseId, 'draft');
  return { status, resolved };
}

module.exports = { run };
