// Drives the deployed console in a real browser and records it, timed to the
// narration. START/END select a slice of the timeline so one clip fits in a
// single run; the slices are concatenated afterwards.
const { chromium } = require('playwright');
const timeline = require('./seg/timeline.json');
const path = require('node:path');

const URL = process.env.RECOURSE_URL || 'https://recourse-weld.vercel.app/';
const OUT = process.env.OUT_DIR || path.join(__dirname, 'raw');
const START = Number(process.env.START || 0);
const END = Number(process.env.END || 1e6);
const WARM = process.env.WARM || 'none';
const seg = (n) => timeline.find((t) => t.i === n);

(async () => {
  const browser = await chromium.launch({ channel: 'chrome', args: ['--force-device-scale-factor=1'] });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 720 },
    recordVideo: { dir: OUT, size: { width: 1280, height: 720 } },
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.on('dialog', (d) => d.accept('').catch(() => {}));
  let t0 = 0;
  const at = async (n) => {
    const ms = seg(n).start * 1000 - (Date.now() - t0);
    if (ms > 0) await page.waitForTimeout(ms);
  };
  const smooth = async (sel, block = 'center') => {
    try {
      await page.locator(sel).first().evaluate((el, b) => el.scrollIntoView({ behavior: 'smooth', block: b }), block);
    } catch (e) { console.log('  skip scroll', sel, e.message.slice(0, 60)); }
  };
  const act = async (label, fn) => {
    try { await fn(); } catch (e) { console.log('  step failed:', label, e.message.split('\n')[0].slice(0, 90)); }
  };
  const run = async (n, body) => {
    if (seg(n).start < START - 0.5 || seg(n).start >= END) return;
    await at(n);
    console.log('segment', n);
    await body();
  };

  await page.goto(URL, { waitUntil: 'networkidle' });
  await page.waitForSelector('.kpi .value', { timeout: 25000 });

  if (WARM === 'appeal') {
    await act('warm', async () => {
      await page.click('button[data-tab="queue"]');
      await page.waitForTimeout(700);
      await page.locator('tr.case-row', { hasText: 'CLM-2401-01' }).first().click();
      await page.waitForTimeout(1800);
      await smooth('pre.draft');
      await page.waitForTimeout(1200);
    });
  }

  t0 = Date.now() - START * 1000;

  await run(1, async () => {
    await page.mouse.move(320, 190);
    await page.waitForTimeout(1500);
    await page.mouse.move(620, 240);
  });

  await run(2, async () => {
    await act('ingest tab', () => page.click('button[data-tab="ingest"]'));
    await page.waitForTimeout(900);
    await act('fixture', () => page.click('[data-fixture="2"]'));
    await page.waitForTimeout(1600);
    await smooth('#ingest-raw');
    await page.waitForTimeout(1500);
    await act('submit', () => page.click('#ingest-submit'));
    await page.waitForTimeout(2500);
  });

  await run(3, async () => {
    await act('queue tab', () => page.click('button[data-tab="queue"]'));
    await page.waitForTimeout(800);
    await act('case', () => page.locator('tr.case-row', { hasText: 'CLM-2401-01' }).first().click());
    await page.waitForTimeout(2200);
    await smooth('#detail .section');
    await page.waitForTimeout(3500);
  });

  await run(4, async () => {
    await smooth('#detail .head', 'start');
    await page.waitForTimeout(2500);
  });

  await run(5, async () => {
    await smooth('pre.draft');
    await page.waitForTimeout(2500);
  });

  await run(6, async () => {
    await act('case 02', () => page.locator('tr.case-row', { hasText: 'CLM-2401-02' }).first().click());
    await page.waitForTimeout(2200);
    await smooth('#detail .checks');
    await page.waitForTimeout(4500);
  });

  await run(7, async () => {
    await act('case 01', () => page.locator('tr.case-row', { hasText: 'CLM-2401-01' }).first().click());
    await page.waitForTimeout(1600);
    await smooth('#approve-btn');
    await page.waitForTimeout(1000);
    await act('approve', () => page.evaluate(() => document.querySelector('#approve-btn').click()));
    await page.waitForTimeout(2500);
  });

  await run(8, async () => {
    await act('ops tab', () => page.click('button[data-tab="ops"]'));
    await page.waitForTimeout(1600);
    await act('verify chain', () => page.click('#verify-audit'));
    await page.waitForTimeout(1800);
    await smooth('#ops-security');
    await page.waitForTimeout(3500);
    await smooth('#ops-jobs');
    await page.waitForTimeout(2500);
  });

  await run(9, async () => {
    await act('about tab', () => page.click('button[data-tab="about"]'));
    await page.waitForTimeout(4500);
  });

  await page.waitForTimeout(800);
  await context.close();
  await browser.close();
  console.log('recorded');
})();
