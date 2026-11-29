#!/usr/bin/env node
// Post-deployment check: opens a deployed site (production or a pull request preview) in a real browser and fails
// unless it serves the expected commit and works the way a visitor would use it.
//
//  1. Waits until <url>version.json reports the expected commit (GitHub Pages needs a moment to publish a push).
//  2. Home page, brand-new browser profile: served with a 200, built from the expected commit, renders, the web app
//     manifest and all its icons load, the service worker installs with the deployment's own scope, and following
//     a link to a tool works.
//  3. Url of a tool opened directly, another brand-new profile (what a first time visitor with a deep link gets):
//     served with a 200, built from the expected commit, shows that tool, and still does after a reload.
//
// Any request that fails or answers with an http error during 2. and 3. fails the check.
//
// Usage: node verify-deployment.mjs --url https://owner.github.io/it-tools/ --sha <commit> [--timeout 600]

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { chromium } from '@playwright/test';

const { values: args } = parseArgs({
  options: {
    url: { type: 'string' },
    sha: { type: 'string' },
    // Seconds to wait for GitHub Pages to serve the expected commit.
    timeout: { type: 'string', default: '600' },
    // Seconds during which the browser checks are retried once the commit is served (CDN nodes update one by one).
    settle: { type: 'string', default: '180' },
  },
});

if (!args.url || !/^[0-9a-f]{40}$/.test(args.sha ?? '')) {
  console.error('Usage: verify-deployment.mjs --url <site url> --sha <full commit sha> [--timeout <seconds>] [--settle <seconds>]');
  process.exit(2);
}

const siteUrl = args.url.endsWith('/') ? args.url : `${args.url}/`;
const expectedSha = args.sha;
const COMMIT_META = 'meta[name="it-tools:commit"]';
const STEP_TIMEOUT = 60_000;

class CheckError extends Error {}

function check(condition, message) {
  if (!condition) {
    throw new CheckError(message);
  }
}

// --- 1. Wait for the deployment ---------------------------------------------------------------------------------

async function waitForDeployment() {
  const deadline = Date.now() + Number(args.timeout) * 1000;
  let state = 'no answer yet';

  for (;;) {
    try {
      // The query string keeps intermediate caches out of the way.
      const response = await fetch(`${siteUrl}version.json?t=${Date.now()}`, { cache: 'no-store' });
      if (response.ok) {
        const { sha } = await response.json();
        if (sha === expectedSha) {
          return;
        }
        state = `serves commit ${sha}`;
      }
      else {
        state = `version.json answers with HTTP ${response.status}`;
      }
    }
    catch (error) {
      state = `version.json is not reachable (${error.message})`;
    }

    if (Date.now() >= deadline) {
      throw new CheckError(`${siteUrl} did not serve commit ${expectedSha} within ${args.timeout}s: ${state}. Is GitHub Pages enabled for the gh-pages branch (see docs/ci.md)?`);
    }
    console.log(`Waiting for ${siteUrl} to serve ${expectedSha.slice(0, 7)}: ${state}`);
    await sleep(5000);
  }
}

// --- 2. and 3. Browser checks -----------------------------------------------------------------------------------

// Runs `scenario` in a browser started on an empty profile directory: no cache, no storage, no service worker.
async function withCleanProfile(name, scenario) {
  const profileDir = await mkdtemp(path.join(tmpdir(), 'verify-profile-'));
  // channel "chromium": the regular browser build in headless mode, not the trimmed down headless shell.
  const context = await chromium.launchPersistentContext(profileDir, { channel: 'chromium', headless: true });
  const failedRequests = [];

  context.on('requestfailed', request =>
    failedRequests.push(`${request.method()} ${request.url()} failed: ${request.failure()?.errorText ?? 'unknown error'}`));
  context.on('response', (response) => {
    if (response.status() >= 400) {
      failedRequests.push(`${response.request().method()} ${response.url()} answered with HTTP ${response.status()}`);
    }
  });

  try {
    const page = context.pages()[0] ?? await context.newPage();
    page.setDefaultTimeout(STEP_TIMEOUT);
    page.on('pageerror', error => console.log(`::warning::[${name}] uncaught error in the page: ${error.message}`));

    await scenario(page);
    await page.waitForLoadState('networkidle');

    check(failedRequests.length === 0, `[${name}] ${failedRequests.length} failed request(s):\n  - ${[...new Set(failedRequests)].join('\n  - ')}`);
    console.log(`✓ ${name}`);
  }
  finally {
    await context.close();
    await rm(profileDir, { recursive: true, force: true });
  }
}

async function open(page, url, name) {
  const response = await page.goto(url, { waitUntil: 'load' });
  check(response?.status() === 200, `[${name}] ${url} answered with HTTP ${response?.status()} instead of 200`);

  const servedSha = await page.locator(COMMIT_META).getAttribute('content', { timeout: 5000 }).catch(() => null);
  check(servedSha === expectedSha, `[${name}] ${url} serves commit ${servedSha ?? '(unknown)'} instead of ${expectedSha}`);

  await expectRendered(page, name);
}

async function expectRendered(page, name) {
  await page.waitForFunction(() => (document.querySelector('#app')?.textContent ?? '').trim().length > 0)
    .catch(() => { throw new CheckError(`[${name}] ${page.url()} did not render (the #app element stayed empty)`); });
  await page.waitForLoadState('networkidle');
}

async function checkManifest(page, name) {
  const manifest = await page.evaluate(async () => {
    const href = document.querySelector('link[rel="manifest"]')?.href;
    if (!href) {
      return { error: 'the page has no <link rel="manifest">' };
    }
    const response = await fetch(href, { cache: 'no-store' });
    if (!response.ok) {
      return { error: `${href} answered with HTTP ${response.status}` };
    }
    const { icons = [], scope, start_url: startUrl } = await response.json();
    const loaded = [];
    for (const { src } of icons) {
      const url = new URL(src, href).href;
      const icon = await fetch(url, { cache: 'no-store' });
      loaded.push({ url, status: icon.status, type: icon.headers.get('content-type') ?? '' });
    }
    return { href, icons: loaded, scope: new URL(scope ?? '.', href).href, startUrl: new URL(startUrl ?? '.', href).href };
  });

  check(!manifest.error, `[${name}] web app manifest: ${manifest.error}`);
  check(manifest.icons.length > 0, `[${name}] the web app manifest declares no icon`);
  for (const icon of manifest.icons) {
    check(icon.status === 200 && icon.type.startsWith('image/'), `[${name}] manifest icon ${icon.url} answered with HTTP ${icon.status} (${icon.type || 'no content type'})`);
  }
  check(manifest.scope === siteUrl, `[${name}] the web app manifest scope is ${manifest.scope} instead of ${siteUrl}`);
  check(manifest.startUrl.startsWith(siteUrl), `[${name}] the web app manifest start_url ${manifest.startUrl} is outside of ${siteUrl}`);
}

// The service worker pre-caches the application: it only activates when every one of those requests succeeded.
async function checkServiceWorker(page, name) {
  const scope = await page.evaluate(timeout => Promise.race([
    navigator.serviceWorker.ready.then(registration => registration.scope),
    new Promise(resolve => setTimeout(resolve, timeout, null)),
  ]), STEP_TIMEOUT * 2);
  check(scope !== null, `[${name}] the service worker did not activate (a pre-cached file is probably missing)`);
  check(scope === siteUrl, `[${name}] the service worker scope is ${scope} instead of ${siteUrl}`);
}

async function findToolLink(page, name) {
  const href = await page.evaluate((base) => {
    for (const link of document.querySelectorAll('#app a[href]')) {
      const route = link.href.startsWith(base) ? link.href.slice(base.length) : '';
      if (/^[\w-]+$/.test(route) && route !== 'about') {
        return link.href;
      }
    }
    return null;
  }, siteUrl);
  check(href, `[${name}] no link to a tool found on ${siteUrl}`);
  return href;
}

async function toolIdentity(page) {
  return { title: await page.title(), heading: (await page.locator('h1').first().textContent()).trim() };
}

async function expectTool(page, tool, name) {
  await page.waitForFunction(
    ({ title, heading }) => document.title === title && document.querySelector('h1')?.textContent.trim() === heading,
    tool,
  ).catch(async () => {
    throw new CheckError(`[${name}] ${page.url()} shows "${await page.title()}" instead of the tool "${tool.title}"`);
  });
}

async function verifyInBrowser() {
  const tool = {};

  await withCleanProfile('home page', async (page) => {
    const name = 'home page';
    await open(page, siteUrl, name);
    const homeTitle = await page.title();

    await checkManifest(page, name);
    await checkServiceWorker(page, name);

    // Client side navigation to a tool.
    tool.url = await findToolLink(page, name);
    await page.locator(`#app a[href="${new URL(tool.url).pathname}"]`).first().click();
    await page.waitForURL(tool.url);
    await page.waitForFunction(title => document.title !== title && document.querySelector('h1'), homeTitle)
      .catch(() => { throw new CheckError(`[${name}] navigating to ${tool.url} did not show a tool`); });
    Object.assign(tool, await toolIdentity(page));
    await expectRendered(page, name);
  });

  await withCleanProfile(`direct visit of ${tool.url}`, async (page) => {
    const name = 'direct visit of a tool';
    await open(page, tool.url, name);
    await expectTool(page, tool, name);

    const response = await page.reload({ waitUntil: 'load' });
    check(response?.status() === 200, `[${name}] reloading ${tool.url} answered with HTTP ${response?.status()}`);
    await expectRendered(page, name);
    await expectTool(page, tool, name);
  });
}

// --- Main -------------------------------------------------------------------------------------------------------

try {
  await waitForDeployment();
  console.log(`${siteUrl} serves commit ${expectedSha}, checking it in a browser.`);

  const settleDeadline = Date.now() + Number(args.settle) * 1000;
  for (let attempt = 1; ; attempt++) {
    try {
      await verifyInBrowser();
      break;
    }
    catch (error) {
      if (Date.now() >= settleDeadline) {
        throw error;
      }
      console.log(`Attempt ${attempt} failed, the deployment may still be propagating. Retrying in 15s.\n${error.message}`);
      await sleep(15_000);
    }
  }

  console.log(`Deployment verified: ${siteUrl} serves commit ${expectedSha}.`);
}
catch (error) {
  const message = error instanceof CheckError ? error.message : (error.stack ?? String(error));
  // Workflow commands are single-line: encode the line breaks so that the whole message shows up in the annotation.
  console.error(`::error title=Deployment verification failed::${message.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')}`);
  process.exit(1);
}
