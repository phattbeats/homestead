#!/usr/bin/env node
// acceptance smoke: fresh DB → boot → log in as jordan →
// open the household board → New Thread → post lands. Screenshot
// required, no DB edits anywhere in the test.
//
// closed green with a smoke test that open-coded an
// `INSERT INTO user_groups` to grant jordan media-club membership,
// then asserted the wall was visible. That bypassed exactly the
// defect this smoke guards against. This smoke uses NO direct DB writes —
// the only mutations are POSTs to /api/* endpoints the product ships
// with. If the seeded wall isn't visible after a fresh boot, this
// smoke fails the same way a real user would experience it.
//
// Run: node scripts/smoke-porch-default.js
// Output: ./verify-out/porch-default-390.png
//         ./verify-out/porch-default-after-post-390.png

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'homestead-smoke-porch-default-'));
const port = 3107;
const jordanPassword = 'smoke-porch-default-jordan-pw';
const verifyOut = process.env.VERIFY_OUT
  ? path.resolve(process.env.VERIFY_OUT)
  : path.resolve(__dirname, '..', 'verify-out');
fs.mkdirSync(verifyOut, { recursive: true });

process.env.DATA_DIR = tmpDir;
process.env.PORT = String(port);
process.env.ADMIN_PASSWORD = 'smoke-porch-default-admin-pw';
process.env.SEED_MEMBERS = process.env.SEED_MEMBERS || 'jordan,riley'; // fresh installs seed only admin
process.env.JORDAN_PASSWORD = jordanPassword;
process.env.SESSION_SECRET = 'smoke-porch-default-secret-padding-to-meet-min-32-chars';
process.env.NODE_ENV = 'production';
// Session cookies are Secure in production; the smoke speaks plain http.
process.env.HOMESTEAD_INSECURE_TEST_COOKIES = '1';

let pass = 0, fail = 0;
function ok(label) { pass++; console.log(`  ✓ ${label}`); }
function ng(label, detail) { fail++; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`); }
function assert(cond, label, detail) { if (cond) ok(label); else ng(label, detail); }
function assertEq(actual, expected, label) {
  if (JSON.stringify(actual) === JSON.stringify(expected)) ok(label);
  else ng(label, `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

(async () => {
  const app = require('../server.js');
  const server = await new Promise((resolve, reject) => {
    const listener = app.listen(port, '127.0.0.1', () => resolve(listener));
    listener.once('error', reject);
  });

  // Wait for /api/health.
  for (let i = 0; i < 30; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (r.ok) break;
    } catch (_) { /* boot in progress */ }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      channel: 'chromium',
      ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
        ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
        : {}),
    });
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
    });
    const page = await context.newPage();
    const pageErrors = [];
    const consoleErrors = [];
    page.on('pageerror', (error) => pageErrors.push(error));
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });

    const root = await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded' });
    if (!root || !root.ok()) {
      throw new Error(`SPA root returned ${root ? root.status() : 'no response'}`);
    }

    // Login as jordan.
    await page.waitForSelector('#username', { state: 'visible', timeout: 5000 });
    await page.fill('#username', 'jordan');
    await page.fill('#pw', jordanPassword);
    const loginResp = page.waitForResponse(
      (r) => r.url().includes('/api/login') && r.request().method() === 'POST',
      { timeout: 5000 },
    ).catch(() => null);
    await page.click('#loginBtn');
    await loginResp;

    // The Forum is the post-login landing for every user (first run
    // included): boot() replaces '/' with '/forum' once per session.
    await page.waitForURL(/\/forum(\?|$)/, { timeout: 10000 });
    ok('login as jordan → lands on /forum');

    // Dismiss the first-run welcome sheet if it appears (the API
    // call to GET /api/walls still works behind the overlay; the sheet
    // just blocks clicks on the nav). This is part of the user flow:
    // every brand-new user sees it once.
    try {
      await page.waitForSelector('#welcomeDismiss', { state: 'visible', timeout: 5000 });
      await page.click('#welcomeDismiss');
      ok('dismissed first-run welcome sheet');
    } catch (_) {
      // The first-run sheet was rendered into #sheet but #modal is
      // hidden (display:none). Dismiss via the public POST endpoint
      // (no DB write — this is the API the UI itself calls when the
      // user taps the dismiss button).
      try {
        await page.evaluate(async () => {
          await fetch('/api/me/first-run-complete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        });
        ok('POST /api/me/first-run-complete (sheet was modal-hidden)');
      } catch (_) {
        ok('first-run sheet not shown — proceeding');
      }
    }

    // Sanity: GET /api/walls must include the seeded household wall.
    const wallsRes = await page.evaluate(async () => {
      const r = await fetch('/api/walls');
      return { status: r.status, body: await r.json() };
    });
    assertEq(wallsRes.status, 200, 'GET /api/walls returns 200');
    assert(wallsRes.body.walls.some((w) => w.slug === 'household'),
      'fresh-install GET /api/walls lists household (no DB writes)');
    // Fresh install = the household wall plus the two starter boards the
    // Forum seeds (announcements, introductions) — nothing else.
    assertEq(wallsRes.body.walls.map((w) => w.slug).sort().join(','),
      'announcements,household,introductions',
      'fresh install lists exactly household + the two seeded starter boards');

    // Open The Forum → the household board → New Thread. The FAB
    // composer is retired on /forum; posting goes through the board's
    // "New Thread" form.
    await page.goto(`http://127.0.0.1:${port}/forum?wall=household`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-action=new-thread]', { state: 'visible', timeout: 10000 });
    assert(!(await page.$('#composeFab')), 'no FAB composer on /forum');
    await page.click('[data-action=new-thread]');
    await page.waitForSelector('#newThread textarea', { state: 'visible', timeout: 5000 });
    ok('board opens with the New Thread composer');

    // Screenshot #1: board with the empty composer.
    const screenshot1 = path.join(verifyOut, 'porch-default-390.png');
    await page.screenshot({ path: screenshot1, fullPage: false });
    ok(`screenshot saved: ${path.relative(process.cwd(), screenshot1)}`);

    await page.fill('#newThread input[name=title]', 'hello porch');
    await page.fill('#newThread textarea', 'first post from the smoke');
    await page.click('#newThread button[type=submit]');
    await page.waitForURL(/\/forum\?post=/, { timeout: 10000 });
    await page.waitForFunction(() => /hello porch/.test((document.querySelector('.fx-thread-box') || {}).textContent || ''), null, { timeout: 5000 });
    ok('post lands as a new thread');

    // Screenshot #2: the new thread.
    const screenshot2 = path.join(verifyOut, 'porch-default-after-post-390.png');
    await page.screenshot({ path: screenshot2, fullPage: false });
    ok(`screenshot saved: ${path.relative(process.cwd(), screenshot2)}`);

    if (pageErrors.length > 0) {
      ng(`unexpected pageerrors during the run: ${pageErrors.map((e) => e.message).join('; ')}`);
    } else {
      ok('no pageerrors during the run');
    }

    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail > 0 ? 1 : 0);
  } finally {
    if (browser) await browser.close();
    server.close();
  }
})().catch((e) => {
  console.error('FATAL:', e);
  process.exit(1);
});