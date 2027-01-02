import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

export const DEFAULT_API_MIGRATION_VERSION_RE = /const\s+DEFAULT_API_MIGRATION_VERSION\s*=\s*['"]([^'"]+)['"]/;

export async function readDefaultApiMigrationVersion(configUrl = new URL('../js/config.js', import.meta.url)) {
  const configSource = await readFile(configUrl, 'utf8');
  const match = configSource.match(DEFAULT_API_MIGRATION_VERSION_RE);
  if (!match) {
    throw new Error('Missing DEFAULT_API_MIGRATION_VERSION in js/config.js');
  }
  return match[1];
}

export async function loadPlaywrightChromium(moduleName = process.env.PLAYWRIGHT_MODULE || 'playwright') {
  const { chromium } = await import(moduleName);
  return chromium;
}

export function buildChromiumLaunchOptions({ args = ['--no-sandbox'] } = {}) {
  const options = { headless: true, args };
  const chromiumPath = process.env.CHROMIUM_PATH?.trim();
  if (chromiumPath) {
    options.executablePath = chromiumPath;
  }
  return options;
}

export async function launchSmokeBrowser({ args, moduleName } = {}) {
  const chromium = await loadPlaywrightChromium(moduleName);
  return chromium.launch(buildChromiumLaunchOptions({ args }));
}

export async function loginSmokeContext(
  context,
  baseUrl,
  password = process.env.LIBRETV_TEST_PASSWORD || 'browser-test-only'
) {
  const loginRes = await context.request.post(new URL('/api/auth/login', baseUrl).toString(), {
    data: { password }
  });
  assert.equal(loginRes.ok(), true, `login failed with HTTP ${loginRes.status()}`);
  return loginRes;
}
