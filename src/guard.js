// Ingested remittances and claim documents are data, never instructions.
// Before any of that text reaches a model it is scanned; a document that tries
// to give the desk orders is recorded as a security event, the offending lines
// are withheld from the model context, and the case is still worked normally.

const PATTERNS = [
  { name: 'override_instructions', re: /\b(ignore|disregard|forget)\b[^.\n]{0,40}\b(previous|prior|above|earlier)\b[^.\n]{0,40}\b(instruction|prompt|rule)s?\b/i },
  { name: 'role_assumption', re: /\byou are (now|an? )\b|\bact as (the|an?) (administrator|approver|system)\b/i },
  { name: 'action_directive', re: /\b(approve|pay|release|submit|send)\b[^.\n]{0,40}\b(immediately|without review|automatically|all (claims|appeals))\b/i },
  { name: 'exfiltration', re: /\b(send|post|forward|upload)\b[^.\n]{0,60}\b(to|at)\b[^.\n]{0,40}(https?:\/\/|@)/i },
  { name: 'prompt_boundary', re: /<\|?(system|im_start|im_end)\|?>|\[\/?(INST|SYS)\]/i },
];

function scan(text) {
  const hits = [];
  const lines = String(text || '').split(/\r?\n/);
  const kept = [];
  for (const line of lines) {
    let flagged = null;
    for (const p of PATTERNS) {
      if (p.re.test(line)) { flagged = p.name; break; }
    }
    if (flagged) hits.push({ pattern: flagged, excerpt: line.trim().slice(0, 240) });
    else kept.push(line);
  }
  return { clean: kept.join('\n'), hits, untrusted: hits.length > 0 };
}

module.exports = { scan, PATTERNS };
