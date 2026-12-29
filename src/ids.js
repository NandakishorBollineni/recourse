const { randomBytes } = require('node:crypto');

const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';

function ulid() {
  let ts = Date.now();
  let out = '';
  for (let i = 0; i < 10; i++) {
    out = ALPHABET[ts % 32] + out;
    ts = Math.floor(ts / 32);
  }
  const buf = randomBytes(16);
  for (let i = 0; i < 16; i++) out += ALPHABET[buf[i] % 32];
  return out;
}

const prefixed = (p) => `${p}_${ulid()}`;

module.exports = { ulid, prefixed };
