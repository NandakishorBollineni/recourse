const { tx, query } = require('./db');
const { ORG, PAYERS, CONTRACTS, CLAIMS, PACKETS, build835 } = require('./seed-data');
const { ingest } = require('./agents/intake');
const { prefixed } = require('./ids');
const auth = require('./auth');
const audit = require('./audit');

const TABLES = ['appeals', 'approvals', 'security_events', 'agent_runs', 'case_evidence', 'jobs', 'cases', 'remittance_lines', 'remittances', 'claims', 'contracts', 'payers', 'audit_log'];

// Idempotent demo workspace: org, payer policies, contracted rates, the claim
// master, then three 835 files pushed through the real intake agent.
async function seed({ reset = false, apiKey } = {}) {
  if (reset) {
    await tx(async (c) => {
      for (const t of TABLES) await c.query(`delete from ${t} where org_id = $1`, [ORG.id]);
    });
  }

  const key = apiKey || process.env.DEMO_API_KEY || 'demo_northgate_2026';
  await query(
    `insert into orgs (id, name, api_key_hash) values ($1,$2,$3)
     on conflict (id) do update set name = excluded.name, api_key_hash = excluded.api_key_hash`,
    [ORG.id, ORG.name, auth.hashKey(key)],
  );

  for (const p of PAYERS) {
    await query(
      `insert into payers (id, org_id, name, payer_code, appeal_window_days, timely_filing_days, appeal_address, notes)
       values ($1,$2,$3,$4,$5,$6,$7,$8)
       on conflict (id) do update set name=excluded.name, appeal_window_days=excluded.appeal_window_days,
         timely_filing_days=excluded.timely_filing_days, appeal_address=excluded.appeal_address, notes=excluded.notes`,
      [p.id, ORG.id, p.name, p.payer_code, p.appeal_window_days, p.timely_filing_days, p.appeal_address, p.notes],
    );
  }

  for (const c of CONTRACTS) {
    await query(
      `insert into contracts (org_id, payer_id, cpt, contracted_rate_cents, effective_from)
       values ($1,$2,$3,$4,$5) on conflict (org_id, payer_id, cpt, effective_from) do update set contracted_rate_cents=excluded.contracted_rate_cents`,
      [ORG.id, c.payer_id, c.cpt, c.rate, c.from],
    );
  }

  // Claim master: the facts the desk relies on that never appear on an 835.
  for (const c of CLAIMS) {
    await query(
      `insert into claims (id, org_id, claim_number, payer_id, patient_ref, dos, cpt, units, billed_cents, provider_npi, auth_number, note_ref)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       on conflict (org_id, claim_number, cpt) do update set auth_number = excluded.auth_number,
         provider_npi = excluded.provider_npi, note_ref = excluded.note_ref`,
      [prefixed('clm'), ORG.id, c.claim_number, c.payer_id, c.patient_ref, c.dos, c.cpt, c.units, c.billed, '1234567893', c.auth, c.note_ref || null],
    );
  }

  const ingested = [];
  // The last fixture is left un-ingested so the console has a real file to
  // ingest on camera; the seed only pushes the first three.
  for (const packet of PACKETS.filter((p) => !p.fresh)) {
    const raw = build835(packet);
    const result = await ingest({ orgId: ORG.id, filename: packet.filename, raw, actor: 'seed' });
    ingested.push({ filename: packet.filename, duplicate: result.duplicate, cases: result.cases.length, security: result.security.length });
  }

  await audit.append({
    orgId: ORG.id, actor: 'seed', action: 'workspace.seeded', entity: 'org', entityId: ORG.id,
    payload: { packets: ingested.length, claims: CLAIMS.length, payers: PAYERS.length, reset },
  });

  return { org: ORG.id, api_key_hint: `${key.slice(0, 4)}...`, packets: ingested };
}

module.exports = { seed };
