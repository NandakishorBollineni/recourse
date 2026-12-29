// Payer policy layer: how long the desk has, which appeal level it is on, what
// the packet must contain. Windows and packet rules are per payer row, so a
// policy change is data, not a code change.

const ACTION_PACKET = {
  appeal: ['appeal_letter', 'claim_copy', 'remittance_copy', 'clinical_documentation'],
  underpayment: ['appeal_letter', 'claim_copy', 'remittance_copy', 'contract_rate_schedule'],
  corrected_claim: ['corrected_claim_form', 'claim_copy', 'remittance_copy'],
  patient_responsibility: ['patient_statement'],
  write_off: ['adjustment_note'],
  review: ['remittance_copy'],
};

function toIso(value) {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value || '').slice(0, 10);
}

function addDays(isoDate, days) {
  const d = new Date(`${toIso(isoDate)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function daysBetween(fromIso, toDate) {
  const a = new Date(`${toIso(fromIso)}T00:00:00Z`).getTime();
  const b = new Date(`${toIso(toDate)}T00:00:00Z`).getTime();
  return Math.round((b - a) / 86_400_000);
}

// today is injected so tests and demos are deterministic.
function resolve({ payer, line, action, today }) {
  const dos = line.dos;
  if (!dos) {
    return { ok: false, reason: 'date of service missing from the remittance', deadline: null, level: null, attachments: [] };
  }
  const windowDays = action === 'corrected_claim' ? payer.timely_filing_days : payer.appeal_window_days;
  const deadline = addDays(dos, windowDays);
  const daysLeft = daysBetween(today, deadline);
  const level = action === 'corrected_claim' ? 'corrected_claim' : 'first_level_appeal';
  return {
    ok: daysLeft >= 0,
    deadline,
    days_left: daysLeft,
    level,
    window_days: windowDays,
    attachments: ACTION_PACKET[action] || ACTION_PACKET.review,
    channel: payer.appeal_address ? 'payer_portal_or_mail' : 'payer_portal',
    appeal_address: payer.appeal_address || null,
    expired: daysLeft < 0,
  };
}

function priority({ daysLeft, atRiskCents }) {
  if (daysLeft !== null && daysLeft < 0) return 1;
  if (daysLeft !== null && daysLeft <= 14) return 1;
  if (atRiskCents >= 100_000) return 1;
  if (daysLeft !== null && daysLeft <= 45) return 2;
  if (atRiskCents >= 25_000) return 2;
  return 3;
}

module.exports = { resolve, priority, addDays, daysBetween, toIso, ACTION_PACKET };
