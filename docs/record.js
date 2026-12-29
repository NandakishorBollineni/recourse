// Drives the deployed console in a real browser and records it, timed to the
// narration. Run: node docs/record.js
const { chromium } = require('playwright');
const timeline = require('./seg/timeline.json');
const path = require('node:path');

const URL = process.env.RECOURSE_URL || 'https://recourse-weld.vercel.app/';
const OUT = path.join(__dirname, 'raw');

const seg = (n) => timeline.find((t) => t.i === n);

(async () => {
  const browser = await chromium.launch({ channel: 'chrome', args: ['--force-device-scale-factor=1'] });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 720 },
    recordVideo: { dir: OUT, size: { width: 1280, height: 720 } },
  });
  const page = await context.newPage();
  page.on('dialog', (d) => d.accept('').catch(() => {}));
  const t0 = Date.now();
  const at = async (n) => {
    const ms = seg(n).start * 1000 - (Date.now() - t0);
    if (ms > 0) await page.waitForTimeout(ms);
  };
  const smooth = async (sel, block = 'center') => {
    try {
      await page.locator(sel).first().evaluate((el, b) => el.scrollIntoView({ behavior: 'smooth', block: b }), block);
    } catch (_) { /* keep recording even if a selector moves */ }
  };

  await page.goto(URL, { waitUntil: 'networkidle' });
  await page.waitForSelector('.kpi .value', { timeout: 20000 });
  await at(1);
  await page.mouse.move(320, 190);
  await page.waitForTimeout(1500);
  await page.mouse.move(620, 240);

  await at(2);
  await page.click('button[data-tab="ingest"]');
  await page.waitForTimeout(900);
  await page.click('[data-fixture="2"]');
  await page.waitForTimeout(1600);
  await smooth('#ingest-raw', 'center');
  await page.waitForTimeout(1800);
  await page.click('#ingest-submit');
  await page.waitForTimeout(2500);

  await at(3);
  await page.click('button[data-tab="queue"]');
  await page.waitForTimeout(800);
  await page.locator('tr.case-row', { hasText: 'CLM-2401-01' }).first().click();
  await page.waitForTimeout(2200);
  await smooth('#detail .section');
  await page.waitForTimeout(3000);

  await at(4);
  await smooth('#detail .head', 'start');
  await page.waitForTimeout(2500);

  await at(5);
  await smooth('pre.draft');
  await page.waitForTimeout(2500);

  await at(6);
  await page.locator('tr.case-row', { hasText: 'CLM-2401-02' }).first().click();
  await page.waitForTimeout(2000);
  await smooth('#detail .checks');
  await page.waitForTimeout(4000);

  await at(7);
  await page.locator('tr.case-row', { hasText: 'CLM-2401-01' }).first().click();
  await page.waitForTimeout(1500);
  await smooth('#approve-btn');
  await page.waitForTimeout(1200);
  await page.click('#approve-btn');
  await page.waitForTimeout(2500);

  await at(8);
  await page.click('button[data-tab="ops"]');
  await page.waitForTimeout(1500);
  await page.click('#verify-audit');
  await page.waitForTimeout(2000);
  await smooth('#ops-security');
  await page.waitForTimeout(3500);
  await smooth('#ops-jobs');
  await page.waitForTimeout(2500);

  await at(9);
  await page.click('button[data-tab="about"]');
  await page.waitForTimeout(4000);

  await page.waitForTimeout(4000);
  await context.close();
  await browser.close();
  console.log('recorded');
})();
