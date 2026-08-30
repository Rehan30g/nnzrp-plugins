// build.mjs — package every plugin in packages/ and emit the Discover registry.
//
//   node scripts/build.mjs [--plugin <dirName>] [--base-url <url>] [--repo <owner/name>] [--registry-only]
//
// Output goes to dist/ (git-ignored) and IS the GitHub Pages artifact:
//
//   dist/registry.json                              <- the Discover feed
//   dist/index.html                                 <- human-browsable list
//   dist/plugins/<id>/<pkgDir>-<version>.nnzplugin  <- installable package
//   dist/plugins/<id>/README.md                     <- shown in Discover before install
//   dist/plugins/<id>/<icon basename>               <- shown in Discover
//
// The in-app Discover feature fetches  <base-url>/registry.json  and, per entry,
// may fetch `readmeUrl` (install instructions — mandatory reading for plugins
// with `nnzrp.externalSetup: true`, e.g. the TTS plugin) and download
// `downloadUrl`, verifying it against `sha256`.

import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, rmSync, readdirSync, readFileSync,
  writeFileSync, copyFileSync, statSync
} from 'node:fs';
import { join, resolve, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const packagesDir = join(root, 'packages');
const distDir = join(root, 'dist');

const args = process.argv.slice(2);
const argVal = (name) => {
  const i = args.indexOf(name);
  return i !== -1 && args[i + 1] ? args[i + 1] : null;
};
const onlyPlugin = argVal('--plugin');
const registryOnly = args.includes('--registry-only');
const repoSlug = argVal('--repo') || process.env.PLUGINS_REPO || 'Rehan30g/nnzrp-plugins';
const baseUrl = (argVal('--base-url') || process.env.PAGES_BASE_URL || 'https://rehan30g.github.io/nnzrp-plugins')
  .replace(/\/+$/, '');

const require = createRequire(import.meta.url);
let AdmZip;
try {
  AdmZip = require('adm-zip');
} catch {
  console.error('[build] "adm-zip" is not installed. Run:  npm install');
  process.exit(1);
}

const EXCLUDE_DIRS = new Set(['node_modules', '.git']);
const REQUIRED = ['id', 'name', 'version'];
const ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const PERMISSIONS = new Set(['network', 'storage', 'child_process', 'fs-read', 'fs-write']);

function readManifest(pkgDir) {
  const p = join(pkgDir, 'plugin.json');
  if (!existsSync(p)) return null;
  let m;
  try {
    m = JSON.parse(readFileSync(p, 'utf-8'));
  } catch (e) {
    throw new Error(`plugin.json is not valid JSON in ${pkgDir}: ${e.message}`);
  }
  for (const k of REQUIRED) {
    if (!m[k] || typeof m[k] !== 'string') throw new Error(`plugin.json in ${pkgDir} is missing a valid "${k}"`);
  }
  if (!ID_RE.test(m.id)) throw new Error(`plugin.json "id" is invalid (reverse-DNS, no "/" "\\" ".."): ${m.id}`);
  if (m.engineApi && String(m.engineApi).split('.')[0] !== '1') {
    throw new Error(`plugin.json "engineApi" must be major version 1, got: ${m.engineApi}`);
  }
  if (m.permissions !== undefined) {
    if (!Array.isArray(m.permissions)) throw new Error(`plugin.json "permissions" must be an array in ${pkgDir}`);
    for (const perm of m.permissions) {
      if (!PERMISSIONS.has(perm)) throw new Error(`plugin.json "permissions" has an unknown entry: ${perm}`);
    }
  }
  return m;
}

function zipPackage(pkgDir, outFile) {
  const zip = new AdmZip();
  const walk = (dir, rel) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (EXCLUDE_DIRS.has(entry.name)) continue;
        walk(join(dir, entry.name), rel ? `${rel}/${entry.name}` : entry.name);
      } else if (entry.isFile()) {
        if (entry.name.endsWith('.nnzplugin')) continue;
        zip.addLocalFile(join(dir, entry.name), rel, entry.name);
      }
    }
  };
  walk(pkgDir, '');
  if (!zip.getEntries().length) throw new Error(`no files to package in ${pkgDir}`);
  zip.writeZip(outFile);
}

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

function renderIndexHtml(reg) {
  const rows = reg.plugins.map((p) => `
    <li>
      <div class="head">
        <strong>${escapeHtml(p.name)}</strong>
        <code>${escapeHtml(p.id)}</code>
        <span class="ver">v${escapeHtml(p.version)}</span>
        ${p.externalSetup ? '<span class="badge">needs external setup</span>' : ''}
        ${p.hasBackend ? '<span class="badge b2">has backend</span>' : ''}
      </div>
      <p>${escapeHtml(p.description)}</p>
      ${p.setupSummary ? `<p class="setup">${escapeHtml(p.setupSummary)}</p>` : ''}
      <div class="links">
        <a href="${escapeHtml(p.downloadUrl)}">.nnzplugin</a>
        ${p.readmeUrl ? `<a href="${escapeHtml(p.readmeUrl)}">README / setup</a>` : ''}
        <a href="${escapeHtml(p.homepage)}">source</a>
      </div>
    </li>`).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>NnzRP Plugins</title>
<style>
  body{font:15px/1.6 system-ui,-apple-system,sans-serif;max-width:760px;margin:2.5rem auto;padding:0 1rem;color:#1e293b;background:#fff}
  h1{margin:0 0 .25rem}
  a{color:#4f46e5}
  code{background:#f1f5f9;padding:.12em .4em;border-radius:5px;font-size:.82em}
  ul{padding:0}
  li{list-style:none;border:1px solid #e2e8f0;border-radius:12px;padding:1rem 1.15rem;margin:.9rem 0}
  .head{display:flex;align-items:center;gap:.55rem;flex-wrap:wrap}
  .ver{color:#64748b;font-size:.85rem}
  .badge{background:#fee2e2;color:#b91c1c;font-size:.7rem;padding:.12em .6em;border-radius:999px}
  .badge.b2{background:#e0e7ff;color:#4338ca}
  .setup{background:#fff7ed;border:1px solid #fed7aa;border-radius:8px;padding:.5rem .7rem;font-size:.9rem;color:#9a3412}
  .links{display:flex;gap:1.1rem;font-size:.9rem;margin-top:.4rem}
  p{margin:.5rem 0}
</style></head><body>
<h1>NnzRP Plugins</h1>
<p>Machine feed: <a href="registry.json">registry.json</a> — consumed by the Discover feature in the NnzRP app.
Generated ${escapeHtml(reg.generatedAt)}.</p>
<ul>${rows}</ul>
</body></html>`;
}

// --- run ----------------------------------------------------------------
let pkgDirs = readdirSync(packagesDir, { withFileTypes: true })
  .filter((d) => d.isDirectory() && !d.name.startsWith('_'))
  .map((d) => d.name)
  .sort();
if (onlyPlugin) pkgDirs = pkgDirs.filter((n) => n === onlyPlugin);
if (!pkgDirs.length) {
  console.error(onlyPlugin ? `[build] no package named "${onlyPlugin}"` : '[build] no packages found in packages/');
  process.exit(1);
}

rmSync(distDir, { recursive: true, force: true });
mkdirSync(join(distDir, 'plugins'), { recursive: true });

const entries = [];
for (const name of pkgDirs) {
  const pkgDir = join(packagesDir, name);
  const m = readManifest(pkgDir);
  if (!m) {
    console.warn(`[build] skipping ${name}/ (no plugin.json)`);
    continue;
  }

  const outDir = join(distDir, 'plugins', m.id);
  mkdirSync(outDir, { recursive: true });

  const pkgFileName = `${name}-${m.version}.nnzplugin`;
  const pkgFile = join(outDir, pkgFileName);
  if (!registryOnly) zipPackage(pkgDir, pkgFile);

  let readmeUrl = null;
  if (existsSync(join(pkgDir, 'README.md'))) {
    copyFileSync(join(pkgDir, 'README.md'), join(outDir, 'README.md'));
    readmeUrl = `${baseUrl}/plugins/${m.id}/README.md`;
  }

  let iconUrl = null;
  if (m.icon && existsSync(join(pkgDir, m.icon))) {
    const iconName = basename(m.icon);
    copyFileSync(join(pkgDir, m.icon), join(outDir, iconName));
    iconUrl = `${baseUrl}/plugins/${m.id}/${iconName}`;
  }

  const ext = (m.nnzrp && typeof m.nnzrp === 'object') ? m.nnzrp : {};
  const stat = existsSync(pkgFile) ? statSync(pkgFile) : null;

  entries.push({
    id: m.id,
    name: m.name,
    version: m.version,
    description: m.description || '',
    author: m.author || '',
    engineApi: String(m.engineApi || '1.0'),
    permissions: Array.isArray(m.permissions) ? m.permissions : [],
    hasBackend: !!m.backend,
    externalSetup: !!ext.externalSetup,
    setupSummary: typeof ext.setupSummary === 'string' ? ext.setupSummary : '',
    externalProject: typeof ext.externalProject === 'string' ? ext.externalProject : null,
    tags: Array.isArray(ext.tags) ? ext.tags : [],
    minAppVersion: m.minAppVersion || null,
    iconUrl,
    readmeUrl,
    downloadUrl: `${baseUrl}/plugins/${m.id}/${pkgFileName}`,
    sha256: stat ? sha256(pkgFile) : null,
    sizeBytes: stat ? stat.size : null,
    homepage: `https://github.com/${repoSlug}/tree/main/packages/${name}`,
    updatedAt: new Date().toISOString()
  });

  console.log(`[build] ${m.id}@${m.version}${registryOnly ? '  (registry only)' : `  ->  plugins/${m.id}/${pkgFileName}`}`);
}

const registry = {
  schema: 1,
  generatedAt: new Date().toISOString(),
  baseUrl,
  plugins: entries.sort((a, b) => a.name.localeCompare(b.name))
};

writeFileSync(join(distDir, 'registry.json'), JSON.stringify(registry, null, 2) + '\n');
writeFileSync(join(distDir, 'index.html'), renderIndexHtml(registry));

console.log(`[build] registry.json: ${entries.length} plugin`);
console.log(`[build] output dir   : ${distDir}`);
console.log(`[build] base url      : ${baseUrl}`);
