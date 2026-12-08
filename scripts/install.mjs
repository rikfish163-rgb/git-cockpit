import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

const args = process.argv.slice(2);
const skipBuild = args.includes('--no-build');
const skipValidate = args.includes('--no-validate');
const targetArgIdx = args.indexOf('--target');
const targetDir = targetArgIdx >= 0 && args[targetArgIdx + 1]
  ? resolve(args[targetArgIdx + 1])
  : join(homedir(), '.gemini', 'config', 'plugins', 'git-cockpit');

const requiredArtifacts = [
  join(ROOT, 'sidecars', 'git_cockpit', 'dist', 'index.sidecar.html'),
  join(ROOT, 'sidecars', 'git_cockpit', 'dist', 'native-overlay.iife.js'),
  join(ROOT, 'mcp', 'dist', 'index.mcp.html'),
  join(ROOT, 'mcp', 'server.bundle.mjs'),
];

if (!skipBuild || requiredArtifacts.some((p) => !existsSync(p))) {
  console.log('[install] Building artifacts...');
  execFileSync(process.execPath, [join(ROOT, 'scripts', 'build.mjs')], {
    cwd: ROOT,
    stdio: 'inherit',
  });
}

const pluginsRoot = dirname(targetDir);
mkdirSync(pluginsRoot, { recursive: true });

const stageDir = join(pluginsRoot, `.git-cockpit-stage-${process.pid}-${Date.now()}`);
const backupDir = join(pluginsRoot, `.git-cockpit-backup-${process.pid}-${Date.now()}`);

const copyRel = (relPath) => {
  const src = join(ROOT, relPath);
  const dst = join(stageDir, relPath);
  if (!existsSync(src)) throw new Error(`Missing source file: ${src}`);
  mkdirSync(dirname(dst), { recursive: true });
  cpSync(src, dst, { recursive: true });
};

try {
  mkdirSync(stageDir, { recursive: true });

  // Copy strictly clean, zero-node_modules runtime plugin payload
  copyRel('plugin.json');
  copyRel('mcp_config.json');
  copyRel('README.md');
  copyRel('LICENSE');
  copyRel('assets/logo.svg');
  copyRel('skills/git-cockpit/SKILL.md');
  copyRel('sidecars/git_cockpit/sidecar.json');
  copyRel('sidecars/git_cockpit/main.mjs');
  copyRel('sidecars/git_cockpit/session-launch.mjs');
  copyRel('sidecars/git_cockpit/native-protocol.mjs');
  copyRel('sidecars/git_cockpit/native-actions.mjs');
  copyRel('sidecars/git_cockpit/native-bridge.mjs');
  copyRel('sidecars/git_cockpit/dist/index.sidecar.html');
  copyRel('sidecars/git_cockpit/dist/native-overlay.iife.js');
  copyRel('mcp/server.bundle.mjs');
  copyRel('mcp/dist/index.mcp.html');

  for (const file of readdirSync(join(ROOT, 'core'))) {
    if (file.endsWith('.mjs')) {
      copyRel(join('core', file));
    }
  }

  // Atomic swap into ~/.gemini/config/plugins/git-cockpit
  const hadExisting = existsSync(targetDir);
  if (hadExisting) {
    renameSync(targetDir, backupDir);
  }
  try {
    renameSync(stageDir, targetDir);
  } catch (err) {
    if (hadExisting && existsSync(backupDir) && !existsSync(targetDir)) {
      renameSync(backupDir, targetDir);
    }
    throw err;
  }
  if (existsSync(backupDir)) {
    rmSync(backupDir, { recursive: true, force: true });
  }
  console.log(`[install] Installed clean runtime bundle to ${targetDir}`);
} catch (err) {
  if (existsSync(stageDir)) rmSync(stageDir, { recursive: true, force: true });
  throw err;
}

if (!skipValidate) {
  console.log('[install] Running strict Antigravity plugin validation...');
  execFileSync('agy', ['plugin', 'validate', '--strict', targetDir], {
    stdio: 'inherit',
  });
}
