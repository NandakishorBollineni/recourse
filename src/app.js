const { query } = require('./db');
const audit = require('./audit');
const auth = require('./auth');
const llm = require('./llm');
const queue = require('./queue');
const store = require('./store');
const pipeline = require('./pipeline');
const { ingest } = require('./agents/intake');
const { seed } = require('./seed');

const DEMO_KEY = process.env.DEMO_API_KEY || 'demo_northgate_2026';

function send(res, code, body, headers = {}) {
  const payload = typeof body === 'string' ? body : JSON.stringify(body, null, 2);
  res.writeHead(code, {
    'content-type': typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(payload);
}

function json(res, code, body) {
  return send(res, code, body);
}

async function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') {
    try { return JSON.parse(req.body); } catch (_) { return {}; }
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  try { return JSON.parse(raw); } catch (_) { return { raw }; }
}

async function authenticate(req) {
  const apiKey = req.headers['x-api-key'];
  if (apiKey) {
    const { rows } = await query('select id, name from orgs where api_key_hash = $1', [auth.hashKey(apiKey)]);
    if (rows.length) return rows[0];
    return null;
  }
  const bearer = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const orgId = auth.verify(bearer);
  if (!orgId) return null;
  const { rows } = await query('select id, name from orgs where id = $1', [orgId]);
  return rows[0] || null;
}

const ROUTES = [];
function route(method, pattern, handler) {
  const keys = [];
  const re = new RegExp(`^${pattern.replace(/:([a-z_]+)/gi, (_, k) => { keys.push(k); return '([^/]+)'; })}$`);
  ROUTES.push({ method, re, keys, handler });
}

route('GET', '/api/health', async (req, res) => {
  const started = Date.now();
  let db = 'down';
  try {
    await query('select 1');
    db = 'up';
  } catch (_) { /* reported below */ }
  json(res, 200, {
    ok: db === 'up',
    db,
    model: llm.modelName(),
    provider: llm.provider() || 'none',
    latency_ms: Date.now() - started,
    version: '1.0.0',
  });
});

route('POST', '/api/session', async (req, res) => {
  const { rows } = await query('select id, name from orgs where id = $1', ['org_northgate']);
  if (!rows.length) return json(res, 409, { error: 'workspace not seeded', hint: 'POST /api/seed' });
  json(res, 200, { token: auth.issue(rows[0].id), org: rows[0], model: llm.modelName() });
});

route('POST', '/api/seed', async (req, res) => {
  const body = await readBody(req);
  const result = await seed({ reset: Boolean(body.reset) });
  json(res, 200, result);
});

route('GET', '/api/fixtures', async (req, res, org) => {
  const { PACKETS, build835 } = require('./seed-data');
  json(res, 200, { fixtures: PACKETS.map((p) => ({ filename: p.filename, raw: build835(p) })) });
});

route('POST', '/api/ingest', async (req, res, org) => {
  const body = await readBody(req);
  const raw = body.raw || body.text;
  if (!raw || typeof raw !== 'string') return json(res, 400, { error: 'raw 835 text required in "raw"' });
  if (!raw.trim().startsWith('ISA')) return json(res, 400, { error: 'not an X12 835 file: it must start with the ISA segment' });
  const result = await ingest({ orgId: org.id, filename: body.filename || 'upload-835.txt', raw });
  json(res, result.duplicate ? 200 : 201, result);
});

route('GET', '/api/cases', async (req, res, org, params, url) => {
  const status = url.searchParams.get('status');
  const limit = Math.min(Number(url.searchParams.get('limit') || 100), 200);
  const { rows } = await query(
    `select c.id, c.status, c.action, c.priority, c.at_risk_cents, c.expected_recovery_cents,
            c.deadline, c.confidence, c.draft_version, c.updated_at,
            cl.claim_number, cl.cpt, cl.dos, cl.patient_ref,
            rl.carc, rl.carc_group, rl.billed_cents, rl.paid_cents,
            p.name as payer_name,
            (c.deadline - current_date) as days_left
       from cases c
       join claims cl on cl.id = c.claim_id
       join remittance_lines rl on rl.id = c.remittance_line_id
       join payers p on p.id = cl.payer_id
      where c.org_id = $1 ${status ? 'and c.status = $2' : ''}
      order by c.priority asc, (c.deadline - current_date) asc nulls last, c.at_risk_cents desc
      limit ${limit}`,
    status ? [org.id, status] : [org.id],
  );
  json(res, 200, { count: rows.length, cases: rows });
});

route('GET', '/api/cases/:id', async (req, res, org, params) => {
  const kase = await store.getCase(org.id, params.id);
  if (!kase) return json(res, 404, { error: 'case not found' });
  const [evidence, runs, events, approvals] = await Promise.all([
    query('select id, kind, ref, label, value, source_table, source_id from case_evidence where org_id=$1 and case_id=$2 order by id', [org.id, params.id]),
    query('select id, stage, agent, model, status, latency_ms, input, output, error, created_at from agent_runs where org_id=$1 and case_id=$2 order by id', [org.id, params.id]),
    query("select seq, actor, action, entity, entity_id, payload, created_at from audit_log where org_id=$1 and entity_id=$2 order by seq", [org.id, params.id]),
    query('select decision, approver, note, created_at from approvals where org_id=$1 and case_id=$2 order by id', [org.id, params.id]),
  ]);
  json(res, 200, {
    case: kase,
    evidence: evidence.rows,
    runs: runs.rows,
    audit: events.rows,
    approvals: approvals.rows,
  });
});

route('POST', '/api/cases/:id/approve', async (req, res, org, params) => {
  const body = await readBody(req);
  const kase = await store.getCase(org.id, params.id);
  if (!kase) return json(res, 404, { error: 'case not found' });
  if (!['awaiting_approval', 'needs_review'].includes(kase.status)) {
    return json(res, 409, { error: `case is ${kase.status}; only a verified draft can be approved` });
  }
  const approver = body.approver || 'billing-lead@northgate.example';
  const packet = buildPacket(kase, await store.evidenceFor(org.id, params.id));
  await query(
    `insert into approvals (org_id, case_id, decision, approver, note) values ($1,$2,'approved',$3,$4)`,
    [org.id, params.id, approver, body.note || null],
  );
  await query(
    `insert into appeals (org_id, case_id, packet_html, amount_cents, status) values ($1,$2,$3,$4,'ready')`,
    [org.id, params.id, packet, kase.at_risk_cents],
  );
  await store.setCase(org.id, params.id, { status: 'approved' });
  await audit.append({
    orgId: org.id, actor: approver, action: 'case.approved', entity: 'case', entityId: params.id,
    payload: { amount_cents: kase.at_risk_cents, action: kase.action, draft_version: kase.draft_version },
  });
  json(res, 200, { ok: true, status: 'approved', packet_url: `/api/cases/${params.id}/packet` });
});

route('POST', '/api/cases/:id/reject', async (req, res, org, params) => {
  const body = await readBody(req);
  const kase = await store.getCase(org.id, params.id);
  if (!kase) return json(res, 404, { error: 'case not found' });
  const approver = body.approver || 'billing-lead@northgate.example';
  await query(
    `insert into approvals (org_id, case_id, decision, approver, note) values ($1,$2,'rejected',$3,$4)`,
    [org.id, params.id, approver, body.note || null],
  );
  await store.setCase(org.id, params.id, { status: 'rejected' });
  await audit.append({
    orgId: org.id, actor: approver, action: 'case.rejected', entity: 'case', entityId: params.id,
    payload: { note: body.note || null, action: kase.action },
  });
  json(res, 200, { ok: true, status: 'rejected' });
});

route('GET', '/api/cases/:id/packet', async (req, res, org, params) => {
  const kase = await store.getCase(org.id, params.id);
  if (!kase) return json(res, 404, { error: 'case not found' });
  const evidence = await store.evidenceFor(org.id, params.id);
  send(res, 200, buildPacket(kase, evidence), { 'content-type': 'text/html; charset=utf-8' });
});

route('POST', '/api/worker', async (req, res, org) => {
  const body = await readBody(req);
  const max = Math.min(Number(body.max || 8), 25);
  const results = await pipeline.drain(org.id, { max });
  json(res, 200, { processed: results.length, results, queue: await queue.stats(org.id) });
});

route('GET', '/api/metrics', async (req, res, org) => {
  const { rows } = await query(
    `select
       count(*)::int as cases,
       coalesce(sum(at_risk_cents),0)::int as at_risk_cents,
       coalesce(sum(expected_recovery_cents),0)::int as expected_recovery_cents,
       count(*) filter (where status = 'awaiting_approval')::int as awaiting_approval,
       count(*) filter (where status = 'needs_review')::int as needs_review,
       count(*) filter (where status = 'approved')::int as approved,
       count(*) filter (where deadline is not null and deadline < current_date)::int as expired,
       count(*) filter (where deadline is not null and deadline >= current_date and deadline - current_date <= 14)::int as due_14d
     from cases where org_id = $1`,
    [org.id],
  );
  const byAction = await query(
    `select coalesce(action,'untriaged') as action, count(*)::int as n, coalesce(sum(at_risk_cents),0)::int as at_risk_cents
       from cases where org_id=$1 group by 1 order by n desc`,
    [org.id],
  );
  const byPayer = await query(
    `select p.name as payer, count(*)::int as n, coalesce(sum(c.at_risk_cents),0)::int as at_risk_cents
       from cases c join claims cl on cl.id=c.claim_id join payers p on p.id=cl.payer_id
      where c.org_id=$1 group by 1 order by at_risk_cents desc`,
    [org.id],
  );
  const { rows: rec } = await query(
    `select count(*)::int as n, coalesce(sum(a.amount_cents),0)::int as recovered_cents
       from appeals a where a.org_id=$1 and a.status='ready'`,
    [org.id],
  );
  json(res, 200, {
    totals: rows[0],
    by_action: byAction.rows,
    by_payer: byPayer.rows,
    packets_ready: rec[0],
    queue: await queue.stats(org.id),
    model: llm.modelName(),
  });
});

route('GET', '/api/audit', async (req, res, org, params, url) => {
  const limit = Math.min(Number(url.searchParams.get('limit') || 60), 500);
  const { rows } = await query(
    'select seq, actor, action, entity, entity_id, payload, prev_hash, hash, created_at from audit_log where org_id=$1 order by seq desc limit $2',
    [org.id, limit],
  );
  json(res, 200, { count: rows.length, entries: rows.reverse() });
});

route('POST', '/api/audit/verify', async (req, res, org) => {
  json(res, 200, await audit.verify(org.id));
});

route('GET', '/api/security', async (req, res, org) => {
  const { rows } = await query(
    'select id, source, pattern, excerpt, action, created_at from security_events where org_id=$1 order by id desc limit 50',
    [org.id],
  );
  json(res, 200, { count: rows.length, events: rows });
});

route('GET', '/api/jobs', async (req, res, org) => {
  const { rows } = await query(
    `select j.id, j.case_id, j.stage, j.status, j.attempts, j.max_attempts, j.last_error, j.run_after, j.updated_at
       from jobs j where j.org_id=$1 order by (j.status='dead') desc, j.updated_at desc limit 100`,
    [org.id],
  );
  json(res, 200, { queue: await queue.stats(org.id), jobs: rows });
});

function buildPacket(kase, evidence) {
  const money = (c) => `$${(Number(c || 0) / 100).toFixed(2)}`;
  const rows = evidence
    .map((e, i) => `<tr><td>E${i + 1}</td><td>${escapeHtml(e.label)}</td><td>${escapeHtml(e.value)}</td><td>${escapeHtml(e.source_table)}</td></tr>`)
    .join('');
  return `<!doctype html><html><head><meta charset="utf-8"><title>Appeal packet ${escapeHtml(kase.claim_number)}</title>
<style>body{font:13px/1.5 -apple-system,Segoe UI,Roboto,sans-serif;max-width:820px;margin:32px auto;padding:0 20px;color:#111}
h1{font-size:18px;margin:0 0 4px}table{border-collapse:collapse;width:100%;margin:16px 0;font-size:12px}
td,th{border:1px solid #d8dde5;padding:6px 8px;text-align:left;vertical-align:top}th{background:#f4f6fa}
pre{white-space:pre-wrap;background:#f8f9fb;border:1px solid #e3e7ee;padding:14px;font:12px/1.6 ui-monospace,Menlo,monospace}
.meta{color:#555;font-size:12px}@media print{.noprint{display:none}}</style></head><body>
<h1>Appeal packet &middot; ${escapeHtml(kase.claim_number)}</h1>
<div class="meta">${escapeHtml(kase.payer_name)} &middot; CPT ${escapeHtml(kase.cpt)} &middot; DOS ${escapeHtml(String(kase.dos).slice(0, 10))} &middot;
 billed ${money(kase.line_billed_cents)} &middot; paid ${money(kase.paid_cents)} &middot; in dispute ${money(kase.at_risk_cents)} &middot;
 deadline ${escapeHtml(String(kase.deadline || '').slice(0, 10))} &middot; status ${escapeHtml(kase.status)}</div>
<h2 style="font-size:14px;margin-top:22px">Appeal letter</h2>
<pre>${escapeHtml(kase.draft_body || '')}</pre>
<h2 style="font-size:14px">Evidence</h2>
<table><thead><tr><th>ID</th><th>Fact</th><th>Value</th><th>Source</th></tr></thead><tbody>${rows}</tbody></table>
<p class="meta">Generated by Recourse. Every figure above is traceable to the source column shown. This packet is a draft for human review and filing.</p>
</body></html>`;
}

function escapeHtml(s) {
  return String(s === null || s === undefined ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

async function handle(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const path = url.pathname.replace(/\/+$/, '') || '/';

  if (req.method === 'OPTIONS') return send(res, 204, '', { 'access-control-allow-origin': '*' });

  const match = ROUTES.find((r) => r.method === req.method && r.re.test(path));
  if (!match) return json(res, 404, { error: `no route for ${req.method} ${path}` });

  const values = match.re.exec(path).slice(1);
  const params = Object.fromEntries(match.keys.map((k, i) => [k, values[i]]));

  try {
    if (['/api/health', '/api/session', '/api/seed'].includes(path)) {
      return await match.handler(req, res, null, params, url);
    }
    const org = await authenticate(req);
    if (!org) return json(res, 401, { error: 'unauthorized: send a valid x-api-key or Bearer session token' });
    return await match.handler(req, res, org, params, url);
  } catch (err) {
    console.error('[api]', path, err);
    return json(res, 500, { error: err.message });
  }
}

module.exports = { handle, DEMO_KEY, buildPacket };
