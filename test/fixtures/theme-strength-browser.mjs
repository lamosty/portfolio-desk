// Isolated browser proof. Supply the proof directory, local playwright-core module,
// and Chromium executable as arguments; no installation paths belong in this file.
// All HTTP requests are intercepted; no web server or private runtime is opened.
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve, join, extname } from 'node:path';
import assert from 'node:assert/strict';
import { dashboardFixture } from './theme-strength-dashboard.js';
const [proofDirectory, playwrightModule, browserExecutable] = process.argv.slice(2);
if (!proofDirectory || !playwrightModule || !browserExecutable) {
  throw new Error('Usage: bun test/fixtures/theme-strength-browser.mjs <proof-directory> <playwright-core-module> <chromium-executable>');
}
const proof = resolve(proofDirectory);
const { chromium } = await import(playwrightModule);
mkdirSync(proof, { recursive: true });
const root = resolve(import.meta.dirname, '../..');
const browser = await chromium.launch({ headless: true, executablePath: resolve(browserExecutable), timeout: 15000 });
const outcomes = [], requests = [], errors = [], forbidden = [];
const html = `<!doctype html><html lang="en" data-theme="light"><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>Synthetic Themes proof</title><link rel="stylesheet" href="/css/desk.css"></head><body><div class="shell"><aside class="sidebar glass" aria-label="Synthetic navigation"><p class="text-section">Synthetic desk</p><p class="text-meta">Market / Themes proof</p></aside><main class="main"><div class="page"><div id="view"></div></div></main></div><script type="module">import { renderToday } from '/js/today.js'; renderToday(document.querySelector('#view')).catch(e => { throw e; });</script></body></html>`;
const pause = ms => new Promise(r => setTimeout(r, ms));
async function setup(width, mode = 'comparable') {
  const page = await browser.newPage({ viewport: { width, height: 940 }, deviceScaleFactor: 1 });
  page.setDefaultTimeout(5000);
  const state = { mode, fail: false, failMembers: false, changed: false, delay: 0, summaryPages: false };
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  await page.route('**/*', async route => {
    const req = route.request(), u = new URL(req.url());
    if (u.origin !== 'http://themes.fixture' || req.method() !== 'GET') {
      forbidden.push({ url: req.url(), method: req.method() }); return route.abort();
    }
    requests.push({ path: u.pathname + u.search, method: req.method(), width });
    if (u.pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
    if (/^\/(js|css|fonts)\/[a-zA-Z0-9_.-]+$/.test(u.pathname)) {
      const type = { '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2' }[extname(u.pathname)];
      return route.fulfill({ contentType: type, body: readFileSync(join(root, 'web', u.pathname)) });
    }
    if (u.pathname === '/api/theme-strength') {
      const basket = u.searchParams.get('basket'), view = u.searchParams.get('view');
      const mode = state.mode, fail = state.fail, failMembers = state.failMembers, delay = state.delay;
      if (delay) await pause(delay);
      let data;
      if (fail || basket && failMembers) data = { unavailable: true, reason: 'Synthetic cached read could not be completed.' };
      else {
        data = dashboardFixture({ view, date: u.searchParams.get('date'), basket, offset: +(u.searchParams.get('offset') || 0), limit: state.summaryPages && !basket ? 10 : +(u.searchParams.get('limit') || 100), mode });
        if (state.changed && basket && +u.searchParams.get('offset') > 0) data.context.coverage.rankedSymbols = 174;
      }
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ meta: { demo: true, dataAccess: 'cached', note: 'Synthetic dashboard proof.' }, data }) });
    }
    if (u.pathname.startsWith('/api/')) {
      const data = u.pathname === '/api/market' ? { market: { rows: [], lastSession: '2026-11-30' }, macro: {}, sectors: {} } : { unavailable: true, reason: 'Synthetic panel outside this Themes proof.' };
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ meta: { demo: true, note: 'Synthetic dashboard proof.' }, data }) });
    }
    forbidden.push({ path: u.pathname }); return route.abort();
  });
  await page.goto('http://themes.fixture/');
  await page.locator('.theme-basket').first().waitFor();
  await page.evaluate(() => document.fonts.ready);
  return { page, state };
}
async function readable(page, label) {
  const measures = await page.locator('#theme-strength').evaluate(host => {
    const visible = [...host.querySelectorAll('*')].filter(e => e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden');
    return { viewport: innerWidth, pageWidth: document.documentElement.scrollWidth,
      overflow: visible.filter(e => { const r = e.getBoundingClientRect(); return r.left < -1 || r.right > innerWidth + 1 || e.scrollWidth > e.clientWidth + 1 && !['SUMMARY', 'DETAILS'].includes(e.tagName); }).map(e => `${e.tagName}.${e.className}`).slice(0, 12) };
  });
  assert.equal(measures.pageWidth, measures.viewport, label + ': page overflow');
  assert.deepEqual(measures.overflow, [], label + ': clipped or overflowing details');
  outcomes.push({ label, ...measures });
}
const firstBasket = page => page.locator('[data-theme="synthetic-0"]');
async function openMembers(page) {
  await firstBasket(page).locator('.theme-members > summary').focus();
  await firstBasket(page).locator('.theme-members > summary').press('Enter');
  await firstBasket(page).getByText('50 of 107 members shown', { exact: false }).waitFor();
}
async function observed(page) {
  await page.locator('[data-theme-view]').selectOption('observed');
  await page.locator('.theme-context').getByText('Saved observation · session', { exact: false }).waitFor();
}
try {
  for (const width of [320, 390, 1440]) {
    const { page, state } = await setup(width);
    assert.equal(await page.locator('.theme-basket').count(), 31);
    const context = await page.locator('.theme-context').innerText();
    assert(context.includes('173')); assert(context.includes('149')); assert(context.includes('not observed acceleration'));
    assert(context.includes('Mon 30 Nov 2026')); assert(context.includes('highest-coverage session'));
    assert.equal(await page.locator('.theme-change').count(), 0);
    const unavailable = page.locator('[data-theme="synthetic-1"]');
    await unavailable.locator('.theme-members > summary').click();
    await unavailable.getByText('Membership unavailable; no members can be loaded.', { exact: true }).waitFor();
    assert.equal(requests.filter(r => r.path.includes('basket=synthetic-1')).length, 0);
    assert((await firstBasket(page).innerText()).includes('Broad technology proxy'));
    for (const w of [10, 20, 50, 100, 200]) await firstBasket(page).getByText(`Above ${w}-session average`, { exact: true }).waitFor();
    await readable(page, `current ${width}`);
    await page.locator('#theme-strength').evaluate(el => el.scrollIntoView({ block: 'start' }));
    if (width !== 1440) await page.screenshot({ path: join(proof, `current-${width}.png`) });
    await openMembers(page);
    assert.equal(await firstBasket(page).locator('.theme-member').count(), 50);
    await firstBasket(page).locator('.theme-member').first().locator('summary').click();
    await firstBasket(page).getByRole('button', { name: 'Load next members' }).click();
    await firstBasket(page).getByText('100 of 107 members shown', { exact: false }).waitFor();
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Load next members');
    assert(await firstBasket(page).locator('.theme-member').first().evaluate(e => e.open));
    await firstBasket(page).getByRole('button', { name: 'Load next members' }).click();
    await firstBasket(page).getByText('107 of 107 members shown; all members loaded.', { exact: true }).waitFor();
    assert.equal(await firstBasket(page).locator('.theme-member').count(), 107);
    const incomplete = firstBasket(page).locator('[data-member="synthetic-member-105"]');
    await incomplete.locator('summary').click();
    assert((await incomplete.innerText()).includes('Missing expected close on 2026-09-11'));
    const unrouted = firstBasket(page).locator('[data-member="synthetic-member-106"]');
    await unrouted.locator('summary').click();
    assert((await unrouted.innerText()).includes('No verified daily-history route'));
    assert.equal(await unrouted.locator('a[href^="#/symbol/"]').count(), 0);
    await readable(page, `all members ${width}`);
    if (width === 320) { await incomplete.evaluate(el => el.scrollIntoView({ block: 'start' })); await page.screenshot({ path: join(proof, 'incomplete-members-320.png') }); }
    await observed(page);
    assert((await firstBasket(page).innerText()).includes('improvement +3'));
    assert((await page.locator('[data-theme="synthetic-2"]').innerText()).includes('A competing basket changed membership'));
    await openMembers(page);
    const member0 = firstBasket(page).locator('.theme-member').first();
    await member0.locator('summary').click();
    assert.equal(await member0.locator('.theme-inputs > div').count(), 5);
    assert((await member0.innerText()).includes('Percentile: 55.00 / 100'));
    await firstBasket(page).locator('.theme-member').nth(1).locator('summary').click();
    assert((await firstBasket(page).locator('.theme-member').nth(1).innerText()).includes('improvement −1'));
    assert((await firstBasket(page).locator('.theme-member').nth(1).innerText()).includes('change −1.50 points'));
    const savedRequests = requests.filter(r => r.width === width && r.path.includes('view=observed') && r.path.includes('basket='));
    assert(savedRequests.every(r => r.path.includes('date=2026-12-02')));
    assert.equal(await page.locator('[data-theme-date]').inputValue(), '2026-12-02');
    await readable(page, `saved expanded ${width}`);
    if (width === 390) { await member0.evaluate(el => el.scrollIntoView({ block: 'start' })); await page.screenshot({ path: join(proof, 'member-inputs-390.png') }); }
    await page.locator('#theme-strength').evaluate(el => el.scrollIntoView({ block: 'start' }));
    await page.screenshot({ path: join(proof, `saved-${width}.png`) });
    // A missing selected date stays unavailable and does not substitute another date.
    await page.locator('[data-theme-date]').fill('2026-12-03');
    await page.getByRole('button', { name: 'Read saved session' }).click();
    await page.getByText('No saved observation exists for the requested session.', { exact: false }).waitFor();
    assert.equal(await page.locator('.theme-member').count(), 0);
    await page.close();
  }
  // Failure and loading are visible; retry retains selection and remains GET-only.
  {
    const { page, state } = await setup(390);
    state.failMembers = true;
    await firstBasket(page).locator('.theme-members > summary').click();
    await firstBasket(page).getByRole('button', { name: 'Retry cached members' }).waitFor();
    assert((await firstBasket(page).innerText()).includes('Read failed: Synthetic cached read'));
    state.failMembers = false;
    await firstBasket(page).getByRole('button', { name: 'Retry cached members' }).click();
    await firstBasket(page).getByText('50 of 107 members shown', { exact: false }).waitFor();
    state.changed = true;
    await firstBasket(page).getByRole('button', { name: 'Load next members' }).click();
    await firstBasket(page).getByRole('button', { name: 'Reload cached selection' }).waitFor();
    assert.equal(await firstBasket(page).locator('.theme-member').count(), 0);
    state.changed = false;
    await firstBasket(page).getByRole('button', { name: 'Reload cached selection' }).click();
    await firstBasket(page).locator('.theme-members').waitFor();
    state.fail = true; state.delay = 150;
    await page.locator('[data-theme-view]').selectOption('observed');
    await page.getByText('Loading cached theme strength…', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Retry cached read' }).waitFor();
    state.fail = false; state.delay = 0;
    await page.getByRole('button', { name: 'Retry cached read' }).click();
    await page.locator('.theme-basket').first().waitFor();
    outcomes.push({ label: 'read failures, retry and changed-current-page discard', passed: true });
    await page.close();
  }
  {
    const { page, state } = await setup(320, 'one');
    await observed(page);
    assert((await page.locator('.theme-context').innerText()).includes('Only one saved observation'));
    assert((await firstBasket(page).innerText()).includes('Changes unavailable'));
    assert(!(await firstBasket(page).innerText()).includes('improvement +'));
    await readable(page, 'one original November 30 observation, 149 scored');
    await page.close();
  }
  {
    const { page, state } = await setup(390);
    // Slow saved response must not overwrite a newly selected current view.
    state.delay = 250;
    await page.locator('[data-theme-view]').selectOption('observed');
    await page.locator('[data-theme-view]').selectOption('current');
    await page.locator('.theme-basket').first().waitFor(); await pause(300);
    assert((await page.locator('.theme-context').innerText()).includes('Current cached calculation'));
    assert.equal(await page.locator('.theme-change').count(), 0);
    // Summary paging is exhausted too, even if the server caps a requested page.
    state.delay = 0; state.summaryPages = true;
    await observed(page);
    assert.equal(await page.locator('.theme-basket').count(), 31);
    const pages = requests.filter(r => r.width === 390 && /view=observed/.test(r.path) && /offset=(10|20|30)(?:&|$)/.test(r.path));
    assert.equal(pages.length, 3);
    assert(pages.every(r => r.path.includes('date=2026-12-02')));
    outcomes.push({ label: 'selection race and all summary pages', passed: true });
    await page.close();
  }
  {
    const { page } = await setup(390, 'invalid');
    assert((await page.locator('.theme-context').innerText()).includes('Saved theme history is malformed'));
    await page.locator('[data-theme-view]').selectOption('observed');
    await page.getByRole('button', { name: 'Retry cached read' }).waitFor();
    assert.equal(await page.locator('.theme-basket').count(), 0);
    assert((await page.locator('.theme-results').innerText()).includes('no observation was skipped'));
    outcomes.push({ label: 'invalid saved history keeps current readable and observed unavailable', passed: true });
    await page.close();
  }
  assert.deepEqual(forbidden, []); assert.deepEqual(errors, []);
  writeFileSync(join(proof, 'browser-results.json'), JSON.stringify({ passed: true, outcomes, themeGets: requests.filter(r => r.path.startsWith('/api/theme-strength')), forbidden, errors, serverStarted: false, privateDataRead: false }, null, 2));
  console.log(JSON.stringify({ passed: true, checks: outcomes.length, browserErrors: errors.length, forbiddenRequests: forbidden.length }));
} finally { await browser.close(); }
