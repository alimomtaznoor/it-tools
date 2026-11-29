// Post-deploy check in a real browser, clean profile for every page:
//   node scripts/ci/check-deploy.mjs <site url ending in /> <commit sha>
// 1. waits until <url>version.json reports the commit, 2. home page and one tool URL opened
// directly render with no failed request, 3. manifest and its icons load.
import { chromium } from '@playwright/test';

const [site, sha] = process.argv.slice(2);
const deadline = Date.now() + 10 * 60_000;
const sleep = ms => new Promise(r => setTimeout(r, ms));

let served = '';
while (served !== sha) {
  try {
    const r = await fetch(`${site}version.json?t=${Date.now()}`, { cache: 'no-store' });
    served = r.ok ? (await r.json()).sha : `HTTP ${r.status}`;
  }
  catch (e) { served = String(e); }
  if (served !== sha) {
    if (Date.now() > deadline) { console.error(`${site} still serves ${served}, expected ${sha}`); process.exit(1); }
    await sleep(10_000);
  }
}
console.log(`${site} serves ${sha}`);

const browser = await chromium.launch();
const problems = [];
async function visit(url, title) {
  const context = await browser.newContext();          // clean profile: no cache, no service worker
  const page = await context.newPage();
  const failed = [];
  page.on('requestfailed', r => failed.push(`${r.url()} ${r.failure()?.errorText}`));
  page.on('response', r => { if (r.status() >= 400) failed.push(`${r.url()} HTTP ${r.status()}`); });
  const response = await page.goto(url, { waitUntil: 'networkidle' });
  if (!response || response.status() !== 200) problems.push(`${url}: HTTP ${response?.status()}`);
  if (response?.fromServiceWorker()) problems.push(`${url}: answered by a service worker`);
  const got = await page.title();
  if (got !== title) problems.push(`${url}: title "${got}", expected "${title}"`);
  for (const f of failed) problems.push(`${url}: failed request ${f}`);
  const manifestHref = await page.locator('link[rel=manifest]').getAttribute('href');
  const manifestUrl = new URL(manifestHref, url).href;
  const manifest = await context.request.get(manifestUrl);
  if (!manifest.ok()) problems.push(`${manifestUrl}: HTTP ${manifest.status()}`);
  else for (const icon of (await manifest.json()).icons ?? []) {
    const r = await context.request.get(new URL(icon.src, manifestUrl).href);
    if (!r.ok()) problems.push(`manifest icon ${icon.src}: HTTP ${r.status()}`);
  }
  await context.close();
}
await visit(site, 'IT Tools - Handy online tools for developers');
await visit(`${site}token-generator`, 'Token generator - IT Tools');
await browser.close();
if (problems.length) { console.error(problems.join('\n')); process.exit(1); }
console.log('home page and /token-generator render with no failed request');
