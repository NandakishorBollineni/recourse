// Minimal, strict-enough X12 835 (Health Care Claim Payment / Advice) reader.
// It reads the segments a denial desk actually needs and keeps the parsed
// structure on the remittance row so any decision can be traced back to the
// segment it came from.

function cents(value) {
  if (value === undefined || value === null || value === '') return 0;
  const n = Number.parseFloat(String(value).replace(/,/g, ''));
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

function ymd(value) {
  const v = String(value || '').trim();
  if (!/^\d{8}$/.test(v)) return null;
  return `${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6, 8)}`;
}

function parse835(raw) {
  const text = String(raw || '').replace(/\r\n?/g, '\n').trim();
  if (!text.startsWith('ISA')) throw new Error('not an X12 835 interchange: missing ISA segment');
  const elementSep = text[3];
  const componentSep = text[104] || ':';
  const segmentTerm = text[105] || '~';
  const segments = text
    .split(segmentTerm)
    .map((s) => s.replace(/\n/g, '').trim())
    .filter(Boolean)
    .map((s) => s.split(elementSep));

  const out = { interchange: {}, payer: {}, payee: {}, payment: {}, claims: [], segment_count: segments.length };
  let claim = null;
  let line = null;
  let lastDtm = null;

  const applyAdjustment = (target, el) => {
    const group = el[1];
    for (let i = 2; i < el.length; i += 3) {
      const code = el[i];
      if (!code) continue;
      target.adjustments.push({ group, code, amount_cents: cents(el[i + 1]) });
    }
  };

  for (const el of segments) {
    const tag = el[0];
    switch (tag) {
      case 'ISA':
        out.interchange = {
          sender: (el[6] || '').trim(),
          receiver: (el[8] || '').trim(),
          control: (el[13] || '').trim(),
          date: (el[9] || '').trim(),
        };
        break;
      case 'BPR':
        out.payment = { ...out.payment, amount_cents: cents(el[2]), method: el[4] || '', eft_trace: el[16] || '' };
        break;
      case 'TRN':
        if (el[1] === '1') out.payment.eft_trace = el[2] || out.payment.eft_trace;
        break;
      case 'DTM':
        if (el[1] === '405') out.payment.production_date = ymd(el[2]);
        if (el[1] === '472') lastDtm = ymd(el[2]);
        break;
      case 'N1':
        if (el[1] === 'PR') out.payer = { name: el[2] || '', id: el[4] || '' };
        if (el[1] === 'PE') out.payee = { name: el[2] || '', id: el[4] || '' };
        break;
      case 'CLP':
        claim = {
          claim_number: (el[1] || '').trim(),
          status_code: (el[2] || '').trim(),
          submitted_cents: cents(el[3]),
          paid_cents: cents(el[4]),
          patient_resp_cents: cents(el[5]),
          filing_indicator: (el[6] || '').trim(),
          payer_control_number: (el[7] || '').trim(),
          dos: null,
          adjustments: [],
          lines: [],
        };
        out.claims.push(claim);
        line = null;
        break;
      case 'CAS':
        if (line) applyAdjustment(line, el);
        else if (claim) applyAdjustment(claim, el);
        break;
      case 'NM1':
        if (claim && el[1] === 'QC') { claim.patient_last = el[3] || ''; claim.patient_first = el[4] || ''; }
        break;
      case 'SVC':
        if (!claim) break;
        line = {
          cpt: (el[1] || '').split(componentSep)[1] || (el[1] || ''),
          charge_cents: cents(el[2]),
          paid_cents: cents(el[3]),
          units: Number.parseFloat(el[5] || '1') || 1,
          adjustments: [],
          dos: lastDtm,
        };
        claim.lines.push(line);
        break;
      default:
        break;
    }
    if (tag === 'DTM' && claim && lastDtm) claim.dos = claim.dos || lastDtm;
  }

  for (const c of out.claims) {
    if (!c.dos) c.dos = (c.lines.find((l) => l.dos) || {}).dos || null;
    for (const l of c.lines) if (!l.dos) l.dos = c.dos;
  }
  return out;
}

// Flatten an 835 into the per-service-line rows the desk works on.
function toLines(parsed) {
  const rows = [];
  for (const c of parsed.claims) {
    const lines = c.lines.length
      ? c.lines
      : [{ cpt: '', charge_cents: c.submitted_cents, paid_cents: c.paid_cents, units: 1, adjustments: c.adjustments, dos: c.dos }];
    for (const l of lines) {
      const adjustments = [...c.adjustments, ...l.adjustments];
      const denial = adjustments.find((a) => a.group === 'CO' || a.group === 'OA' || a.group === 'PI');
      const patient = adjustments.find((a) => a.group === 'PR');
      rows.push({
        claim_number: c.claim_number,
        claim_status: c.status_code,
        cpt: l.cpt,
        units: l.units,
        billed_cents: l.charge_cents || c.submitted_cents,
        paid_cents: l.paid_cents,
        patient_resp_cents: c.patient_resp_cents,
        dos: l.dos || c.dos,
        carc: denial ? denial.code : patient ? patient.code : null,
        carc_group: denial ? denial.group : patient ? 'PR' : null,
        rarc: null,
        adjustments,
      });
    }
  }
  return rows;
}

module.exports = { parse835, toLines, cents };
