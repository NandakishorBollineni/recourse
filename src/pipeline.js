const queue = require('./queue');
const triage = require('./agents/triage');
const policy = require('./agents/policy');
const draft = require('./agents/draft');
const verify = require('./agents/verify');
const { record } = require('./agents/recorder');
const audit = require('./audit');

const STAGE_AGENT = {
  triage: { fn: triage.run, agent: 'triage-agent' },
  policy: { fn: policy.run, agent: 'policy-agent' },
  draft: { fn: draft.run, agent: 'draft-agent' },
  verify: { fn: verify.run, agent: 'verify-agent' },
};

// One pass of the worker: claim up to `max` jobs, run each stage, complete or
// fail with backoff. A stage that throws is recorded and retried; after
// max_attempts the job lands in the dead-letter list instead of looping.
async function drain(orgId, { max = 5 } = {}) {
  await queue.reapExpired(orgId);
  const jobs = await queue.claim(orgId, max);
  const results = [];
  for (const job of jobs) {
    const started = Date.now();
    const stage = STAGE_AGENT[job.stage];
    try {
      if (!stage) throw new Error(`unknown stage ${job.stage}`);
      const out = await stage.fn({ orgId, caseId: job.case_id });
      await queue.complete(job.id);
      results.push({ job: Number(job.id), case_id: job.case_id, stage: job.stage, ok: true, ms: Date.now() - started, out });
    } catch (err) {
      const res = await queue.fail(job.id, err.message, job.attempts, job.max_attempts);
      await record({
        orgId, caseId: job.case_id, stage: job.stage, agent: (stage && stage.agent) || job.stage,
        model: null, status: 'error', latencyMs: Date.now() - started, error: err.message,
      });
      await audit.append({
        orgId, actor: 'worker', action: 'job.failed', entity: 'job', entityId: String(job.id),
        payload: { stage: job.stage, error: String(err.message).slice(0, 400), dead: res.dead, attempts: job.attempts },
      });
      results.push({ job: Number(job.id), case_id: job.case_id, stage: job.stage, ok: false, error: err.message, dead: res.dead });
    }
  }
  return results;
}

module.exports = { drain, STAGE_AGENT };
