const { tx, query } = require('./db');

const STAGES = ['triage', 'policy', 'draft', 'verify'];
const LEASE_SECONDS = 45;

// Postgres as the queue: claim with FOR UPDATE SKIP LOCKED so two workers never
// take the same job, and a lease so a crashed worker's job comes back.
async function enqueue(orgId, caseId, stage, { delaySeconds = 0, client } = {}) {
  const sql = `insert into jobs (org_id, case_id, stage, idempotency_key, run_after)
               values ($1,$2,$3,$4, now() + ($5 || ' seconds')::interval)
               on conflict (idempotency_key) do update
                 set status='queued', attempts=0, lease_until=null, last_error=null,
                     run_after = now() + ($5 || ' seconds')::interval, updated_at=now()
                 where jobs.status in ('done','dead')
               returning id`;
  const params = [orgId, caseId, stage, `${caseId}:${stage}`, String(delaySeconds)];
  const res = client ? await client.query(sql, params) : await query(sql, params);
  return res.rows.length ? Number(res.rows[0].id) : null;
}

async function reapExpired(orgId) {
  const res = await query(
    `update jobs set status='queued', lease_until=null, updated_at=now(),
            last_error=coalesce(last_error,'lease expired')
      where org_id=$1 and status='running' and lease_until < now()
      returning id`,
    [orgId],
  );
  return res.rowCount;
}

async function claim(orgId, limit = 1) {
  const { rows } = await tx(async (c) => {
    await c.query('select pg_advisory_xact_lock(hashtext($1))', [`queue:${orgId}`]);
    return c.query(
      `update jobs j set status='running',
              attempts = j.attempts + 1,
              lease_until = now() + ($3 || ' seconds')::interval,
              updated_at = now()
        where j.id in (
          select id from jobs
           where org_id=$1 and status='queued' and run_after <= now()
           order by run_after asc, id asc
           limit $2
           for update skip locked)
        returning j.id, j.case_id, j.stage, j.attempts, j.max_attempts`,
      [orgId, limit, String(LEASE_SECONDS)],
    );
  });
  return rows;
}

async function complete(id) {
  await query(`update jobs set status='done', lease_until=null, updated_at=now() where id=$1`, [id]);
}

async function fail(id, error, attempts, maxAttempts) {
  const dead = attempts >= maxAttempts;
  const backoff = Math.min(2 ** attempts * 5, 300);
  await query(
    `update jobs set status=$2, lease_until=null, updated_at=now(), last_error=$3,
            run_after = now() + ($4 || ' seconds')::interval
      where id=$1`,
    [id, dead ? 'dead' : 'queued', String(error || 'unknown error').slice(0, 900), String(backoff)],
  );
  return { dead, retryInSeconds: dead ? null : backoff };
}

async function stats(orgId) {
  const { rows } = await query(
    `select status, count(*)::int as n from jobs where org_id=$1 group by status`,
    [orgId],
  );
  return rows.reduce((acc, r) => ({ ...acc, [r.status]: r.n }), {});
}

module.exports = { STAGES, enqueue, claim, complete, fail, reapExpired, stats };
