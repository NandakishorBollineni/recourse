const { Pool, types } = require('pg');

// DATE columns stay YYYY-MM-DD strings: a date of service is a calendar day,
// not an instant, and turning it into a JS Date shifts it by the server's zone.
types.setTypeParser(1082, (v) => v);
const schema = require('./schema');

const connectionString = process.env.DATABASE_URL || process.env.POSTGRES_URL || '';
if (!connectionString) {
  // Fail loudly at first use rather than serving half-broken responses.
  console.error('[db] DATABASE_URL is not set');
}

const pool = new Pool({
  connectionString,
  ssl: /localhost|127\.0\.0\.1/.test(connectionString) ? undefined : { rejectUnauthorized: false },
  max: Number(process.env.PG_POOL_MAX || 4),
  idleTimeoutMillis: 10_000,
  connectionTimeoutMillis: 10_000,
});

let bootstrap = null;

async function ensureSchema() {
  if (!bootstrap) {
    bootstrap = pool.query(schema).catch((err) => {
      bootstrap = null;
      throw err;
    });
  }
  return bootstrap;
}

async function query(sql, params) {
  await ensureSchema();
  return pool.query(sql, params);
}

async function tx(fn) {
  await ensureSchema();
  const client = await pool.connect();
  try {
    await client.query('begin');
    const out = await fn(client);
    await client.query('commit');
    return out;
  } catch (err) {
    try { await client.query('rollback'); } catch (_) { /* connection already gone */ }
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { pool, query, tx, ensureSchema };
