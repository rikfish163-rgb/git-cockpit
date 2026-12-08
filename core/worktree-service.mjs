import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { invalidateRepoContext, normalizeSafePath, probeGitCapabilities, resolveRepoContext, runGit, withRepoMutex } from './git-runner.mjs';
import { copyRegularFileWithinRoot } from './fs-safe.mjs';
import { getRemoteTrackingBranchName } from './forge-service.mjs';
import { parseWorktrees } from './git-parsers.mjs';
import { slugifyBranchName } from './commit-draft.mjs';

const IGNORE_SCAN_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', 'target', '.venv', 'venv',
  '__pycache__', '.next', '.nuxt', '.cache', 'vendor', 'coverage',
]);

/**
 * Discover all Git repositories reachable from Antigravity workspace URIs
 * (direct roots + depth-2 nested repos) merged with pinned & recent repos.
 */
export async function discoverRepositories({ workspaceUris = [], pinnedRepos = [], recentRepos = [] } = {}) {
  const candidates = new Set();

  for (const uri of workspaceUris) {
    try {
      const abs = normalizeSafePath(uri);
      candidates.add(abs);
      scanNestedGitDirs(abs, 0, 2, candidates);
    } catch {
      // ignore missing/invalid URI
    }
  }

  for (const p of [...pinnedRepos, ...recentRepos]) {
    if (typeof p === 'string' && p.trim() && existsSync(p)) {
      candidates.add(resolve(p));
    }
  }

  const byRoot = new Map();
  const pinnedSet = new Set(pinnedRepos.map((p) => resolve(p)));
  const workspaceAbsList = workspaceUris
    .map((u) => {
      try { return normalizeSafePath(u); } catch { return ''; }
    })
    .filter(Boolean);

  await Promise.all(
    [...candidates].map(async (dir) => {
      try {
        const ctx = await resolveRepoContext(dir);
        if (byRoot.has(ctx.repoRoot)) return;
        const inWorkspace = workspaceAbsList.some(
          (w) => ctx.repoRoot === w || ctx.repoRoot.startsWith(`${w}/`) || w.startsWith(`${ctx.repoRoot}/`)
        );
        byRoot.set(ctx.repoRoot, {
          path: ctx.repoRoot,
          name: basename(ctx.repoRoot),
          commonGitDir: ctx.commonGitDir,
          isBare: ctx.isBare,
          isWorktree: ctx.gitDir !== ctx.commonGitDir,
          inWorkspace,
          pinned: pinnedSet.has(ctx.repoRoot),
        });
      } catch {
        // Not a git repository
      }
    })
  );

  return [...byRoot.values()].sort((a, b) => {
    if (a.inWorkspace !== b.inWorkspace) return a.inWorkspace ? -1 : 1;
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

function scanNestedGitDirs(dir, depth, maxDepth, out) {
  if (depth >= maxDepth) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (IGNORE_SCAN_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
    const child = join(dir, entry.name);
    if (existsSync(join(child, '.git'))) {
      out.add(child);
    } else if (depth + 1 < maxDepth) {
      scanNestedGitDirs(child, depth + 1, maxDepth, out);
    }
  }
}

export async function listWorktrees(repoOrCtx) {
  const ctx = typeof repoOrCtx === 'string' ? await resolveRepoContext(repoOrCtx) : repoOrCtx;
  const caps = await probeGitCapabilities();
  const args = caps.supportsWorktreeZ
    ? ['worktree', 'list', '--porcelain', '-z']
    : ['worktree', 'list', '--porcelain'];
  const { stdout } = await runGit(ctx, args, { allowExitCodes: [0] });
  const items = parseWorktrees(stdout, caps.supportsWorktreeZ);
  return items.map((wt) => ({
    ...wt,
    isCurrent: resolve(wt.path) === resolve(ctx.repoRoot),
    name: basename(wt.path),
  }));
}

export function computeWorktreePath(repoRoot, branchName, locationMode = 'sibling') {
  const absRepo = resolve(repoRoot);
  const repoName = basename(absRepo);
  const safeSlug = branchName
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '') || `wt-${Date.now()}`;

  if (locationMode === 'inside') {
    return join(absRepo, '.worktrees', safeSlug);
  }
  if (locationMode === 'global') {
    return join(homedir(), '.gemini', 'antigravity', 'worktrees', repoName, safeSlug);
  }
  // Recommended default: sibling hidden folder `<parent>/.worktrees/<repoName>/<slug>`
  return join(dirname(absRepo), '.worktrees', repoName, safeSlug);
}

/**
 * Orca-style Worktree creation:
 * - Creates branch (or checks out existing local/remote branch) in an isolated directory.
 * - Copies ignored regular files such as `.env` into the new working tree.
 */
export async function createWorktree(repoPath, {
  branch,
  baseRef = 'HEAD',
  existingBranch = false,
  targetPath = '',
  locationMode = 'sibling',
  sharedAssets = ['.env', '.env.local'],
  linkNodeModules = false,
} = {}) {
  const ctx = await resolveRepoContext(repoPath);
  const branchName = existingBranch ? String(branch || '').trim() : slugifyBranchName(branch, 'feat');
  if (!branchName) throw new Error('Branch name is required for creating a worktree');

  const dest = targetPath
    ? resolve(targetPath)
    : computeWorktreePath(ctx.repoRoot, branchName, locationMode);

  if (existsSync(dest)) {
    throw new Error(`Worktree destination already exists: ${dest}`);
  }
  mkdirSync(dirname(dest), { recursive: true });

  return withRepoMutex(ctx.lockKey, async () => {
    const args = ['worktree', 'add'];
    let localBranch = branchName;
    if (existingBranch) {
      const checkLocal = await runGit(ctx, ['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`], {
        allowExitCodes: [0, 1],
      });
      if (checkLocal.exitCode === 0) {
        args.push(dest, branchName);
      } else {
        const remoteRef = `refs/remotes/${branchName}`;
        const checkRemote = await runGit(ctx, ['show-ref', '--verify', '--quiet', remoteRef], {
          allowExitCodes: [0, 1],
        });
        if (checkRemote.exitCode === 0) {
          localBranch = await getRemoteTrackingBranchName(ctx, branchName);
          args.push('--track', '-b', localBranch, dest, remoteRef);
        } else {
          args.push('-b', branchName, dest, branchName);
        }
      }
    } else {
      args.push('-b', branchName, dest, baseRef || 'HEAD');
    }

    await runGit(ctx, args, { write: true, lockHeld: true });
    invalidateRepoContext(dest);

    const linkedAssets = [];
    const assetWarnings = [];
    const assetList = new Set(sharedAssets || []);
    if (linkNodeModules) assetList.add('node_modules');

    for (const rel of assetList) {
      if (typeof rel !== 'string' || !rel || rel.includes('\0')) continue;
      const ignored = await runGit(ctx, ['check-ignore', '-q', '--', `./${rel}`], {
        allowExitCodes: [0, 1, 128],
      });
      if (ignored.exitCode !== 0) continue;
      const tracked = await runGit({ ...ctx, repoRoot: dest }, ['--literal-pathspecs', 'ls-files', '-z', '--', rel]);
      if (tracked.stdout) continue;
      try {
        copyRegularFileWithinRoot(ctx.repoRoot, dest, rel);
        linkedAssets.push({ path: rel, mode: 'copy' });
      } catch (err) {
        // Asset preparation is optional. Report unexpected I/O failures.
        if (err.code && !['ENOENT', 'EEXIST', 'ELOOP', 'ENOTDIR'].includes(err.code)) {
          assetWarnings.push({ path: rel, message: err.message });
        }
      }
    }

    return {
      ok: true,
      path: dest,
      branch: localBranch,
      baseRef: baseRef || 'HEAD',
      linkedAssets,
      assetWarnings,
    };
  });
}

export async function removeWorktree(repoPath, {
  worktreePath,
  deleteBranch = false,
  force = false,
} = {}) {
  const ctx = await resolveRepoContext(repoPath);
  const absTarget = resolve(worktreePath);
  const all = await listWorktrees(ctx);
  const match = all.find((w) => resolve(w.path) === absTarget);
  if (!match) {
    throw new Error(`Worktree not found: ${absTarget}`);
  }
  if (match.isMain) {
    throw new Error('Cannot remove the main repository working tree');
  }

  const args = ['worktree', 'remove'];
  if (force) args.push('--force');
  args.push(absTarget);

  await runGit(ctx, args, { write: true });
  invalidateRepoContext(absTarget);

  let branchDeleted = false;
  let branchDeleteWarning = '';
  if (deleteBranch && match.branch) {
    try {
      await runGit(ctx, ['branch', force ? '-D' : '-d', match.branch], { write: true });
      branchDeleted = true;
    } catch (err) {
      branchDeleteWarning = err.message;
    }
  }

  return {
    ok: true,
    removedPath: absTarget,
    branch: match.branch,
    branchDeleted,
    branchDeleteWarning,
  };
}

export async function pruneWorktrees(repoPath) {
  const ctx = await resolveRepoContext(repoPath);
  const res = await runGit(ctx, ['worktree', 'prune', '-v'], { write: true });
  return { ok: true, output: (res.stdout || res.stderr).trim() };
}
