// After `vite build`: make the output servable by GitHub Pages under a sub-path.
//  - one copy of index.html per app route (<route>.html), so that a first-time
//    visitor who opens a tool URL directly gets a 200 and the app, not a 404
//  - version.json with the commit that was built
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const [dist = 'dist', sha = process.env.GITHUB_SHA ?? 'unknown'] = process.argv.slice(2);

const routes = new Set(['/about']);
for (const dir of readdirSync('src/tools', { withFileTypes: true })) {
  if (!dir.isDirectory()) continue;
  let src;
  try { src = readFileSync(join('src/tools', dir.name, 'index.ts'), 'utf8'); }
  catch { continue; }
  for (const m of src.matchAll(/\bpath:\s*'(\/[^']+)'/g)) routes.add(m[1]);
  const redirects = src.match(/redirectFrom:\s*\[([^\]]*)\]/);
  if (redirects) for (const m of redirects[1].matchAll(/'(\/[^']+)'/g)) routes.add(m[1]);
}
if (routes.size < 50) throw new Error(`only ${routes.size} routes found, expected the tools list`);

for (const route of routes) {
  const target = join(dist, `${route.replace(/^\//, '')}.html`);
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(join(dist, 'index.html'), target);
}
writeFileSync(join(dist, 'version.json'), `${JSON.stringify({ sha })}\n`);
console.log(`prepared ${dist}: ${routes.size} route pages, version ${sha}`);
