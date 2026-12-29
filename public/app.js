// Recourse console. No framework, no build step: the same files the server
// serves are the ones in the repo.
const state = { token: null, cases: [], selected: null, metrics: null, fixtures: null };

const $ = (sel) => document.querySelector(sel);
const money = (cents) => '$' + (Number(cents || 0) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function api(path, opts = {}) {
  const headers = { 'content-type': 'application/json', ...(opts.headers || {}) };
  if (state.token) headers.authorization = `Bearer ${state.token}`;
  const res = await fetch(path, { ...opts, headers });
  const text = await res.text();
  let body;
  try { body = text ? JSON.parse(text) : {}; } catch { body = { raw: text }; }
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}

async function boot() {
  try {
    const health = await api('/api/health');
    $('#health-badge').textContent = `db ${health.db} · ${health.latency_ms}ms`;
    $('#health-badge').className = `badge ${health.ok ? 'live' : ''}`;
    $('#model-badge').textContent = `model: ${health.model}`;
    const session = await api('/api/session', { method: 'POST' });
    state.token = session.token;
  } catch (err) {
    $('#health-badge').textContent = 'not seeded';
    $('#health-badge').className = 'badge';
    $('#detail').innerHTML = `<div class="empty">Workspace is not seeded yet. <button class="primary" onclick="seedAndReload()">Seed demo workspace</button><div class="small muted" style="margin-top:10px">${esc(err.message)}</div></div>`;
    return;
  }
  await refresh();
}

async function refresh() {
  const [metrics, cases] = await Promise.all([api('/api/metrics'), api('/api/cases')]);
  state.metrics = metrics;
  state.cases = cases.cases;
  renderKpis();
  renderCases();
  $('#queue-count').textContent = `· ${cases.count} cases`;
}

function renderKpis() {
  const t = state.metrics.totals;
  const q = state.metrics.queue || {};
  const cards = [
    ['Dollars in the queue', money(t.at_risk_cents), `${t.cases} cases across ${state.metrics.by_payer.length} payers`],
    ['Expected recovery', money(t.expected_recovery_cents), 'planning estimate from the desk playbook'],
    ['Awaiting approval', String(t.awaiting_approval), 'verified, waiting on a biller'],
    ['Needs a human', String(t.needs_review), 'missing evidence or an unclear denial'],
    ['Due within 14 days', String(t.due_14d), `${t.expired} already past the window`],
  ];
  $('#kpis').innerHTML = cards.map(([label, value, sub]) => `
    <div class="kpi"><div class="label">${esc(label)}</div><div class="value">${esc(value)}</div><div class="sub">${esc(sub)}</div></div>`).join('');
}

function renderCases() {
  const rows = state.cases.map((c) => {
    const days = c.days_left === null ? '—' : String(c.days_left);
    const late = c.days_left !== null && c.days_left <= 14;
    return `<tr class="case-row ${state.selected === c.id ? 'selected' : ''}" data-id="${c.id}">
      <td class="num">${esc(c.claim_number)}<div class="muted small">${esc(c.patient_ref || '')}</div></td>
      <td>${esc(c.payer_name)}</td>
      <td class="num">${esc(c.cpt)}</td>
      <td class="num">${esc((c.carc_group || '') + '-' + (c.carc || ''))}</td>
      <td class="action">${esc(c.action || '—')}</td>
      <td class="num right">${money(c.at_risk_cents)}</td>
      <td class="num right" style="${late ? 'color:var(--warn)' : ''}">${days}</td>
      <td><span class="pill ${esc(c.status)}">${esc(c.status.replace(/_/g, ' '))}</span></td>
    </tr>`;
  }).join('');
  $('#cases').innerHTML = rows || '<tr><td colspan="8" class="empty">No cases yet. Ingest an 835 to open the queue.</td></tr>';
  document.querySelectorAll('.case-row').forEach((el) => el.addEventListener('click', () => selectCase(el.dataset.id)));
}

async function selectCase(id) {
  state.selected = id;
  renderCases();
  $('#detail').innerHTML = '<div class="empty">Loading case…</div>';
  const data = await api(`/api/cases/${id}`);
  renderDetail(data);
}

function renderDetail({ case: k, evidence, runs, audit, approvals }) {
  const report = typeof k.verify_report === 'string' ? JSON.parse(k.verify_report || '{}') : (k.verify_report || {});
  const checks = (report.checks || []).map((c) => `
    <li><span class="${c.ok ? 'ok' : 'no'}">${c.ok ? 'PASS' : 'FAIL'}</span>
    <span class="name">${esc(c.name)}</span><span class="muted">${esc(c.detail || '')}</span></li>`).join('');
  const evidenceRows = evidence.map((e, i) => `
    <tr><td class="id">E${i + 1}</td><td>${esc(e.label)}</td><td class="num">${esc(e.value)}</td><td class="muted">${esc(e.source_table)}</td></tr>`).join('');
  const trace = runs.map((r) => `
    <li class="${r.status === 'failed' || r.status === 'error' ? 'fail' : r.status === 'skipped' ? 'skip' : ''}">
      <div class="stage">${esc(r.stage)} <span class="model">${esc(r.model || '')} · ${r.latency_ms || 0}ms</span></div>
      <div class="out">${esc(summariseRun(r))}</div>
    </li>`).join('');
  const auditRows = audit.map((a) => `
    <tr><td class="num muted">#${a.seq}</td><td>${esc(a.action)}</td><td class="muted">${esc(a.actor)}</td><td class="num muted">${esc((a.created_at || '').toString().slice(11, 19))}</td></tr>`).join('');

  const canAct = ['awaiting_approval', 'needs_review'].includes(k.status);
  $('#detail').innerHTML = `
    <div class="head">
      <h1>${esc(k.claim_number)} · ${esc(k.payer_name)}</h1>
      <div class="meta">
        <span>CPT ${esc(k.cpt)}</span><span>DOS ${esc(String(k.dos).slice(0, 10))}</span>
        <span>billed ${money(k.line_billed_cents)}</span><span>paid ${money(k.paid_cents)}</span>
        <span>at risk <strong>${money(k.at_risk_cents)}</strong></span>
        <span>deadline ${esc(String(k.deadline || '—').slice(0, 10))}</span>
        <span class="pill ${esc(k.status)}">${esc(k.status.replace(/_/g, ' '))}</span>
      </div>
    </div>
    <div class="body">
      <div class="section"><h3>Why the desk is doing this</h3>
        <div class="small">${esc(k.rationale || '')}</div>
        <div class="small muted" style="margin-top:6px">action <span class="action">${esc(k.action || '—')}</span> · confidence ${esc(k.confidence || '—')} · priority ${esc(k.priority)} · expected recovery ${money(k.expected_recovery_cents)} (estimate)</div>
      </div>
      ${report.checks && report.checks.length ? `<div class="section"><h3>Verification gate ${report.ok ? '<span class="ok">· passed</span>' : '<span class="no">· failed</span>'}</h3><ul class="checks">${checks}</ul></div>` : ''}
      <div class="section"><h3>${k.action === 'appeal' || k.action === 'underpayment' ? 'Appeal letter' : 'Artifact'}</h3><pre class="draft">${esc(k.draft_body || 'No artifact yet.')}</pre></div>
      <div class="section"><h3>Evidence (every figure must appear here)</h3>
        <table class="evidence"><thead><tr><th>ID</th><th>Fact</th><th>Value</th><th>Source</th></tr></thead><tbody>${evidenceRows}</tbody></table>
      </div>
      <div class="section"><h3>Agent trace</h3><ul class="trace">${trace}</ul></div>
      <div class="section"><h3>Audit trail</h3>
        <table><tbody>${auditRows}</tbody></table>
      </div>
      ${approvals.length ? `<div class="section"><h3>Decisions</h3><div class="small">${approvals.map((a) => `${esc(a.decision)} by ${esc(a.approver)} · ${esc((a.created_at || '').toString().slice(0, 19))}${a.note ? ' · ' + esc(a.note) : ''}`).join('<br>')}</div></div>` : ''}
    </div>
    <div class="actions">
      <button class="primary" id="approve-btn" ${canAct ? '' : 'disabled'}>Approve and build packet</button>
      <button class="danger" id="reject-btn" ${canAct ? '' : 'disabled'}>Reject</button>
      <a href="/api/cases/${encodeURIComponent(k.id)}/packet" target="_blank"><button>Open packet</button></a>
    </div>`;
  if (canAct) {
    $('#approve-btn').addEventListener('click', () => decide(k.id, 'approve'));
    $('#reject-btn').addEventListener('click', () => decide(k.id, 'reject'));
  }
}

function summariseRun(r) {
  const o = r.output || {};
  if (r.stage === 'triage') return `action ${o.action} · at risk ${money(o.at_risk_cents)} · confidence ${o.confidence}`;
  if (r.stage === 'policy') return `deadline ${o.deadline} · ${o.days_left} days left · ${o.level}`;
  if (r.stage === 'draft') return o.routed ? o.reason : `version ${o.version} · ${o.chars} chars · ${r.model}`;
  if (r.stage === 'verify') return o.ok ? 'all checks passed' : `failed: ${(o.checks || []).filter((c) => !c.ok).map((c) => c.name).join(', ')}`;
  return r.error || '';
}

async function decide(id, action) {
  const note = prompt(action === 'approve' ? 'Approval note (optional)' : 'Why are you rejecting it?');
  if (action === 'reject' && note === null) return;
  await api(`/api/cases/${id}/${action}`, { method: 'POST', body: JSON.stringify({ note: note || null, approver: 'billing-lead@northgate.example' }) });
  await refresh();
  await selectCase(id);
}

async function runQueue() {
  const btn = $('#run-queue');
  btn.disabled = true;
  let processed = 0;
  try {
    for (let i = 0; i < 12; i++) {
      const res = await api('/api/worker', { method: 'POST', body: JSON.stringify({ max: 4 }) });
      processed += res.processed;
      btn.textContent = `Working… ${processed} jobs`;
      if (!res.processed) break;
      const pending = Object.entries(res.queue || {}).reduce((s, [k, v]) => s + (k === 'queued' || k === 'running' ? v : 0), 0);
      if (!pending) break;
    }
  } finally {
    btn.textContent = 'Run queue';
    btn.disabled = false;
    await refresh();
    if (state.selected) await selectCase(state.selected);
  }
}

async function loadOps() {
  const [jobs, audit, sec, metrics] = await Promise.all([api('/api/jobs'), api('/api/audit?limit=40'), api('/api/security'), api('/api/metrics')]);
  $('#ops-queue').innerHTML = `
    <div class="small">jobs: ${Object.entries(metrics.queue).map(([k, v]) => `<span class="badge">${esc(k)} ${v}</span>`).join(' ')}</div>
    <div class="small muted" style="margin-top:8px">model: <span class="action">${esc(metrics.model)}</span> · packets ready: ${metrics.packets_ready.n}</div>
    <table style="margin-top:12px"><thead><tr><th>Action</th><th class="right">Cases</th><th class="right">At risk</th></tr></thead><tbody>
      ${metrics.by_action.map((r) => `<tr><td class="action">${esc(r.action)}</td><td class="num right">${r.n}</td><td class="num right">${money(r.at_risk_cents)}</td></tr>`).join('')}
    </tbody></table>
    <table style="margin-top:12px"><thead><tr><th>Payer</th><th class="right">Cases</th><th class="right">At risk</th></tr></thead><tbody>
      ${metrics.by_payer.map((r) => `<tr><td>${esc(r.payer)}</td><td class="num right">${r.n}</td><td class="num right">${money(r.at_risk_cents)}</td></tr>`).join('')}
    </tbody></table>`;
  $('#ops-audit').innerHTML = `
    <div style="display:flex; gap:8px; margin-bottom:10px"><button id="verify-audit" class="primary">Verify chain</button><span id="audit-verdict" class="small muted"></span></div>
    <div style="max-height:340px; overflow:auto"><table><tbody>
      ${audit.entries.slice().reverse().map((a) => `<tr><td class="num muted">#${a.seq}</td><td>${esc(a.action)}</td><td class="muted small">${esc(a.actor)}</td><td class="num muted small">${esc((a.created_at || '').toString().slice(11, 19))}</td></tr>`).join('')}
    </tbody></table></div>`;
  $('#verify-audit').addEventListener('click', async () => {
    const r = await api('/api/audit/verify', { method: 'POST' });
    $('#audit-verdict').innerHTML = r.ok ? `<span class="ok">chain intact · ${r.entries} entries</span>` : `<span class="no">broken at #${r.broken_at_seq}</span>`;
  });
  $('#ops-jobs').innerHTML = `<div style="max-height:340px; overflow:auto"><table><thead><tr><th>Job</th><th>Stage</th><th>Status</th><th class="right">Attempts</th><th>Last error</th></tr></thead><tbody>
    ${jobs.jobs.map((j) => `<tr><td class="num muted">${j.id}</td><td>${esc(j.stage)}</td><td><span class="pill ${j.status === 'dead' ? 'rejected' : ''}">${esc(j.status)}</span></td><td class="num right">${j.attempts}/${j.max_attempts}</td><td class="small muted">${esc((j.last_error || '').slice(0, 90))}</td></tr>`).join('')}
  </tbody></table></div>`;
  $('#ops-security').innerHTML = sec.count === 0
    ? '<div class="small muted">No attempts to instruct the desk from inside a document.</div>'
    : `<div class="bad small">${sec.count} document(s) tried to give the desk orders. The text was withheld from the model context and the case was worked normally.</div>
       <table><thead><tr><th>Source</th><th>Pattern</th><th>Action taken</th></tr></thead><tbody>
       ${sec.events.map((e) => `<tr><td class="small">${esc(e.source)}</td><td class="num">${esc(e.pattern)}</td><td class="small muted">${esc(e.action)}</td></tr>`).join('')}
       </tbody></table>`;
}

async function seedAndReload() {
  await api('/api/seed', { method: 'POST', body: JSON.stringify({ reset: true }) });
  await boot();
}

async function init() {
  document.querySelectorAll('nav.tabs button').forEach((b) => {
    b.addEventListener('click', async () => {
      document.querySelectorAll('nav.tabs button').forEach((x) => x.classList.toggle('active', x === b));
      for (const t of ['queue', 'ops', 'ingest', 'about']) $(`#tab-${t}`).hidden = t !== b.dataset.tab;
      if (b.dataset.tab === 'ops') await loadOps();
      if (b.dataset.tab === 'ingest') await loadFixtures();
      if (b.dataset.tab === 'about') $('#about-body').innerHTML = aboutText();
    });
  });
  $('#run-queue').addEventListener('click', runQueue);
  $('#ingest-submit').addEventListener('click', submitIngest);
  $('#seed-reset').addEventListener('click', async () => {
    if (!confirm('Reset the demo workspace? This clears the queue and reseeds the fixtures.')) return;
    $('#ingest-result').innerHTML = '<div class="note">Resetting…</div>';
    await api('/api/seed', { method: 'POST', body: JSON.stringify({ reset: true }) });
    await refresh();
    $('#ingest-result').innerHTML = '<div class="note">Workspace reset and reseeded. Open the Queue tab.</div>';
  });
  await boot();
}

async function loadFixtures() {
  if (state.fixtures) return renderFixtures();
  const res = await api('/api/fixtures');
  state.fixtures = res.fixtures;
  renderFixtures();
}

function renderFixtures() {
  document.querySelectorAll('[data-fixture]').forEach((b) => {
    b.addEventListener('click', () => {
      const f = state.fixtures[Number(b.dataset.fixture)];
      $('#ingest-raw').value = f.raw;
      $('#ingest-filename').value = f.filename;
    });
  });
}

async function submitIngest() {
  const raw = $('#ingest-raw').value;
  const filename = $('#ingest-filename').value || 'upload-835.txt';
  if (!raw.trim()) { $('#ingest-result').innerHTML = '<div class="warn">Paste an 835 file first.</div>'; return; }
  $('#ingest-result').innerHTML = '<div class="note">Ingesting…</div>';
  try {
    const res = await api('/api/ingest', { method: 'POST', body: JSON.stringify({ raw, filename }) });
    const sec = (res.security || []).length;
    $('#ingest-result').innerHTML = `<div class="note">${res.duplicate ? 'Already ingested (same bytes), nothing new opened.' : `Opened ${res.cases.length} case(s) and queued triage.`}
      ${sec ? `<div class="bad small" style="margin-top:8px">${sec} instruction attempt(s) found in the document text and withheld from the model.</div>` : ''}</div>`;
    await refresh();
  } catch (err) {
    $('#ingest-result').innerHTML = `<div class="bad">${esc(err.message)}</div>`;
  }
}

function aboutText() {
  return `<p><strong>Recourse</strong> is a denial recovery desk for a medical billing team. It reads a payer's 835 remittance advice, matches every service line to the claim master, decides what each denial is worth doing about, dates the filing window, drafts the appeal, and puts it in front of a biller. Nothing is filed without a human.</p>
  <p>Four agents run per case, in order, each recorded with its model, latency and output: <span class="action">triage</span> (rules first, the model only for codes the table does not carry or decisions the table sends to a human), <span class="action">policy</span> (deadline, level, packet — arithmetic, never a model), <span class="action">draft</span> (the model writes prose and may not write a number), <span class="action">verify</span> (every figure must trace to a stored row; a draft that cannot is sent back once and then escalated).</p>
  <p>The queue is Postgres with <span class="action">FOR UPDATE SKIP LOCKED</span>, leases and exponential backoff. The audit log is append-only and hash-chained, so removing a row breaks the chain and the verify button says where.</p>
  <p class="muted">All data here is synthetic: a fictional group, fictional patients, fictional payer codes. The recovery figure is a planning estimate from the desk's own playbook weights, not a measured outcome.</p>`;
}

init().catch((err) => {
  console.error(err);
  document.body.insertAdjacentHTML('afterbegin', `<div class="bad" style="margin:16px">${esc(err.message)}</div>`);
});
