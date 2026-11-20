#!/usr/bin/env node
// standing policy enforcement smoke — Definition of Done guard.
//
// Per Jordan's 2026-08-23 directive, every UI-touching issue must ship with
// a 390px-class mobile-viewport screenshot of the actual rendered result
// captured from a REAL running instance. This smoke test is the
// mechanical witness: it boots server.js on an ephemeral port, logs in as
// the seeded admin user, captures a 390x844 screenshot of the post-login
// home surface, and fails the build on ANY pageerror or console error.
//
// Output:
//   ./verify-out/postlogin-390.png         (Playwright mobile-viewport screenshot)
//
// Run: node scripts/smoke-postlogin-screenshot.js

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'homestead-smoke-postlogin-'));
const port = 3103;
const adminPassword = 'smoke-postlogin-admin-pw';
const verifyOut = process.env.VERIFY_OUT
  ? path.resolve(process.env.VERIFY_OUT)
  : path.resolve(__dirname, '..', 'verify-out');

process.env.DATA_DIR = tmpDir;
process.env.PORT = String(port);
process.env.ADMIN_PASSWORD = adminPassword;
process.env.SEED_MEMBERS = process.env.SEED_MEMBERS || 'jordan,riley'; // fresh installs seed only admin
process.env.JORDAN_PASSWORD = 'smoke-postlogin-jordan-pw';
process.env.SESSION_SECRET = 'smoke-postlogin-secret-padding-to-meet-min-32-chars';
process.env.NODE_ENV = 'production';
// This smoke talks to a real instance over plain HTTP, so disable the
// production-only Secure-cookie transport flag. The bootstrap helper used by
// the unit-test chain already sets this test-only opt-out; keeping it here
// makes the standalone `node scripts/smoke-postlogin-screenshot.js` entry
// point behave the same way.
process.env.HOMESTEAD_INSECURE_TEST_COOKIES = '1';

function formatPageError(error) {
  if (error && typeof error === 'object') {
    const ownProperties = Object.getOwnPropertyNames(error);
    // A non-Error pageerror can still carry a meaningful stack/message. Use
    // either when it is genuinely diagnostic; the special `Object` message
    // is Playwright's non-Error placeholder and must not hide the payload.
    if (error.stack) return error.stack;
    if (error.message && error.message !== 'Object' && error.message !== '[object Object]') {
      return error.message;
    }
    try {
      const payload = JSON.stringify(error, ownProperties);
      if (payload) return payload;
    } catch (_) {
      // Fall through to String() for objects with throwing getters/cycles.
    }
  }
  return String(error);
}

async function main() {
  // Use the in-repo playwright dependency's bundled chromium when the
  // operator has installed it via `npx playwright install`. CI runs
  // `npx playwright install --with-deps chromium` as part of .github/workflows/test.yml.
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;

  // Boot the real Homestead server. Same import path the production Dockerfile uses.
  const app = require('../server.js');
  const server = await new Promise((resolve, reject) => {
    const listener = app.listen(port, '127.0.0.1', () => resolve(listener));
    listener.once('error', reject);
  });

  // Wait for /api/health to confirm full boot.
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
      ...(executablePath ? { executablePath } : {}),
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

    const root = await page.goto(`http://127.0.0.1:${port}/?home=1`, {
      waitUntil: 'domcontentloaded',
    });
    if (!root || !root.ok()) {
      throw new Error(`SPA root returned ${root ? root.status() : 'no response'}`);
    }

    // Log in as admin. The LAN fallback /api/login seeds admin
    // on first boot from ADMIN_PASSWORD.
    await page.waitForSelector('#username', { state: 'visible', timeout: 5000 });
    await page.fill('#username', 'admin');
    await page.fill('#pw', adminPassword);
    const loginResponsePromise = page.waitForResponse(
      (r) => r.url().includes('/api/login') && r.request().method() === 'POST',
      { timeout: 5000 },
    );
    await page.click('#loginBtn');
    const loginResponse = await loginResponsePromise;
    if (!loginResponse || !loginResponse.ok()) {
      const body = loginResponse ? await loginResponse.text().catch(() => '') : '<no response>';
      throw new Error(`POST /api/login failed (${loginResponse ? loginResponse.status() : 'no response'}): ${body}`);
    }

    // Wait for the app shell to render (#app becomes visible).
    await page.waitForSelector('#app', { state: 'visible', timeout: 10000 });
    await page.waitForTimeout(400); // settle post-login fetches

    fs.mkdirSync(verifyOut, { recursive: true });
    const outPath = path.join(verifyOut, 'postlogin-390.png');
    await page.screenshot({ path: outPath, fullPage: false });
    console.log(`✓ screenshot saved → ${outPath}`);

    if (pageErrors.length) {
      const details = pageErrors.map(formatPageError);
      throw new Error(`browser pageerror(s) on post-login render: ${details.join('\n')}`);
    }
    if (consoleErrors.length) {
      throw new Error(`browser console error(s) on post-login render: ${consoleErrors.join(' | ')}`);
    }
    console.log('✓ post-login render at 390x844: no pageerrors, no console errors');
  } finally {
    if (browser) await browser.close();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});