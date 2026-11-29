// Live-site probe, run inside a GitHub Actions job (the sites are not reachable from my sandbox).
//   node probe.mjs plan.json
// plan: { prod: url, previews: [url...], gone: [url...], tool: "token-generator" }
import { readFileSync } from 'node:fs';
import { chromium } from '@playwright/test';

const plan = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const tool = plan.tool ?? 'token-generator';
const browser = await chromium.launch();
const out = [];

async function load(context, url) {
  const page = await context.newPage();
  const failed = [];
  page.on('requestfailed', r => failed.push(`${r.url().replace(/^https:\/\/[^/]+/, '')} ${r.failure()?.errorText}`));
  page.on('response', r => { if (r.status() >= 400) failed.push(`${r.url().replace(/^https:\/\/[^/]+/, '')} ${r.status()}`); });
  let status = null, fromSW = null, err = null;
  try {
    const resp = await page.goto(url, { waitUntil: 'networkidle', timeout: 60000 });
    status = resp?.status() ?? null; fromSW = resp?.fromServiceWorker() ?? null;
  }
  catch (e) { err = String(e).slice(0, 120); }
  const info = await page.evaluate(async () => {
    const script = [...document.querySelectorAll('script[type=module][src]')].map(s => new URL(s.src).pathname)[0] ?? null;
    const marker = document.querySelector('meta[name=build-marker]')?.content ?? null;
    const h1 = document.querySelector('h1, .n-h1')?.textContent?.trim().slice(0, 60) ?? null;
    return { title: document.title, script, marker, h1, finalPath: location.pathname, bodyLen: document.body.innerText.length };
  }).catch(e => ({ evalError: String(e).slice(0, 100) }));
  await page.close();
  return { url: url.replace(/^https:\/\/[^/]+/, ''), status, fromSW, err, ...info, failed: [...new Set(failed)].slice(0, 6) };
}
async function version(context, site) {
  const r = await context.request.get(`${site}version.json?t=${Date.now()}`).catch(() => null);
  return r && r.ok() ? (await r.json()).sha?.slice(0, 7) : `HTTP ${r?.status()}`;
}
async function icons(context, site) {
  const r = await context.request.get(`${site}manifest.webmanifest`).catch(() => null);
  if (!r || !r.ok()) return [`manifest HTTP ${r?.status()}`];
  const bad = [];
  for (const icon of (await r.json()).icons ?? []) {
    const i = await context.request.get(new URL(icon.src, `${site}manifest.webmanifest`).href);
    if (!i.ok()) bad.push(`${icon.src} ${i.status()}`);
  }
  return bad;
}
async function swReady(context, site) {
  const page = await context.newPage();
  await page.goto(site, { waitUntil: 'networkidle' });
  const scope = await page.evaluate(async () => {
    const reg = await Promise.race([navigator.serviceWorker.ready, new Promise(r => setTimeout(() => r(null), 30000))]);
    if (!reg) return null;
    for (let i = 0; i < 100 && !navigator.serviceWorker.controller; i++) await new Promise(r => setTimeout(r, 200));
    return { scope: new URL(reg.scope).pathname, controlled: !!navigator.serviceWorker.controller };
  });
  await page.close();
  return scope;
}

for (const site of [plan.prod, ...(plan.previews ?? [])]) {
  // every page in its own clean profile = first-time visitor
  for (const path of ['', tool]) {
    const c = await browser.newContext();
    out.push({ case: 'first-time visitor', ...(await load(c, site + path)) });
    await c.close();
  }
  const c = await browser.newContext();
  out.push({ case: 'site facts', site: site.replace(/^https:\/\/[^/]+/, ''), version: await version(c, site), badIcons: await icons(c, site) });
  // in-app navigation and reload
  const page = await c.newPage();
  await page.goto(site, { waitUntil: 'networkidle' });
  const link = page.locator(`a[href$="/${tool}"]`).first();
  let nav = 'no link';
  if (await link.count()) { await link.click(); await page.waitForTimeout(1500); nav = `${new URL(page.url()).pathname} "${await page.title()}"`; }
  const reload = await page.reload({ waitUntil: 'networkidle' });
  out.push({ case: 'navigate then reload', nav, reloadStatus: reload?.status(), reloadFromSW: reload?.fromServiceWorker(), title: await page.title() });
  await c.close();
}
for (const preview of plan.previews ?? []) {
  // someone who already uses production (its service worker active) opens the preview
  const c = await browser.newContext();
  const sw = await swReady(c, plan.prod);
  out.push({ case: 'production user opens preview', prodSW: sw, home: await load(c, preview), tool: await load(c, preview + tool) });
  await c.close();
  // and the other way round
  const d = await browser.newContext();
  const sw2 = await swReady(d, preview);
  out.push({ case: 'preview user opens production', previewSW: sw2, home: await load(d, plan.prod), tool: await load(d, plan.prod + tool) });
  await d.close();
}
for (const gone of plan.gone ?? []) {
  const c = await browser.newContext();
  out.push({ case: 'removed preview', ...(await load(c, gone)), version: await version(c, gone) });
  await c.close();
}
await browser.close();
console.log('PROBE-RESULT-BEGIN');
for (const o of out) console.log(JSON.stringify(o));
console.log('PROBE-RESULT-END');
