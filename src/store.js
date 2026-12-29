const { query } = require('./db');

async function getCase(orgId, caseId) {
  const { rows } = await query(
    `select c.*, cl.claim_number, cl.patient_ref, cl.dos, cl.cpt, cl.units, cl.billed_cents as claim_billed_cents,
            cl.provider_npi, cl.auth_number, cl.note_ref, cl.payer_id,
            rl.carc, rl.carc_group, rl.paid_cents, rl.billed_cents as line_billed_cents,
            rl.patient_resp_cents, rl.adjustments, rl.claim_status, rl.remittance_id,
            r.filename, r.eft_trace, r.received_at, r.content_hash,
            p.name as payer_name, p.payer_code, p.appeal_window_days, p.timely_filing_days,
            p.appeal_address, p.notes as payer_notes
       from cases c
       join claims cl on cl.id = c.claim_id
       join remittance_lines rl on rl.id = c.remittance_line_id
       join remittances r on r.id = rl.remittance_id
       join payers p on p.id = cl.payer_id
      where c.org_id = $1 and c.id = $2`,
    [orgId, caseId],
  );
  return rows[0] || null;
}

async function contractRate(orgId, payerId, cpt) {
  const { rows } = await query(
    `select contracted_rate_cents, effective_from from contracts
      where org_id=$1 and payer_id=$2 and cpt=$3 order by effective_from desc limit 1`,
    [orgId, payerId, cpt],
  );
  return rows[0] || null;
}

async function evidenceFor(orgId, caseId) {
  const { rows } = await query(
    'select kind, ref, label, value, source_table, source_id from case_evidence where org_id=$1 and case_id=$2 order by id',
    [orgId, caseId],
  );
  return rows;
}

async function addEvidence(orgId, caseId, items, client) {
  const run = async (c) => { for (const e of items) await c.query(
    `insert into case_evidence (org_id, case_id, kind, ref, label, value, source_table, source_id)
     values ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [orgId, caseId, e.kind, e.ref, e.label, String(e.value), e.source_table, e.source_id]); };
  if (client) return run(client);
  const { tx } = require('./db');
  return tx(run);
}

async function setCase(orgId, caseId, patch) {
  const keys = Object.keys(patch);
  if (!keys.length) return;
  const sets = keys.map((k, i) => `${k} = $${i + 3}`).join(', ');
  await query(
    `update cases set ${sets}, updated_at = now() where org_id=$1 and id=$2`,
    [orgId, caseId, ...keys.map((k) => patch[k])],
  );
}

module.exports = { getCase, contractRate, evidenceFor, addEvidence, setCase };
