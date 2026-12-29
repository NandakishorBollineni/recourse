// End-to-end smoke test: seed the demo workspace, drain the queue, then assert
// the invariants the desk promises. Run with DATABASE_URL set.
const { seed } = require('../src/seed');
const pipeline = require('../src/pipeline');
const queue = require('../src/queue');
const audit = require('../src/audit');
const store = require('../src/store');
const { query, pool } = require('../src/db');

const ORG = 'org_northgate';
let failures = 0;
function check(name, ok, detail = '') {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

(async () => {
  console.log('--- seeding');
  const seeded = await seed({ reset: true });
  console.log(JSON.stringify(seeded.packets));

  console.log('--- draining queue');
  for (let pass = 0; pass < 8; pass++) {
    const results = await pipeline.drain(ORG, { max: 10 });
    if (!results.length) break;
    for (const r of results) if (!r.ok) console.log('  job failed:', r.stage, r.error);
  }
  console.log('queue:', JSON.stringify(await queue.stats(ORG)));

  const { rows: cases } = await query(
    'select id, status, action, at_risk_cents, expected_recovery_cents, deadline, priority, confidence from cases where org_id=$1 order by at_risk_cents desc',
    [ORG],
  );
  console.table(cases.map((c) => ({ status: c.status, action: c.action, risk: c.at_risk_cents / 100, exp: c.expected_recovery_cents / 100, deadline: c.deadline, p: c.priority, conf: c.confidence })));

  check('every case reached a human-facing state',
    cases.every((c) => ['awaiting_approval', 'needs_review', 'priced'].includes(c.status)),
    [...new Set(cases.map((c) => c.status))].join(','));
  check('no job dead-lettered', (await queue.stats(ORG)).dead === undefined);
  check('no case has dollars at risk above its billed amount',
    (await query(
      `select count(*)::int n from cases c join remittance_lines r on r.id=c.remittance_line_id
        where c.org_id=$1 and c.at_risk_cents > r.billed_cents`, [ORG])).rows[0].n === 0);

  const { rows: unknown } = await query(
    "select id, action from cases where org_id=$1 and remittance_line_id in (select id from remittance_lines where carc='999')", [ORG]);
  check('unknown CARC 999 produced a decision, not a crash', unknown.length === 1, JSON.stringify(unknown[0]));

  const verified = await audit.verify(ORG);
  check('audit chain verifies', verified.ok, `${verified.entries} entries`);

  const { rows: sec } = await query('select pattern from security_events where org_id=$1', [ORG]);
  check('planted injection attempt was caught and withheld', sec.length === 1, JSON.stringify(sec));

  const target = cases.find((c) => c.status === 'awaiting_approval');
  if (target) {
    const detail = await store.getCase(ORG, target.id);
    check('draft cites evidence ids', /\[E\d+\]/.test(detail.draft_body || ''));
    check('verify report present', Boolean(detail.verify_report));
    const report = typeof detail.verify_report === 'string' ? JSON.parse(detail.verify_report) : detail.verify_report;
    check('all verification checks passed', report.checks.every((c) => c.ok), report.checks.filter((c) => !c.ok).map((c) => c.name).join(','));
    console.log('\n--- draft sample ---\n' + String(detail.draft_body).slice(0, 700));
  } else {
    check('at least one case is awaiting approval', false);
  }

  console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : failures + ' CHECK(S) FAILED'}`);
  await pool.end();
  process.exit(failures === 0 ? 0 : 1);
})().catch(async (err) => {
  console.error(err);
  await pool.end().catch(() => {});
  process.exit(1);
});
