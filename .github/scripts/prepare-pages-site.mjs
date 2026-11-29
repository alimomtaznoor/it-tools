#!/usr/bin/env node
// Turns a Vite build (dist/) into a folder that GitHub Pages can serve as a single page application.
//
// GitHub Pages is a static file server: it has no "rewrite everything to index.html" rule (unlike netlify.toml,
// vercel.json or nginx.conf in this repository), so a direct visit of /it-tools/token-generator would be a 404.
// Pages does serve `<name>.html` for the extension-less url `/<name>`, hence this script writes a copy of index.html
// for every route of the application: deep links and reloads answer with a real 200.
//
// It also writes:
//  - version.json: which commit is deployed (read by the pipeline and handy for humans),
//  - 404.html (production only, Pages reads it at the root of the site): unknown urls render the application's own
//    "not found" page.
//
// Usage: node prepare-pages-site.mjs --dist dist --sha <commit> --target production|preview [--pr <number>] [--src .]

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { parseArgs } from 'node:util';

const { values: args } = parseArgs({
  options: {
    dist: { type: 'string', default: 'dist' },
    src: { type: 'string', default: '.' },
    sha: { type: 'string' },
    target: { type: 'string' },
    pr: { type: 'string', default: '' },
  },
});

function fail(message) {
  console.error(`::error::${message}`);
  process.exit(1);
}

if (!/^[0-9a-f]{40}$/.test(args.sha ?? '')) {
  fail(`--sha must be a full commit sha, got "${args.sha}"`);
}
if (!['production', 'preview'].includes(args.target)) {
  fail(`--target must be "production" or "preview", got "${args.target}"`);
}
if (args.target === 'preview' && !/^[1-9][0-9]*$/.test(args.pr)) {
  fail(`--pr must be a pull request number for a preview, got "${args.pr}"`);
}

const distDir = path.resolve(args.dist);
const srcDir = path.resolve(args.src);
const indexFile = path.join(distDir, 'index.html');
if (!existsSync(indexFile)) {
  fail(`${indexFile} does not exist, build the application first`);
}

// --- Routes -----------------------------------------------------------------------------------------------------
// Same sources as src/router.ts: the static routes declared there, plus `path` and `redirectFrom` of every tool.

const STRING_LITERAL = /(['"`])((?:\\.|(?!\1).)*)\1/g;

function stringLiterals(code) {
  return [...code.matchAll(STRING_LITERAL)].map(match => match[2]);
}

function isStaticRoute(route) {
  return /^\/[\w\-./]*$/.test(route);
}

function collectRoutes() {
  const routes = new Set();

  const routerFile = path.join(srcDir, 'src', 'router.ts');
  for (const [, , route] of readFileSync(routerFile, 'utf8').matchAll(/\bpath:\s*(['"`])([^'"`]+)\1/g)) {
    if (isStaticRoute(route)) {
      routes.add(route);
    }
  }

  const toolsDir = path.join(srcDir, 'src', 'tools');
  const toolFiles = readdirSync(toolsDir)
    .map(name => path.join(toolsDir, name, 'index.ts'))
    .filter(file => existsSync(file));

  for (const file of toolFiles) {
    const code = readFileSync(file, 'utf8');
    const paths = [...code.matchAll(/^\s*path:\s*(['"`])([^'"`]+)\1\s*,?\s*$/gm)].map(match => match[2]);

    if (paths.length !== 1 || !isStaticRoute(paths[0])) {
      // Failing is on purpose: silently skipping a tool would publish a site where its url answers with a 404.
      fail(`Expected exactly one static \`path: '/...'\` in ${path.relative(srcDir, file)}, found: ${JSON.stringify(paths)}. Update .github/scripts/prepare-pages-site.mjs if the way tools declare their route changed.`);
    }
    routes.add(paths[0]);

    for (const [, list] of code.matchAll(/\bredirectFrom:\s*\[([^\]]*)\]/g)) {
      for (const route of stringLiterals(list)) {
        if (!isStaticRoute(route)) {
          fail(`Unsupported redirectFrom entry "${route}" in ${path.relative(srcDir, file)}`);
        }
        routes.add(route);
      }
    }
  }

  if (toolFiles.length === 0) {
    fail(`No tool found in ${toolsDir}`);
  }

  routes.delete('/');
  return [...routes].sort();
}

const routes = collectRoutes();
const indexHtml = readFileSync(indexFile);

for (const route of routes) {
  const target = path.join(distDir, `${route.replace(/^\/+|\/+$/g, '')}`);
  const htmlFile = `${target}.html`;

  // A route sharing its name with a build output (file or folder) would be shadowed by it on GitHub Pages.
  // (A page written by a previous run of this script is fine.)
  const collision = [htmlFile, target].find(
    file => existsSync(file) && (statSync(file).isDirectory() || !readFileSync(file).equals(indexHtml)),
  );
  if (collision) {
    fail(`Route "${route}" collides with the build output "${path.relative(distDir, collision)}"`);
  }

  await mkdir(path.dirname(htmlFile), { recursive: true });
  await copyFile(indexFile, htmlFile);
}

// --- Deployment metadata ----------------------------------------------------------------------------------------

const version = {
  sha: args.sha,
  target: args.target,
  ...(args.target === 'preview' ? { pullRequest: Number(args.pr) } : {}),
  builtAt: new Date().toISOString(),
  ...(process.env.GITHUB_RUN_ID
    ? { run: `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` }
    : {}),
};
await writeFile(path.join(distDir, 'version.json'), `${JSON.stringify(version, null, 2)}\n`);

if (args.target === 'production') {
  await copyFile(indexFile, path.join(distDir, '404.html'));
}

console.log(`Prepared ${path.relative(process.cwd(), distDir) || '.'} for GitHub Pages (${args.target}, ${args.sha}): ${routes.length} route pages.`);
