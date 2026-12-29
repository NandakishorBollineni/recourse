const { createHmac, createHash } = require('node:crypto');

const SECRET = process.env.SESSION_SECRET || 'recourse-demo-session-secret';

function sign(orgId) {
  return createHmac('sha256', SECRET).update(orgId).digest('base64url');
}

function issue(orgId) {
  return `${Buffer.from(orgId).toString('base64url')}.${sign(orgId)}`;
}

function verify(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [enc, sig] = token.split('.');
  let orgId;
  try {
    orgId = Buffer.from(enc, 'base64url').toString('utf8');
  } catch (_) {
    return null;
  }
  if (!orgId) return null;
  const expected = sign(orgId);
  if (sig.length !== expected.length) return null;
  let diff = 0;
  for (let i = 0; i < sig.length; i++) diff |= sig.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0 ? orgId : null;
}

function hashKey(key) {
  return createHash('sha256').update(String(key)).digest('hex');
}

module.exports = { issue, verify, hashKey };
