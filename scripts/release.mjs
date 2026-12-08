import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

const args = process.argv.slice(2);
const skipBuild = args.includes('--no-build');
const skipValidate = args.includes('--no-validate');

const manifest = JSON.parse(readFileSync(join(ROOT, 'plugin.json'), 'utf8'));
const version = manifest.version || '1.0.0';
const repoSlug = 'rikfish163-rgb/git-cockpit';
const releaseDir = join(ROOT, 'release');
const zipName = 'git-cockpit.zip';
const versionedZipName = `git-cockpit-v${version}.zip`;
const zipPath = join(releaseDir, zipName);
const versionedZipPath = join(releaseDir, versionedZipName);

if (!skipBuild) {
  console.log('[release] Building production bundles...');
  execFileSync(process.execPath, [join(ROOT, 'scripts', 'build.mjs')], {
    cwd: ROOT,
    stdio: 'inherit',
  });
}

const stageRoot = mkdtempSync(join(tmpdir(), 'git-cockpit-release-'));
const stageDir = join(stageRoot, 'git-cockpit');

const copyRel = (relPath) => {
  const src = join(ROOT, relPath);
  const dst = join(stageDir, relPath);
  if (!existsSync(src)) throw new Error(`Missing release file: ${src}`);
  mkdirSync(dirname(dst), { recursive: true });
  cpSync(src, dst, { recursive: true });
};

try {
  mkdirSync(stageDir, { recursive: true });
  mkdirSync(releaseDir, { recursive: true });

  // Clean zero-node_modules runtime payload
  for (const rel of [
    'plugin.json',
    'mcp_config.json',
    'README.md',
    'LICENSE',
    'assets/logo.svg',
    'skills/git-cockpit/SKILL.md',
    'sidecars/git_cockpit/sidecar.json',
    'sidecars/git_cockpit/main.mjs',
    'sidecars/git_cockpit/session-launch.mjs',
    'sidecars/git_cockpit/native-protocol.mjs',
    'sidecars/git_cockpit/native-actions.mjs',
    'sidecars/git_cockpit/native-bridge.mjs',
    'sidecars/git_cockpit/dist/index.sidecar.html',
    'sidecars/git_cockpit/dist/native-overlay.iife.js',
    'mcp/server.bundle.mjs',
    'mcp/dist/index.mcp.html',
  ]) {
    copyRel(rel);
  }
  for (const file of readdirSync(join(ROOT, 'core'))) {
    if (file.endsWith('.mjs')) copyRel(join('core', file));
  }

  if (!skipValidate) {
    console.log('[release] Validating staged plugin directory...');
    execFileSync('agy', ['plugin', 'validate', '--strict', stageDir], { stdio: 'inherit' });
  }

  // Create deterministic .zip archive with plugin files at archive root (no node_modules)
  rmSync(zipPath, { force: true });
  rmSync(versionedZipPath, { force: true });
  execFileSync('python3', [
    '-c',
    `
import os, sys, zipfile
src, out = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(out, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
    for root, dirs, files in os.walk(src):
        dirs.sort()
        files.sort()
        for name in files:
            full = os.path.join(root, name)
            rel = os.path.relpath(full, src).replace(os.sep, '/')
            info = zipfile.ZipInfo(rel, date_time=(2026, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = (os.stat(full).st_mode & 0xFFFF) << 16
            with open(full, 'rb') as f:
                zf.writestr(info, f.read())
`,
    stageDir,
    zipPath,
  ], { stdio: 'inherit' });

  cpSync(zipPath, versionedZipPath);

  if (!skipValidate) {
    console.log('[release] Validating release zip archive...');
    execFileSync('agy', ['plugin', 'validate', '--strict', zipPath], { stdio: 'inherit' });
  }

  const sha256 = createHash('sha256').update(readFileSync(zipPath)).digest('hex');
  const sizeKb = (statSync(zipPath).size / 1024).toFixed(1);

  const marketplace = {
    name: 'git-cockpit',
    owner: {
      name: 'rikfish163-rgb',
      url: 'https://github.com/rikfish163-rgb',
    },
    plugins: [
      {
        name: manifest.name,
        displayName: manifest.displayName,
        version,
        description: manifest.description,
        source: {
          source: 'url',
          url: `https://github.com/${repoSlug}/releases/download/v${version}/${zipName}`,
          sha256,
        },
      },
    ],
  };

  const marketplaceJson = `${JSON.stringify(marketplace, null, 2)}\n`;
  writeFileSync(join(ROOT, 'marketplace.json'), marketplaceJson, 'utf8');
  writeFileSync(join(releaseDir, 'marketplace.json'), marketplaceJson, 'utf8');
  writeFileSync(join(releaseDir, 'SHA256SUMS.txt'), `${sha256}  ${zipName}\n${sha256}  ${versionedZipName}\n`, 'utf8');

  console.log(`[release] Ready:`);
  console.log(`  - Archive          : release/${zipName} (${sizeKb} KB)`);
  console.log(`  - Versioned Archive: release/${versionedZipName}`);
  console.log(`  - SHA-256          : ${sha256}`);
  console.log(`  - Marketplace      : marketplace.json`);
} finally {
  rmSync(stageRoot, { recursive: true, force: true });
}
