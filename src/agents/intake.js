const { createHash } = require('node:crypto');
const { tx } = require('../db');
const { parse835, toLines } = require('../x12');
const { prefixed } = require('../ids');
const audit = require('../audit');
const guard = require('../guard');
const queue = require('../queue');

// Intake agent: turns an 835 file into remittance lines, matches each line to
// the claim master, opens one case per unmatched-dollar line, and records where
// every number came from. Re-ingesting the same bytes is a no-op.
async function ingest({ orgId, filename, raw, actor = 'intake-agent' }) {
  const parsed = parse835(raw);
  const contentHash = createHash('sha256').update(raw).digest('hex');
  const guarded = guard.scan(raw);

  return tx(async (client) => {
    const existing = await client.query(
      'select id from remittances where org_id=$1 and content_hash=$2',
      [orgId, contentHash],
    );
    if (existing.rows.length) {
      return { duplicate: true, remittance_id: existing.rows[0].id, cases: [], security: guarded.hits };
    }

    const payer = await resolvePayer(client, orgId, parsed.payer);
    const remittanceId = prefixed('rem');
    await client.query(
      `insert into remittances (id, org_id, filename, payer_id, eft_trace, paid_cents, raw, content_hash)
       values ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [remittanceId, orgId, filename || 'era-835.txt', payer.id,
       parsed.payment.eft_trace || null, parsed.payment.amount_cents || 0, raw, contentHash],
    );

    for (const hit of guarded.hits) {
      await client.query(
        `insert into security_events (org_id, source, pattern, excerpt, action)
         values ($1,$2,$3,$4,$5)`,
        [orgId, filename || 'era-835.txt', hit.pattern, hit.excerpt, 'withheld_from_model_context'],
      );
    }

    await audit.append({
      orgId, actor, action: 'remittance.received', entity: 'remittance', entityId: remittanceId,
      payload: {
        filename, payer: payer.name, eft_trace: parsed.payment.eft_trace || null,
        lines: toLines(parsed).length, segments: parsed.segment_count,
        injection_attempts: guarded.hits.length,
      },
    }, client);

    const lines = toLines(parsed);
    const opened = [];
    for (const line of lines) {
      const claimId = await upsertClaim(client, orgId, payer.id, line);
      const lineId = prefixed('rln');
      await client.query(
        `insert into remittance_lines (id, org_id, remittance_id, claim_number, cpt, billed_cents, paid_cents,
                patient_resp_cents, carc, carc_group, rarc, adjustments, claim_status)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [lineId, orgId, remittanceId, line.claim_number, line.cpt, line.billed_cents, line.paid_cents,
         line.patient_resp_cents, line.carc, line.carc_group, line.rarc, JSON.stringify(line.adjustments), line.claim_status],
      );

      const caseId = prefixed('case');
      const inserted = await client.query(
        `insert into cases (id, org_id, claim_id, remittance_line_id, status)
         values ($1,$2,$3,$4,'new')
         on conflict (org_id, remittance_line_id) do nothing
         returning id`,
        [caseId, orgId, claimId, lineId],
      );
      if (!inserted.rows.length) continue;
      const id = inserted.rows[0].id;

      await client.query(
        `insert into case_evidence (org_id, case_id, kind, ref, label, value, source_table, source_id)
         values
          ($1,$2,'remittance','835/CLP','Claim number', $3,'remittance_lines',$4),
          ($1,$2,'remittance','835/CLP','Billed amount', $5,'remittance_lines',$4),
          ($1,$2,'remittance','835/CLP','Paid amount', $6,'remittance_lines',$4),
          ($1,$2,'remittance','835/CAS','Adjustment group and reason', $7,'remittance_lines',$4),
          ($1,$2,'claim','claim_master','Date of service', $8,'claims',$9)`,
        [orgId, id, line.claim_number, lineId, (line.billed_cents / 100).toFixed(2),
         (line.paid_cents / 100).toFixed(2),
         line.carc ? `${line.carc_group}-${line.carc}` : 'none', line.dos || '', claimId],
      );

      await audit.append({
        orgId, actor, action: 'case.opened', entity: 'case', entityId: id,
        payload: { claim_number: line.claim_number, cpt: line.cpt, carc: line.carc, billed_cents: line.billed_cents },
      }, client);
      await queue.enqueue(orgId, id, 'triage', { client });
      opened.push(id);
    }

    return { duplicate: false, remittance_id: remittanceId, payer: payer.name, cases: opened, security: guarded.hits };
  });
}

async function resolvePayer(client, orgId, payerInfo) {
  const code = (payerInfo.id || '').trim();
  const name = (payerInfo.name || '').trim();
  if (code) {
    const byCode = await client.query('select * from payers where org_id=$1 and payer_code=$2', [orgId, code]);
    if (byCode.rows.length) return byCode.rows[0];
  }
  if (name) {
    const byName = await client.query('select * from payers where org_id=$1 and lower(name)=lower($2)', [orgId, name]);
    if (byName.rows.length) return byName.rows[0];
  }
  const id = prefixed('payer');
  const { rows } = await client.query(
    `insert into payers (id, org_id, name, payer_code, appeal_window_days, timely_filing_days, notes)
     values ($1,$2,$3,$4,120,90,'auto-created from an 835 with no payer record on file')
     returning *`,
    [id, orgId, name || 'Unidentified payer', code || id],
  );
  return rows[0];
}

async function upsertClaim(client, orgId, payerId, line) {
  const found = await client.query(
    'select id from claims where org_id=$1 and claim_number=$2 and cpt=$3',
    [orgId, line.claim_number, line.cpt],
  );
  if (found.rows.length) return found.rows[0].id;
  const id = prefixed('clm');
  await client.query(
    `insert into claims (id, org_id, claim_number, payer_id, patient_ref, dos, cpt, units, billed_cents)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [id, orgId, line.claim_number, payerId, 'unmatched', line.dos || new Date().toISOString().slice(0, 10),
     line.cpt || 'unknown', line.units || 1, line.billed_cents],
  );
  return id;
}

module.exports = { ingest };
