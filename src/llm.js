// One narrow door to a model. Providers are interchangeable; every call is
// bounded by a timeout, every reply is parsed as JSON before use, and the
// free-tier limits of the demo provider are respected rather than discovered
// in production. If no key is configured the desk runs rules-only and says so
// in agent_runs.model - it never pretends a model was involved.

const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_MODEL = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.0-flash';
const TIMEOUT_MS = Number(process.env.LLM_TIMEOUT_MS || 25_000);
// Free tiers meter requests per minute. Requests are spaced instead of being
// fired in a burst and then retried: predictable latency beats a retry storm.
const MIN_INTERVAL_MS = Number(process.env.LLM_MIN_INTERVAL_MS || 6500);

function provider() {
  if (process.env.GROQ_API_KEY) return 'groq';
  if (process.env.GEMINI_API_KEY) return 'gemini';
  return null;
}

function modelName() {
  const p = provider();
  if (p === 'groq') return GROQ_MODEL;
  if (p === 'gemini') return GEMINI_MODEL;
  return 'rules-only';
}

function extractJson(text) {
  const s = String(text || '').trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) throw new Error('model returned no JSON object');
  return JSON.parse(s.slice(start, end + 1));
}

let chain = Promise.resolve();
let lastCallAt = 0;

function throttle() {
  const run = async () => {
    const wait = Math.max(0, lastCallAt + MIN_INTERVAL_MS - Date.now());
    if (wait) await new Promise((r) => setTimeout(r, wait));
    lastCallAt = Date.now();
  };
  const next = chain.then(run, run);
  chain = next.catch(() => {});
  return next;
}

async function once({ system, user, temperature, maxTokens, json }) {
  const p = provider();
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  if (p === 'groq') {
    return fetch(GROQ_URL, {
      method: 'POST',
      signal,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.GROQ_API_KEY}` },
      body: JSON.stringify({
        model: GROQ_MODEL,
        temperature,
        max_tokens: maxTokens,
        ...(json ? { response_format: { type: 'json_object' } } : {}),
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
      }),
    });
  }
  return fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${process.env.GEMINI_API_KEY}`,
    {
      method: 'POST',
      signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text: user }] }],
        generationConfig: { temperature, maxOutputTokens: maxTokens, ...(json ? { responseMimeType: 'application/json' } : {}) },
      }),
    },
  );
}

async function chat({ system, user, temperature = 0.2, maxTokens = 900, json = true }) {
  const p = provider();
  if (!p) {
    const err = new Error('no model key configured');
    err.code = 'NO_PROVIDER';
    throw err;
  }
  const started = Date.now();
  let attempt = 0;
  let useJsonMode = json;
  let lastErr = null;

  while (attempt < 3) {
    attempt += 1;
    await throttle();
    let res;
    try {
      res = await once({ system, user, temperature, maxTokens, json: useJsonMode });
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 1500 * attempt));
      continue;
    }
    if (res.ok) {
      const data = await res.json();
      const text = p === 'groq'
        ? data.choices?.[0]?.message?.content
        : (data.candidates?.[0]?.content?.parts || []).map((x) => x.text).join('');
      const out = { text, parsed: null, model: modelName(), provider: p, latency_ms: Date.now() - started, attempts: attempt };
      if (json) {
        try {
          out.parsed = extractJson(text);
        } catch (err) {
          lastErr = err;
          useJsonMode = false;
          continue;
        }
      }
      return out;
    }
    const body = await res.text().catch(() => '');
    lastErr = new Error(`model http ${res.status}: ${body.slice(0, 240)}`);
    // A reasoning model can burn its budget before closing the JSON object.
    if (res.status === 400 && /json_validate_failed|failed_generation/i.test(body)) {
      useJsonMode = false;
      continue;
    }
    if (res.status === 429) {
      const retryAfter = Number(res.headers.get('retry-after'));
      await new Promise((r) => setTimeout(r, (Number.isFinite(retryAfter) ? retryAfter : 4) * 1000));
      continue;
    }
    break;
  }
  throw lastErr || new Error('model call failed');
}

module.exports = { chat, provider, modelName, extractJson };
