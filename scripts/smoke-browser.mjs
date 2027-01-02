import assert from 'node:assert/strict';
import process from 'node:process';
import { launchSmokeBrowser, loginSmokeContext } from './smoke-helpers.mjs';

// Reuse project or global playwright via smoke-helpers.mjs instead of floating npx.
const baseUrl = process.env.LIBRETV_BASE_URL || 'http://127.0.0.1:8080';
const password = process.env.LIBRETV_TEST_PASSWORD;

async function assertHttpOk(request, pathname) {
  const url = new URL(pathname, baseUrl).toString();
  const response = await request.get(url);
  if (!response.ok()) {
    throw new Error(`${url} returned HTTP ${response.status()}`);
  }
}

const browser = await launchSmokeBrowser();
const context = await browser.newContext({ serviceWorkers: 'block' });
const pageErrors = [];

try {
  if (password) {
    await loginSmokeContext(context, baseUrl, password);
  }

  await assertHttpOk(context.request, '/manifest.json');
  await assertHttpOk(context.request, '/service-worker.js');

  const page = await context.newPage();
  page.setDefaultTimeout(30000);
  page.on('pageerror', error => pageErrors.push(error.message));

  await page.goto(baseUrl, { waitUntil: 'load' });
  await page.goto(new URL('/diagnostics.html', baseUrl).toString(), { waitUntil: 'load' });
  await page.locator('#diagnostics-root').waitFor({ state: 'visible' });
  await page.locator('#password-status').waitFor({ state: 'visible' });
  await page.locator('#proxy-status').waitFor({ state: 'visible' });
  await page.locator('#sourceHealthButton').waitFor({ state: 'visible' });

  assert.deepEqual(pageErrors, [], `unexpected pageerror(s): ${pageErrors.join('; ')}`);
} finally {
  await context.close();
  await browser.close();
}

console.log(`LibreTV browser smoke checks passed for ${baseUrl}`);
