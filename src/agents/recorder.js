const { query } = require('../db');

async function record({ orgId, caseId, stage, agent, model, status, latencyMs, input, output, error }) {
  const { rows } = await query(
    `insert into agent_runs (org_id, case_id, stage, agent, model, status, latency_ms, input, output, error)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id, created_at`,
    [orgId, caseId || null, stage, agent, model || null, status, latencyMs || null,
     input ? JSON.stringify(input) : null, output ? JSON.stringify(output) : null, error || null],
  );
  return { id: Number(rows[0].id), created_at: rows[0].created_at };
}

module.exports = { record };
