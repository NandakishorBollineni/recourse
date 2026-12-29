// Claim Adjustment Reason Codes the desk knows, with the action each one
// supports. Codes outside this table fall back to their adjustment group, and
// anything ambiguous is routed to a human instead of being guessed at.
//
// Titles are the published X12 wording, shortened.

const CARC = {
  '4':   { title: 'Procedure code inconsistent with modifier', action: 'corrected_claim', category: 'coding' },
  '11':  { title: 'Diagnosis inconsistent with procedure', action: 'corrected_claim', category: 'coding' },
  '16':  { title: 'Claim lacks information or has submission/billing error', action: 'corrected_claim', category: 'data' },
  '18':  { title: 'Exact duplicate claim or service', action: 'write_off', category: 'duplicate' },
  '22':  { title: 'May be covered by another payer per coordination of benefits', action: 'review', category: 'cob' },
  '27':  { title: 'Expenses incurred after coverage terminated', action: 'patient_responsibility', category: 'eligibility' },
  '29':  { title: 'Time limit for filing has expired', action: 'appeal', category: 'timely_filing', proof: ['clearinghouse_acceptance', 'original_submission_date'] },
  '45':  { title: 'Charge exceeds fee schedule/maximum allowable', action: 'underpayment', category: 'contract' },
  '50':  { title: 'Not deemed a medical necessity by the payer', action: 'appeal', category: 'clinical', proof: ['clinical_note', 'lcd_policy'] },
  '96':  { title: 'Non-covered charge(s)', action: 'patient_responsibility', category: 'coverage' },
  '97':  { title: 'Benefit for this service is included in another service paid', action: 'review', category: 'bundling' },
  '109': { title: 'Claim/service not covered by this payer/contractor', action: 'review', category: 'coverage' },
  '151': { title: 'Payer deems information submitted does not match eligibility', action: 'corrected_claim', category: 'data' },
  '197': { title: 'Precertification/authorization/notification absent', action: 'appeal', category: 'auth', proof: ['auth_reference', 'clinical_note'] },
  '198': { title: 'Precertification exceeded', action: 'appeal', category: 'auth', proof: ['auth_reference', 'units_authorized'] },
  '204': { title: 'Service not covered under the plan', action: 'patient_responsibility', category: 'coverage' },
  '234': { title: 'Not covered under the patient plan on the date of service', action: 'patient_responsibility', category: 'eligibility' },
  'B7':  { title: 'Provider not certified/eligible to be paid for this procedure', action: 'review', category: 'credentialing' },
};

const GROUP_DEFAULT = {
  PR: { action: 'patient_responsibility', title: 'Patient responsibility adjustment', category: 'patient' },
  CO: { action: 'review', title: 'Contractual adjustment, reason not in the desk table', category: 'unknown' },
  OA: { action: 'review', title: 'Other adjustment, reason not in the desk table', category: 'unknown' },
  PI: { action: 'review', title: 'Payer-initiated adjustment, reason not in the desk table', category: 'unknown' },
};

const RARC = {
  N30: 'Patient ineligible for this service',
  MA130: 'Claim contains incomplete or invalid information',
  M127: 'Missing patient medical record for this service',
  N286: 'Missing/incomplete/invalid referring provider primary identifier',
  N522: 'Duplicate of a claim processed or in process',
};

function lookup(carc, group) {
  if (carc && CARC[carc]) return { code: carc, ...CARC[carc], known: true };
  if (group && GROUP_DEFAULT[group]) return { code: carc || null, ...GROUP_DEFAULT[group], known: false };
  return { code: carc || null, action: 'review', title: 'Unrecognised adjustment', category: 'unknown', known: false };
}

module.exports = { CARC, RARC, GROUP_DEFAULT, lookup };
