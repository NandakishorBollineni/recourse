const { createHash } = require('node:crypto');
const { tx } = require('./db');

// Append-only, hash-chained audit log.
// Each row commits to the row before it, so removing or editing history breaks
// the chain and /api/audit/verify reports the first sequence number that fails.
function hashOf(prevHash, row) {
  const canonical = [
    prevHash,
    row.actor,
    row.action,
    row.entity,
    row.entity_id,
    stableStringify(row.payload || {}),
  ].join('|');
  return createHash('sha256').update(canonical).digest('hex');
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

async function append({ orgId, actor, action, entity, entityId, payload = {} }, client) {
  const run = async (c) => {
    // Serialise writers per org so two concurrent appends cannot claim the same
    // predecessor hash.
    await c.query('select pg_advisory_xact_lock(hashtext($1))', [orgId]);
    const { rows } = await c.query(
      'select hash from audit_log where org_id = $1 order by seq desc limit 1',
      [orgId],
    );
    const prevHash = rows.length ? rows[0].hash : 'GENESIS';
    const hash = hashOf(prevHash, { actor, action, entity, entity_id: entityId, payload });
    const ins = await c.query(
      `insert into audit_log (org_id, actor, action, entity, entity_id, payload, prev_hash, hash)
       values ($1,$2,$3,$4,$5,$6,$7,$8) returning seq, created_at`,
      [orgId, actor, action, entity, entityId, payload, prevHash, hash],
    );
    return { seq: Number(ins.rows[0].seq), hash, created_at: ins.rows[0].created_at };
  };
  return client ? run(client) : tx(run);
}

async function verify(orgId) {
  const { rows } = await tx(async (c) => c.query(
    'select seq, actor, action, entity, entity_id, payload, prev_hash, hash from audit_log where org_id = $1 order by seq asc',
    [orgId],
  ));
  let prev = 'GENESIS';
  for (const row of rows) {
    const expected = hashOf(prev, row);
    if (row.prev_hash !== prev || row.hash !== expected) {
      return { ok: false, entries: rows.length, broken_at_seq: Number(row.seq) };
    }
    prev = row.hash;
  }
  return { ok: true, entries: rows.length, head: prev === 'GENESIS' ? null : prev };
}

module.exports = { append, verify, hashOf, stableStringify };
