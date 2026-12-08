import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import {
  detectGitOperationState,
  invalidateRepoContext,
  probeGitCapabilities,
  resolveRepoContext,
  runExternalTool,
  runGit,
  withRepoMutex,
} from './git-runner.mjs';
import {
  FIELD_SEP,
  RECORD_SEP,
  parseCommitGraph,
  parseRefs,
  parseStashes,
  parseStatusV2Z,
  parseWorktrees,
} from './git-parsers.mjs';
import {
  DiffLruCache,
  buildHunkPatch,
  buildUntrackedFileDiff,
  detectBinaryBuffer,
  parseUnifiedDiff,
} from './diff-engine.mjs';
import { generateCommitAndPrDraft, slugifyBranchName } from './commit-draft.mjs';
import {
  DEFAULT_BRANCH_CANDIDATES,
  createPullRequest,
  detectDefaultBranch,
  findOpenGitHubPullRequest,
  getRemoteTrackingBranchName,
  getRepoRemoteNames,
  getRepoRemotes,
  invalidateForgeCache,
  primaryRemoteName,
  probeForgeClis,
  readRemoteHeadBranch,
} from './forge-service.mjs';
import { readBoundedFileWithinRoot } from './fs-safe.mjs';
import { atomicWriteJson, resolveDataDir } from './settings-store.mjs';

const STATUS_ARGS = ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all'];
const DIFF_OPTIONS = ['--unified=3', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/'];
const SUMMARY_DETAIL_BUDGET = 12 * 1024;
const PREVIEW_DIFF_BYTES = 256 * 1024;
const FULL_DIFF_BYTES = 2 * 1024 * 1024;
const FULL_DIFF_LINES = 24_000;
const UNTRACKED_STATS_FILE_LIMIT = 50;
const UNTRACKED_STATS_FILE_BYTES = 64 * 1024;
const summaryCache = new Map();

const SNAPSHOT_TTL_MS = 1200;
const snapshotCache = new Map(); // repoRoot -> { at, data }
const activeSnapshots = new Map();
const diffCache = new DiffLruCache(160);

const REF_FORMAT = [
  '%(refname)',
  '%(refname:short)',
  '%(objectname:short)',
  '%(upstream:short)',
  '%(upstream:track)',
  '%(HEAD)',
  '%(committerdate:unix)',
  '%(authorname)',
  '%(subject)',
].join(FIELD_SEP) + RECORD_SEP;

const REF_FORMAT_WITH_WT = [
  '%(refname)',
  '%(refname:short)',
  '%(objectname:short)',
  '%(upstream:short)',
  '%(upstream:track)',
  '%(HEAD)',
  '%(committerdate:unix)',
  '%(authorname)',
  '%(subject)',
  '%(worktreepath)',
].join(FIELD_SEP) + RECORD_SEP;

const LOG_FORMAT = [
  '%H',
  '%h',
  '%P',
  '%ct',
  '%an',
  '%ae',
  '%s',
  '%D',
].join(FIELD_SEP) + RECORD_SEP;

const STASH_FORMAT = ['%gd', '%h', '%ct', '%gs'].join(FIELD_SEP) + RECORD_SEP;

export function invalidateRepoSnapshot(repoRoot) {
  if (!repoRoot) {
    snapshotCache.clear();
    summaryCache.clear();
    diffCache.invalidatePrefix('');
    return;
  }
  const abs = resolve(repoRoot);
  snapshotCache.delete(abs);
  summaryCache.delete(abs);
  diffCache.invalidatePrefix(`${abs}::`);
}

async function inferSummaryDefaultBranch(ctx, head, trees, remoteName) {
  const remoteHead = await readRemoteHeadBranch(ctx, remoteName);
  if (remoteHead) return remoteHead;
  const readGitMetadata = (path, maxBytes) => {
    try {
      return readBoundedFileWithinRoot(ctx.commonGitDir, path, maxBytes).buffer.toString('utf8');
    } catch (err) {
      if (['ENOENT', 'ENOTDIR', 'ELOOP', 'ENOSYS'].includes(err.code)) return '';
      throw err;
    }
  };
  const checkedOut = new Set(trees.map((tree) => tree.branch));
  let packed;
  for (const candidate of DEFAULT_BRANCH_CANDIDATES) {
    if (checkedOut.has(candidate) || existsSync(join(ctx.commonGitDir, 'refs', 'heads', candidate)) ||
        existsSync(join(ctx.commonGitDir, 'refs', 'remotes', remoteName, candidate))) return candidate;
    packed ??= readGitMetadata('packed-refs', 512 * 1024);
    if (packed.includes(` refs/heads/${candidate}\n`) || packed.includes(` refs/remotes/${remoteName}/${candidate}\n`)) {
      return candidate;
    }
  }
  const commonHead = readGitMetadata('HEAD', 4096).trim();
  const localPrefix = 'ref: refs/heads/';
  if (commonHead.startsWith(localPrefix)) return commonHead.slice(localPrefix.length);
  return trees.find((tree) => tree.branch)?.branch || head || 'main';
}

function countUntrackedLines(root, untracked) {
  let additions = 0;
  for (const { path } of untracked.slice(0, UNTRACKED_STATS_FILE_LIMIT)) {
    if (path.endsWith('/')) continue;
    let file;
    try {
      file = readBoundedFileWithinRoot(root, path, UNTRACKED_STATS_FILE_BYTES);
    } catch {
      // A status entry may be a symlink or disappear before the read.
      continue;
    }
    const { buffer, truncated } = file;
    if (truncated || !buffer.length || detectBinaryBuffer(buffer)) continue;
    for (const byte of buffer) {
      if (byte === 10) additions++;
    }
    if (buffer.at(-1) !== 10) additions++;
  }
  return additions;
}

async function collectDiffStats(ctx, status, defaultBranch, remoteName, remoteRefs) {
  const hasRef = async (ref) => {
    const result = await runGit(ctx, ['rev-parse', '--verify', '--quiet', ref], { allowExitCodes: [0, 1, 128] });
    return result.exitCode === 0;
  };
  let compareRef = status.upstream;
  let revision = compareRef;
  if (!compareRef) {
    const remoteBranch = `${remoteName}/${defaultBranch}`;
    const remoteRef = `refs/remotes/${remoteBranch}`;
    const hasRemoteBranch = remoteRefs
      ? remoteRefs.some((ref) => ref.fullRef === remoteRef)
      : await hasRef(remoteRef);
    if (hasRemoteBranch) {
      compareRef = remoteBranch;
      revision = remoteRef;
    } else if (ctx.isBare ? await hasRef('HEAD') : !status.unborn) {
      compareRef = revision = 'HEAD';
    }
  }
  if (ctx.isBare) return { additions: 0, deletions: 0, compareRef };

  const trackedDiff = revision ? runGit(ctx, ['diff', '--numstat', '--no-ext-diff', '--end-of-options', revision, '--'], {
    allowExitCodes: [0, 1, 128],
    maxStdoutBytes: FULL_DIFF_BYTES,
  }) : { stdout: '' };
  // Let the Git process start before reading the untracked files synchronously.
  const [{ stdout }, untrackedLines] = await Promise.all([
    trackedDiff,
    status.untracked.length ? setImmediate().then(() => countUntrackedLines(ctx.repoRoot, status.untracked)) : 0,
  ]);
  let additions = untrackedLines;
  let deletions = 0;
  // Require complete numeric records, skipping binary rows and a partial final row at the byte limit.
  for (const match of stdout.matchAll(/^(\d+)\t(\d+)\t[^\n]*\n/gm)) {
    additions += Number(match[1]);
    deletions += Number(match[2]);
  }
  return { additions, deletions, compareRef };
}

export async function getRepoSummary(repoPath, { force = false } = {}) {
  const started = Date.now();
  const ctx = await resolveRepoContext(repoPath);
  const cached = summaryCache.get(ctx.repoRoot);
  if (!force && cached && started - cached.capturedAt < SNAPSHOT_TTL_MS) return cached;

  const { supportsWorktreeZ } = await probeGitCapabilities();
  const worktreeArgs = ['worktree', 'list', '--porcelain'];
  if (supportsWorktreeZ) worktreeArgs.push('-z');
  const [{ stdout: rawStatus }, { stdout: rawWorktrees }, operation, remoteNames] = await Promise.all([
    ctx.isBare ? { stdout: '' } : runGit(ctx, STATUS_ARGS),
    runGit(ctx, worktreeArgs),
    detectGitOperationState(ctx.gitDir),
    getRepoRemoteNames(ctx),
  ]);
  const fullStatus = parseStatusV2Z(rawStatus);
  const { files, staged, unstaged, untracked, conflicted, counts, ...branchStatus } = fullStatus;
  const trees = parseWorktrees(rawWorktrees, supportsWorktreeZ);
  const remoteName = primaryRemoteName(remoteNames) || 'origin';
  const defaultBranch = await inferSummaryDefaultBranch(ctx, branchStatus.head, trees, remoteName);

  const groups = { files, staged, unstaged, untracked, conflicted };
  const status = { ...branchStatus, counts, files: [], staged: [], unstaged: [], untracked: [], conflicted: [], truncated: false };
  const payload = {
    repoRoot: ctx.repoRoot, repoName: basename(ctx.repoRoot), isBare: ctx.isBare,
    isWorktree: ctx.gitDir !== ctx.commonGitDir, defaultBranch, status, operation, worktrees: [],
    diffStats: await collectDiffStats(ctx, fullStatus, defaultBranch, remoteName),
    counts: { ...counts, worktrees: trees.length },
  };

  // Leave room for Git metadata even when paths require substantial JSON escaping.
  const bytes = () => Buffer.byteLength(JSON.stringify(payload));
  if (bytes() > 28 * 1024) {
    for (const field of ['head', 'upstream']) status[field] = status[field].slice(0, 256);
    status.truncated = true;
    payload.defaultBranch = defaultBranch.slice(0, 256);
  }
  const budget = Math.floor(Math.min(SUMMARY_DETAIL_BUDGET, Math.max(0, 30 * 1024 - bytes())) / 6);
  const sample = (items) => {
    let remaining = budget;
    const result = [];
    for (const item of items) {
      const itemBytes = Buffer.byteLength(JSON.stringify(item)) + 1;
      if (itemBytes > remaining) continue;
      remaining -= itemBytes;
      result.push(item);
      if (remaining < 32) break;
    }
    return result;
  };
  for (const [key, entries] of Object.entries(groups)) {
    status[key] = sample(entries);
    status.truncated ||= status[key].length !== entries.length;
  }
  payload.worktrees = sample(trees.map((tree) => ({
    ...tree, isCurrent: resolve(tree.path) === ctx.repoRoot, name: basename(tree.path),
  })));

  const etag = createHash('sha256').update(rawStatus).update('\0').update(rawWorktrees)
    .update('\0').update(JSON.stringify(payload)).digest('hex').slice(0, 24);
  const summary = { ...payload, etag, summaryMs: Date.now() - started, capturedAt: Date.now() };
  summaryCache.set(ctx.repoRoot, summary);
  return summary;
}

/**
 * Tier-1 Ultra-Fast Parallel Repo Snapshot (< 30ms typical):
 * Runs independent read-only Git commands concurrently with --no-optional-locks,
 * then captures diff statistics and computes a deterministic SHA-256 ETag.
 */
export function getRepoSnapshot(repoPath, options) {
  const key = resolve(repoPath);
  let active = activeSnapshots.get(key);
  if (!active) {
    active = new Set();
    activeSnapshots.set(key, active);
  }
  const pending = captureRepoSnapshot(repoPath, options).finally(() => {
    active.delete(pending);
    if (!active.size) activeSnapshots.delete(key);
  });
  active.add(pending);
  return pending;
}

export async function waitForRepoSnapshots(repoRoot) {
  await Promise.allSettled(activeSnapshots.get(repoRoot) ?? []);
}

async function captureRepoSnapshot(repoPath, { force = false, commitLimit = 60, customForges = [] } = {}) {
  const ctx = await resolveRepoContext(repoPath);
  const cached = snapshotCache.get(ctx.repoRoot);
  if (!force && cached && Date.now() - cached.at < SNAPSHOT_TTL_MS) {
    return { ...cached.data, fromCache: true };
  }

  const started = Date.now();
  const caps = await probeGitCapabilities();

  const refFmt = caps.supportsForEachRefWorktreePath ? REF_FORMAT_WITH_WT : REF_FORMAT;
  const wtArgs = caps.supportsWorktreeZ
    ? ['worktree', 'list', '--porcelain', '-z']
    : ['worktree', 'list', '--porcelain'];

  // Wave 1: all independent plumbing calls in parallel
  const [statusRes, refsRes, wtRes, logRes, stashRes, remotesData] = await Promise.all([
    ctx.isBare
      ? Promise.resolve({ stdout: '' })
      : runGit(ctx, STATUS_ARGS),
    runGit(ctx, ['for-each-ref', '--sort=-committerdate', `--format=${refFmt}`, 'refs/heads', 'refs/remotes', 'refs/tags', 'refs/cockpit/checkpoints'], {
      allowExitCodes: [0],
    }),
    runGit(ctx, wtArgs, { allowExitCodes: [0] }),
    runGit(ctx, ['log', `-n`, String(Math.min(200, Math.max(10, commitLimit))), '--topo-order', '--parents', `--format=${LOG_FORMAT}`], {
      allowExitCodes: [0, 128], // 128 on unborn repository with 0 commits
    }),
    runGit(ctx, ['stash', 'list', `--format=${STASH_FORMAT}`], { allowExitCodes: [0] }),
    getRepoRemotes(ctx.repoRoot, customForges).catch(() => ({ remotes: [], primary: null })),
  ]);

  const status = parseStatusV2Z(statusRes.stdout);
  const refs = parseRefs(refsRes.stdout);
  const remoteName = remotesData.primary?.name || '';
  const defaultBranch = await inferDefaultBranchFromRefs(ctx, refs.local, refs.remote, remoteName || 'origin');
  const diffStats = collectDiffStats(ctx, status, defaultBranch, remoteName || 'origin', refs.remote);
  const worktrees = parseWorktrees(wtRes.stdout, caps.supportsWorktreeZ).map((wt) => ({
    ...wt,
    isCurrent: resolve(wt.path) === resolve(ctx.repoRoot),
    name: basename(wt.path),
  }));
  const commits = logRes.exitCode === 0 ? parseCommitGraph(logRes.stdout) : [];
  const stashes = parseStashes(stashRes.stdout);
  const operation = detectGitOperationState(ctx.gitDir);

  // Backfill worktreePath on local branches if older git lacked %(worktreepath)
  if (!caps.supportsForEachRefWorktreePath) {
    const wtByBranch = new Map(worktrees.filter((w) => w.branch).map((w) => [w.branch, w.path]));
    for (const b of refs.local) {
      if (wtByBranch.has(b.name)) b.worktreePath = wtByBranch.get(b.name);
    }
  }

  // Count conflict markers in conflicted files (tiny fast read)
  if (status.conflicted.length > 0) {
    for (const cf of status.conflicted) {
      cf.markerCount = countConflictMarkers(ctx.repoRoot, cf.path);
    }
  }

  const corePayload = {
    repoRoot: ctx.repoRoot,
    repoName: basename(ctx.repoRoot),
    gitDir: ctx.gitDir,
    commonGitDir: ctx.commonGitDir,
    isBare: ctx.isBare,
    isShallow: ctx.isShallow,
    isWorktree: ctx.gitDir !== ctx.commonGitDir,
    gitVersion: caps.versionString,
    defaultBranch,
    remote: remotesData.primary?.parsed || null,
    remoteName,
    status,
    diffStats: await diffStats,
    operation,
    branches: {
      local: refs.local,
      remote: refs.remote,
    },
    tags: refs.tags.slice(0, 50),
    checkpoints: refs.checkpoints,
    worktrees,
    stashes,
    commits,
  };

  const etag = createHash('sha256')
    .update(JSON.stringify(corePayload))
    .digest('hex')
    .slice(0, 24);

  const snapshot = {
    ...corePayload,
    etag,
    snapshotMs: Date.now() - started,
    capturedAt: Date.now(),
    fromCache: false,
  };

  snapshotCache.set(ctx.repoRoot, { at: Date.now(), data: snapshot });
  return snapshot;
}

async function inferDefaultBranchFromRefs(ctx, local, remote, remoteName) {
  const remoteHead = await readRemoteHeadBranch(ctx, remoteName);
  if (remoteHead) return remoteHead;
  const refs = new Set([...local, ...remote].map(({ fullRef }) => fullRef));
  for (const candidate of DEFAULT_BRANCH_CANDIDATES) {
    if (refs.has(`refs/heads/${candidate}`) || refs.has(`refs/remotes/${remoteName}/${candidate}`)) return candidate;
  }
  return local[0]?.name || 'main';
}

function countConflictMarkers(root, path) {
  try {
    const { buffer, truncated } = readBoundedFileWithinRoot(root, path, FULL_DIFF_BYTES);
    if (truncated) return 0;
    const text = buffer.toString('utf8');
    const matches = text.match(/^<<<<<<< /gm);
    return matches ? matches.length : 0;
  } catch {
    return 0;
  }
}

/**
 * Retrieve structured diff with LRU caching and binary/size guardrails.
 * Supports modes: 'working' | 'staged' | 'untracked' | 'commit' | 'branch'
 */
export async function getRepoDiff(repoPath, {
  mode = 'working',
  filePath = '',
  commitHash = '',
  baseRef = '',
  full = false,
  signal,
} = {}) {
  signal?.throwIfAborted();
  const ctx = await resolveRepoContext(repoPath);
  signal?.throwIfAborted();
  validateRelativeFilePath(filePath);
  const maxBytes = full ? FULL_DIFF_BYTES : PREVIEW_DIFF_BYTES;

  if (mode === 'untracked') {
    if (!filePath) throw new Error('filePath is required for untracked diff');
    const { buffer, truncated, size } = readBoundedFileWithinRoot(ctx.repoRoot, filePath, maxBytes);
    const hardMaxLines = full ? FULL_DIFF_LINES : undefined;
    return { ...buildUntrackedFileDiff(filePath, buffer, { full, hardMaxLines, truncated, size }), fromCache: false };
  }

  let cacheKey = '';
  let args = [];

  if (mode === 'commit') {
    if (!commitHash || !/^[0-9a-f]{4,40}$/i.test(commitHash)) {
      throw new Error('Invalid commit hash');
    }
    cacheKey = `${ctx.repoRoot}::commit::${commitHash}::${filePath}::${full}`;
    const hit = diffCache.get(cacheKey);
    if (hit) return { ...hit, fromCache: true };
    args = ['show', '--format=', ...DIFF_OPTIONS, commitHash];
    if (filePath) args.push('--', filePath);
  } else if (mode === 'branch') {
    let remoteName;
    let base = baseRef;
    if (!base) {
      remoteName = primaryRemoteName(await getRepoRemoteNames(ctx)) || 'origin';
      base = await detectDefaultBranch(ctx, remoteName);
    }
    const baseCheck = await runGit(ctx, ['rev-parse', '--verify', '--quiet', '--end-of-options', base], {
      allowExitCodes: [0, 1, 128], signal,
    });
    if (baseCheck.exitCode !== 0 && !base.startsWith('refs/')) {
      remoteName ||= primaryRemoteName(await getRepoRemoteNames(ctx)) || 'origin';
      const remoteBase = `refs/remotes/${remoteName}/${base}`;
      const remoteCheck = await runGit(ctx, ['show-ref', '--verify', '--quiet', remoteBase], {
        allowExitCodes: [0, 1, 128], signal,
      });
      if (remoteCheck.exitCode === 0) base = remoteBase;
    }
    const revision = baseRef && !ctx.isBare ? base : `${base}...HEAD`;
    args = ['diff', ...DIFF_OPTIONS, '--end-of-options', revision, '--'];
    if (filePath) args.push(filePath);
  } else if (mode === 'staged') {
    args = ['diff', '--cached', ...DIFF_OPTIONS];
    if (filePath) args.push('--', filePath);
  } else {
    args = ['diff', ...DIFF_OPTIONS];
    if (filePath) args.push('--', filePath);
  }

  if (filePath) args.unshift('--literal-pathspecs');
  const res = await runGit(ctx, args, { allowExitCodes: [0, 1], maxStdoutBytes: maxBytes, signal });
  const lastNewline = res.stdout.lastIndexOf('\n');
  const raw = res.truncated ? res.stdout.slice(0, lastNewline + 1) : res.stdout;
  const parsed = parseUnifiedDiff(raw, { full, hardMaxLines: full ? FULL_DIFF_LINES : undefined });
  if (res.truncated) {
    parsed.truncated = true;
    if (parsed.files.length) parsed.files.at(-1).truncated = true;
  }
  if (cacheKey && !parsed.truncated) diffCache.set(cacheKey, parsed);
  return { ...parsed, fromCache: false };
}

function validateRelativeFilePath(filePath) {
  if (!filePath) return;
  if (typeof filePath !== 'string' || filePath.includes('\0')) {
    throw new Error('Invalid file path');
  }
}

function assertWithinRepo(repoRoot, absPath) {
  const root = resolve(repoRoot);
  const target = resolve(absPath);
  if (target !== root && !target.startsWith(`${root}/`) && !target.startsWith(`${root}\\`)) {
    throw new Error('File path escapes repository root');
  }
}

// ---------------------------------------------------------------------------
// Staging, Hunk Operations & Discard
// ---------------------------------------------------------------------------

export async function stageFiles(repoPath, paths = []) {
  const ctx = await resolveRepoContext(repoPath);
  if (!paths || paths.length === 0) {
    await runGit(ctx, ['add', '-A'], { write: true });
  } else {
    await runGit(ctx, ['add', '--', ...paths], { write: true });
  }
  invalidateRepoSnapshot(ctx.repoRoot);
  return { ok: true };
}

export async function unstageFiles(repoPath, paths = []) {
  const ctx = await resolveRepoContext(repoPath);
  // Check unborn repo (no HEAD)
  const headCheck = await runGit(ctx, ['rev-parse', '--verify', 'HEAD'], { allowExitCodes: [0, 128] });
  if (headCheck.exitCode !== 0) {
    if (!paths || paths.length === 0) {
      await runGit(ctx, ['rm', '-r', '--cached', '--ignore-unmatch', '.'], { write: true });
    } else {
      await runGit(ctx, ['rm', '--cached', '--ignore-unmatch', '--', ...paths], { write: true });
    }
  } else {
    const caps = await probeGitCapabilities();
    if (caps.supportsRestore) {
      const args = ['restore', '--staged'];
      args.push(...(paths.length ? ['--', ...paths] : ['.']));
      await runGit(ctx, args, { write: true });
    } else {
      const args = ['reset', 'HEAD'];
      if (paths.length) args.push('--', ...paths);
      await runGit(ctx, args, { write: true });
    }
  }
  invalidateRepoSnapshot(ctx.repoRoot);
  return { ok: true };
}

export async function applyHunkAction(repoPath, {
  filePath, mode = 'working', hunkIndex = 0, expectedHunkId, requireHunkId = false, action = 'stage',
}) {
  const ctx = await resolveRepoContext(repoPath);
  return withRepoMutex(ctx.lockKey, async () => {
    const diff = await getRepoDiff(ctx.repoRoot, { mode, filePath, full: true });
    const fileDiff = diff.files[0];
    if (expectedHunkId !== undefined || requireHunkId) {
      hunkIndex = typeof expectedHunkId === 'string' && filePath && diff.files.length === 1
        ? fileDiff.hunks.findIndex((hunk) => hunk.hunkId === expectedHunkId)
        : -1;
      if (hunkIndex < 0 || diff.truncated) {
        const error = new Error(`Diff changed or the hunk ID is missing for ${filePath}. Refresh the diff and try again.`);
        error.code = 'STALE_DIFF';
        throw error;
      }
    }
    if (!fileDiff) throw new Error(`No diff found for ${filePath}`);
    if (diff.truncated) throw new Error('Cannot apply a hunk from a truncated diff');
    const patch = buildHunkPatch(fileDiff, hunkIndex);

    let args;
    if (action === 'stage') {
      args = ['apply', '--cached', '--unidiff-zero', '-'];
    } else if (action === 'unstage') {
      args = ['apply', '--cached', '--reverse', '--unidiff-zero', '-'];
    } else if (action === 'discard') {
      args = ['apply', '--reverse', '--unidiff-zero', '-'];
    } else {
      throw new Error(`Unsupported hunk action: ${action}`);
    }

    await runGit(ctx, args, { write: true, lockHeld: true, stdin: patch });
    invalidateRepoSnapshot(ctx.repoRoot);
    return { ok: true };
  });
}

export async function discardFiles(repoPath, { paths = [], includeUntracked = false } = {}) {
  const ctx = await resolveRepoContext(repoPath);
  const caps = await probeGitCapabilities();

  if (paths.length === 0) {
    if (caps.supportsRestore) {
      await runGit(ctx, ['restore', '--worktree', '.'], { write: true });
    } else {
      await runGit(ctx, ['checkout', '--', '.'], { write: true });
    }
    if (includeUntracked) {
      await runGit(ctx, ['clean', '-fd'], { write: true });
    }
  } else {
    // Separate tracked vs untracked paths
    const snap = await getRepoSnapshot(ctx.repoRoot, { force: true });
    const untrackedSet = new Set(snap.status.untracked.map((u) => u.path));
    const trackedPaths = paths.filter((p) => !untrackedSet.has(p));
    const untrackedPaths = paths.filter((p) => untrackedSet.has(p));

    if (trackedPaths.length > 0) {
      if (caps.supportsRestore) {
        await runGit(ctx, ['restore', '--worktree', '--', ...trackedPaths], { write: true });
      } else {
        await runGit(ctx, ['checkout', '--', ...trackedPaths], { write: true });
      }
    }
    for (const rel of untrackedPaths) {
      const abs = resolve(ctx.repoRoot, rel);
      assertWithinRepo(ctx.repoRoot, abs);
      if (existsSync(abs)) {
        try { unlinkSync(abs); } catch {
          await runGit(ctx, ['clean', '-fd', '--', rel], { write: true });
        }
      }
    }
  }

  invalidateRepoSnapshot(ctx.repoRoot);
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Commit, Push, Pull, Fetch & One-Click Ship Pipeline
// ---------------------------------------------------------------------------

export function stripCoAuthoredBy(text) {
  return String(text || '')
    .split(/\r?\n/)
    .filter((line) => !/^\s*co-authored-by:\s/i.test(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export async function commitChanges(repoPath, {
  message,
  body = '',
  amend = false,
  stripCoAuthor = true,
  noVerify = false,
} = {}) {
  const ctx = await resolveRepoContext(repoPath);
  const fullRaw = body ? `${message.trim()}\n\n${body.trim()}` : String(message || '').trim();
  const finalMsg = stripCoAuthor ? stripCoAuthoredBy(fullRaw) : fullRaw;
  if (!finalMsg) throw new Error('Commit message cannot be empty');

  const args = ['commit', '-m', finalMsg];
  if (amend) args.push('--amend');
  if (noVerify) args.push('--no-verify');

  const res = await runGit(ctx, args, { write: true });
  invalidateRepoSnapshot(ctx.repoRoot);
  return { ok: true, output: (res.stdout || res.stderr).trim() };
}

export async function pushBranch(repoPath, {
  remote = '',
  branch = '',
  setUpstream = true,
  forceWithLease = false,
  autoPullRebase = false,
  pushOptions = [],
} = {}) {
  const ctx = await resolveRepoContext(repoPath);
  const snap = await getRepoSnapshot(ctx.repoRoot, { force: true });
  const targetBranch = branch || snap.status.head;
  if (!targetBranch) throw new Error('Cannot push from detached HEAD');

  const targetRemote = remote || snap.remoteName || 'origin';
  const args = ['push'];
  if (setUpstream && !snap.status.upstream) {
    args.push('-u');
  }
  if (forceWithLease) {
    args.push('--force-with-lease');
  }
  for (const opt of pushOptions) {
    args.push('-o', opt);
  }
  args.push(targetRemote, targetBranch);

  try {
    const res = await runGit(ctx, args, { write: true, timeout: 120_000 });
    invalidateRepoSnapshot(ctx.repoRoot);
    invalidateForgeCache(ctx.repoRoot);
    return { ok: true, output: (res.stdout || res.stderr).trim(), branch: targetBranch, remote: targetRemote };
  } catch (err) {
    if (autoPullRebase && !forceWithLease && /non-fast-forward|rejected|fetch first/i.test(err.message)) {
      await runGit(ctx, ['pull', '--rebase', targetRemote, targetBranch], { write: true, timeout: 120_000 });
      const retry = await runGit(ctx, args, { write: true, timeout: 120_000 });
      invalidateRepoSnapshot(ctx.repoRoot);
      invalidateForgeCache(ctx.repoRoot);
      return {
        ok: true,
        autoRebased: true,
        output: (retry.stdout || retry.stderr).trim(),
        branch: targetBranch,
        remote: targetRemote,
      };
    }
    throw err;
  }
}

export async function pullBranch(repoPath, { rebase = true } = {}) {
  const ctx = await resolveRepoContext(repoPath);
  const args = rebase ? ['pull', '--rebase', '--autostash'] : ['pull'];
  const res = await runGit(ctx, args, { write: true, timeout: 120_000 });
  invalidateRepoSnapshot(ctx.repoRoot);
  invalidateForgeCache(ctx.repoRoot);
  return { ok: true, output: (res.stdout || res.stderr).trim() };
}

export async function fetchRemote(repoPath, { prune = true, all = true } = {}) {
  const ctx = await resolveRepoContext(repoPath);
  const args = ['fetch'];
  if (all) args.push('--all');
  if (prune) args.push('--prune');
  const res = await runGit(ctx, args, { write: true, timeout: 120_000 });
  invalidateRepoSnapshot(ctx.repoRoot);
  invalidateForgeCache(ctx.repoRoot);
  return { ok: true, output: (res.stdout || res.stderr).trim() };
}

function readShipJournal(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw err;
  }
}

async function findShipPullRequest(ctx, remote, clis, { branch, baseBranch }) {
  const opts = { cwd: ctx.repoRoot, timeout: 15_000, log: false };
  try {
    if (remote?.type === 'github' && clis.gh.available) {
      const existing = await findOpenGitHubPullRequest(ctx, { head: branch, base: baseBranch });
      if (existing) return { ...existing, created: false, alreadyExists: true, provider: 'gh' };
    } else if (remote?.type === 'gitlab' && clis.glab.available) {
      const { stdout } = await runExternalTool('glab', [
        'mr', 'list', '--source-branch', branch, '--target-branch', baseBranch, '--output', 'json',
      ], opts);
      const existing = JSON.parse(stdout).find((mr) =>
        String(mr.state).toLowerCase() === 'opened' && mr.source_project_id === mr.target_project_id);
      if (existing) {
        return {
          url: existing.web_url, number: existing.iid, title: existing.title,
          created: false, alreadyExists: true, provider: 'glab',
        };
      }
    }
  } catch {
    return null;
  }
  return null;
}

export function chooseShipBranch(title, localBranches = []) {
  const base = /[a-z0-9_]/i.test(title) ? slugifyBranchName(title, 'feat') : 'feat/changes';
  const taken = new Set(localBranches.map(({ name }) => name));
  if (!taken.has(base)) return base;
  for (let suffix = 2; suffix <= 20; suffix++) {
    const branch = `${base}-${suffix}`;
    if (!taken.has(branch)) return branch;
  }
  throw new Error(`No free branch name for "${base}". Specify a new branch name.`);
}

export async function shipChanges(repoPath, {
  mode = 'commit_push_pr',
  commitTitle = '',
  commitBody = '',
  prTitle = '',
  prBody = '',
  baseBranch = '',
  newBranchName = '',
  autoBranchFromProtected = true,
  protectedBranches = ['main', 'master', 'production', 'release'],
  allowProtectedPush = false,
  autoStageAll = true,
  draftPr = false,
  stripCoAuthor = true,
  autoPullRebase = true,
  customForges = [],
  dataDir = resolveDataDir(),
  resumeOperationId,
} = {}) {
  const ctx = await resolveRepoContext(repoPath);
  const repoRoot = realpathSync(ctx.repoRoot);
  const journalPath = join(dataDir, 'ship-ops.json');
  return withRepoMutex(ctx.lockKey, async () => {
    let op;
    const save = (patch) => {
      Object.assign(op, patch, { updatedAt: Date.now() });
      const operations = readShipJournal(journalPath);
      operations[op.operationId] = op;
      atomicWriteJson(journalPath, operations);
    };
    const writeGit = (args, opts) => runGit(ctx, args, { write: true, lockHeld: true, ...opts });
    const readHead = async () => {
      const result = await runGit(ctx, ['rev-parse', '--verify', 'HEAD'], { allowExitCodes: [0, 128] });
      return result.stdout.trim();
    };
    const getSnapshot = () => getRepoSnapshot(ctx.repoRoot, { force: true, customForges });
    const steps = [];

    try {
      if (resumeOperationId) {
        const operations = readShipJournal(journalPath);
        const record = Object.hasOwn(operations, resumeOperationId) && operations[resumeOperationId];
        if (!record || record.repoRoot !== repoRoot) throw new Error('Ship operation not found for this worktree');
        op = record;
        mode = op.mode;
      }
      if (!['commit', 'commit_push', 'commit_push_pr'].includes(mode)) throw new Error(`Unsupported ship mode: ${mode}`);
      const pushing = mode !== 'commit';

      let snap = await getSnapshot();
      if (snap.status.conflicted.length || snap.operation.active) {
        throw new Error('Resolve the active Git operation before shipping.');
      }
      const currentBranch = snap.status.head;
      let head = await readHead();
      if (!op) {
        const protectedBranch = protectedBranches.includes(currentBranch);
        let branch = currentBranch;
        if (newBranchName) branch = slugifyBranchName(newBranchName, '');
        else if (pushing && protectedBranch && !allowProtectedPush && autoBranchFromProtected) {
          branch = chooseShipBranch(commitTitle || prTitle || 'changes', snap.branches.local);
        }
        const targetBase = baseBranch || snap.defaultBranch || 'main';
        if (pushing && !branch) throw new Error('Cannot push from detached HEAD');
        if (pushing && protectedBranches.includes(branch) && !allowProtectedPush) {
          throw new Error(`Cannot push protected branch "${branch}". Specify a feature branch or allowProtectedPush.`);
        }
        if (mode === 'commit_push_pr' && branch === targetBase) {
          throw new Error(`Head branch and base branch are both "${targetBase}". Switch to a feature branch to open a PR.`);
        }
        const draft = generateCommitAndPrDraft({
          files: snap.status.staged.length ? snap.status.staged : snap.status.files,
          recentCommits: snap.commits,
          branch,
        });
        const title = commitTitle.trim() || draft.title;
        op = {
          operationId: randomUUID(), repoRoot, mode, branch, baseBranch: targetBase,
          commitTitle: title, commitOid: '', pushed: false, prUrl: '',
          stage: 'prepared', originalBranch: currentBranch, initialHead: head,
          remote: snap.remoteName || 'origin', commitBody, stripCoAuthor, autoStageAll,
          autoPullRebase, allowProtectedPush, draftPr,
          prTitle: prTitle.trim() || title,
          prBody: prBody.trim() || commitBody.trim() || draft.prBody,
        };
        save({});
      } else if (pushing && protectedBranches.includes(op.branch) && !op.allowProtectedPush && !allowProtectedPush) {
        throw new Error(`Cannot push protected branch "${op.branch}" without allowProtectedPush.`);
      }

      if (op.stage === 'prepared' && currentBranch === op.originalBranch && currentBranch !== op.branch && head === op.initialHead) {
        await writeGit(['checkout', '-b', op.branch]);
        steps.push({ step: 'branch', branch: op.branch });
        snap = await getSnapshot();
      }
      if (snap.status.head !== op.branch) throw new Error(`Ship operation requires checkout of "${op.branch}".`);

      if (op.stage === 'prepared') {
        if (head !== op.initialHead) throw new Error('HEAD changed since this ship operation began.');
        if (snap.status.counts.total && !snap.status.counts.staged && op.autoStageAll) {
          await writeGit(['add', '-A']);
          steps.push({ step: 'stage', count: snap.status.counts.total });
          snap = await getSnapshot();
        }
        if (snap.status.counts.staged) save({ stage: 'committing' });
        else if (!pushing) throw new Error('No changes to commit.');
        else if (!head) throw new Error('Cannot push an unborn branch.');
        else save({ stage: 'committed', commitOid: head });
      }

      const reflogAction = `git-cockpit:ship:${op.operationId}`;
      if (op.stage === 'committing') {
        const marker = head && (await runGit(ctx, [
          'log', '-g', '-1', '--format=%H', `--grep-reflog=^${reflogAction}:`, 'HEAD',
        ], { allowExitCodes: [0, 128] })).stdout.trim();
        if (marker && head === marker) {
          save({ stage: 'committed', commitOid: head });
        } else {
          if (marker || head !== op.initialHead) throw new Error('Cannot verify the ship commit against local HEAD.');
          const fullMessage = [op.commitTitle, op.commitBody.trim()].filter(Boolean).join('\n\n');
          const message = op.stripCoAuthor ? stripCoAuthoredBy(fullMessage) : fullMessage;
          if (!message) throw new Error('Commit message cannot be empty');
          const res = await writeGit(['-c', 'core.logAllRefUpdates=true', 'commit', '-m', message], {
            env: { GIT_REFLOG_ACTION: reflogAction },
          });
          head = await readHead();
          save({ stage: 'committed', commitOid: head });
          steps.push({ step: 'commit', title: op.commitTitle, output: (res.stdout || res.stderr).trim() });
        }
      }

      if (op.stage === 'rebasing' && head !== op.commitOid) {
        const recovered = await runGit(ctx, [
          'log', '-g', '-1', '--format=%H', `--grep-reflog=^${reflogAction}-rebase .*(finish)`, 'HEAD',
        ]);
        if (recovered.stdout.trim() !== head) throw new Error('Cannot verify HEAD after the interrupted ship rebase.');
        save({ stage: 'committed', commitOid: head });
      }
      if (head !== op.commitOid) throw new Error('Local HEAD differs from the recorded ship commit.');

      const clis = mode === 'commit_push_pr' ? await probeForgeClis() : null;
      let prResult = null;
      if (pushing) {
        const ref = `refs/heads/${op.branch}`;
        const pushUrl = (await runGit(ctx, ['remote', 'get-url', '--push', '--', op.remote])).stdout.trim();
        const pushTarget = createHash('sha256').update(pushUrl).digest('hex');
        if (op.pushTarget && op.pushTarget !== pushTarget) throw new Error('The remote push URL changed since this operation began.');
        if (!op.pushTarget) save({ pushTarget });
        const remoteOid = async () => {
          const res = await runGit(ctx, ['ls-remote', '--exit-code', '--refs', '--', pushUrl, ref], {
            timeout: 120_000, allowExitCodes: [0, 2],
          });
          return res.stdout.trim().split('\t')[0];
        };
        const remoteHead = resumeOperationId ? await remoteOid() : '';
        if (remoteHead === head) {
          if (!op.pushed) save({ stage: 'pushed', pushed: true });
        } else {
          if (op.pushed) throw new Error('Remote branch differs from the recorded ship commit.');
          const args = ['push'];
          if (!snap.status.upstream) args.push('-u');
          if (mode === 'commit_push_pr' && snap.remote?.type === 'gitlab' && !clis.glab.available) {
            args.push('-o', 'merge_request.create', '-o', `merge_request.target=${op.baseBranch}`,
              '-o', `merge_request.title=${op.draftPr ? 'Draft: ' : ''}${op.prTitle}`);
          }
          args.push('--', op.remote, `${ref}:${ref}`);
          save({ stage: 'pushing' });
          let push;
          try {
            push = await writeGit(args, { timeout: 120_000 });
          } catch (err) {
            if (!op.autoPullRebase || !/non-fast-forward|rejected.*fetch first|\(fetch first\)/i.test(err.message)) throw err;
            save({ stage: 'rebasing' });
            await writeGit(['pull', '--rebase', '--', op.remote, op.branch], {
              timeout: 120_000, env: { GIT_REFLOG_ACTION: `${reflogAction}-rebase` },
            });
            head = await readHead();
            save({ stage: 'pushing', commitOid: head });
            push = await writeGit(args, { timeout: 120_000 });
          }
          save({ stage: 'pushed', pushed: true });
          steps.push({ step: 'push', ok: true, branch: op.branch, remote: op.remote, output: (push.stdout || push.stderr).trim() });
        }
      }

      if (mode === 'commit_push_pr') {
        prResult = await findShipPullRequest(ctx, snap.remote, clis, op);
        if (!prResult && op.prUrl) {
          const canVerify = (snap.remote?.type === 'github' && clis.gh.available) ||
            (snap.remote?.type === 'gitlab' && clis.glab.available);
          if (canVerify && !op.prResult?.fallbackWebUrl) {
            throw new Error('The previously recorded pull request could not be verified.');
          }
          prResult = { ...op.prResult, url: op.prUrl };
        }
        if (!prResult) {
          save({ stage: 'creating_pr' });
          prResult = await createPullRequest(ctx.repoRoot, {
            title: op.prTitle, body: op.prBody, head: op.branch, base: op.baseBranch,
            draft: op.draftPr, customForges,
          });
          if (!prResult.url) throw new Error('Could not verify the pull request URL.');
          steps.push({ step: 'pr', ...prResult });
        }
        save({ prUrl: prResult.url, prResult });
      }
      save({ stage: 'complete' });
      invalidateForgeCache(ctx.repoRoot);
      return { ok: true, operationId: op.operationId, mode, branch: op.branch, steps, pr: prResult, snapshot: await getSnapshot() };
    } catch (err) {
      if (op) err.operationId = op.operationId;
      throw err;
    } finally {
      invalidateRepoSnapshot(ctx.repoRoot);
    }
  });
}

// ---------------------------------------------------------------------------
// Branches, Rebase, Merge, History, Stash, Checkpoints & Conflict Rescue
// ---------------------------------------------------------------------------

export async function switchBranch(repoPath, {
  branch,
  isRemote = false,
  autoStash = false,
} = {}) {
  const ctx = await resolveRepoContext(repoPath);
  if (!branch || !branch.trim()) throw new Error('Branch name is required');
  if (branch.trim().startsWith('-')) throw new Error('Invalid branch name');
  const caps = await probeGitCapabilities();
  return withRepoMutex(ctx.lockKey, async () => {
    const target = branch.trim();
    let switchArgs = caps.supportsSwitch ? ['switch', '--', target] : ['checkout', target];
    if (isRemote) {
      const localName = await getRemoteTrackingBranchName(ctx, target);
      const localRef = `refs/heads/${localName}`;
      const existsLocal = await runGit(ctx, ['show-ref', '--verify', '--quiet', localRef], {
        allowExitCodes: [0, 1],
      });
      if (existsLocal.exitCode === 0) {
        const upstream = await runGit(ctx, [
          'rev-parse', '--abbrev-ref', '--symbolic-full-name', `${localRef}@{upstream}`,
        ], { allowExitCodes: [0, 128] });
        // Older Git versions reject a fully qualified local name in @{upstream} syntax.
        const actualUpstream = upstream.stdout.trim() || (await runGit(ctx, [
          'for-each-ref', '--format=%(upstream:short)', localRef,
        ])).stdout.trim();
        if (actualUpstream !== target && actualUpstream !== `remotes/${target}`) {
          throw new Error(`Local branch "${localName}" already exists and tracks "${actualUpstream || 'no remote'}" instead of "${target}". Create a separate branch or worktree instead.`);
        }
        switchArgs = caps.supportsSwitch ? ['switch', '--', localName] : ['checkout', localName];
      } else {
        switchArgs = caps.supportsSwitch
          ? ['switch', '-c', localName, '--track', target]
          : ['checkout', '-b', localName, '--track', target];
      }
    }

    let stashedRef = '';
    let stash;
    const findStash = async (oid) => {
      const { stdout } = await runGit(ctx, ['stash', 'list', '--format=%H%x1f%gd%x1f%gs']);
      const matches = stdout.trimEnd().split('\n').map((line) => line.split(FIELD_SEP)).filter(
        ([hash, , message]) => (!oid || oid === hash) && message?.endsWith(`: ${stashedRef}`),
      );
      if (matches.length !== 1) return null;
      const [stashOid, stashRef] = matches[0];
      return { stashOid, stashRef };
    };
    if (autoStash) {
      const status = parseStatusV2Z((await runGit(ctx, STATUS_ARGS)).stdout);
      if (status.counts.total > 0) {
        stashedRef = `git-cockpit:auto:${status.head || 'detached'}:${randomUUID()}`;
        await runGit(ctx, ['stash', 'push', '-u', '-m', stashedRef], { write: true, lockHeld: true });
        try {
          stash = await findStash();
        } catch (err) {
          err.stashLabel = stashedRef;
          err.stashOid = null;
          invalidateRepoSnapshot(ctx.repoRoot);
          throw err;
        }
      }
    }

    try {
      await runGit(ctx, switchArgs, { write: true, lockHeld: true });
    } catch (err) {
      if (stashedRef) {
        err.stashOid = stash?.stashOid ?? null;
        err.stashLabel = stashedRef;
        try {
          if (!stash || !await findStash(stash.stashOid)) throw new Error('Auto-stash identity could not be verified');
          await runGit(ctx, ['stash', 'apply', '--index', stash.stashOid], { write: true, lockHeld: true });
          const verified = await findStash(stash.stashOid);
          if (!verified) throw new Error('Auto-stash identity changed before drop');
          await runGit(ctx, ['stash', 'drop', verified.stashRef], { write: true, lockHeld: true });
        } catch (restoreError) {
          err.stashRestoreError = restoreError.message;
          err.message += `\nAuto-stash ${stash?.stashOid || stashedRef}: ${restoreError.message}`;
        }
      }
      invalidateRepoSnapshot(ctx.repoRoot);
      throw err;
    }

    invalidateRepoSnapshot(ctx.repoRoot);
    invalidateForgeCache(ctx.repoRoot);
    return { ok: true, branch: target, stashed: Boolean(stashedRef), stashLabel: stashedRef, ...stash };
  });
}

export async function createBranch(repoPath, { name, startPoint = 'HEAD', checkout = true } = {}) {
  const ctx = await resolveRepoContext(repoPath);
  const cleanName = String(name || '').trim();
  if (!cleanName) throw new Error('Branch name is required');
  const caps = await probeGitCapabilities();

  // Check if unborn repo (0 commits)
  const headCheck = await runGit(ctx, ['rev-parse', '--verify', 'HEAD'], { allowExitCodes: [0, 128] });
  if (headCheck.exitCode !== 0) {
    await runGit(ctx, ['checkout', '-b', cleanName], { write: true });
  } else if (checkout) {
    const args = caps.supportsSwitch
      ? ['switch', '-c', cleanName, startPoint || 'HEAD']
      : ['checkout', '-b', cleanName, startPoint || 'HEAD'];
    await runGit(ctx, args, { write: true });
  } else {
    await runGit(ctx, ['branch', cleanName, startPoint || 'HEAD'], { write: true });
  }

  invalidateRepoSnapshot(ctx.repoRoot);
  invalidateForgeCache(ctx.repoRoot);
  return { ok: true, branch: cleanName };
}

export async function deleteBranch(repoPath, { name, force = false } = {}) {
  const ctx = await resolveRepoContext(repoPath);
  await runGit(ctx, ['branch', force ? '-D' : '-d', name], { write: true });
  invalidateRepoSnapshot(ctx.repoRoot);
  return { ok: true, branch: name };
}

export async function renameBranch(repoPath, { oldName, newName } = {}) {
  const ctx = await resolveRepoContext(repoPath);
  await runGit(ctx, ['branch', '-m', oldName, newName], { write: true });
  invalidateRepoSnapshot(ctx.repoRoot);
  return { ok: true, oldName, newName };
}

export async function mergeBranch(repoPath, { branch } = {}) {
  const ctx = await resolveRepoContext(repoPath);
  const res = await runGit(ctx, ['merge', branch], { write: true });
  invalidateRepoSnapshot(ctx.repoRoot);
  return { ok: true, output: (res.stdout || res.stderr).trim() };
}

export async function rebaseBranch(repoPath, { onto } = {}) {
  const ctx = await resolveRepoContext(repoPath);
  const res = await runGit(ctx, ['rebase', onto], { write: true });
  invalidateRepoSnapshot(ctx.repoRoot);
  return { ok: true, output: (res.stdout || res.stderr).trim() };
}

export async function cherryPickCommit(repoPath, { hash } = {}) {
  const ctx = await resolveRepoContext(repoPath);
  const res = await runGit(ctx, ['cherry-pick', hash], { write: true });
  invalidateRepoSnapshot(ctx.repoRoot);
  return { ok: true, output: (res.stdout || res.stderr).trim() };
}

export async function revertCommit(repoPath, { hash } = {}) {
  const ctx = await resolveRepoContext(repoPath);
  const res = await runGit(ctx, ['revert', '--no-edit', hash], { write: true });
  invalidateRepoSnapshot(ctx.repoRoot);
  return { ok: true, output: (res.stdout || res.stderr).trim() };
}

export async function undoLastCommitSoft(repoPath) {
  const ctx = await resolveRepoContext(repoPath);
  await runGit(ctx, ['reset', '--soft', 'HEAD~1'], { write: true });
  invalidateRepoSnapshot(ctx.repoRoot);
  return { ok: true };
}

export async function stashOp(repoPath, { action, ref = 'stash@{0}', message = '' } = {}) {
  const ctx = await resolveRepoContext(repoPath);
  if (action === 'push') {
    const args = ['stash', 'push', '-u'];
    if (message) args.push('-m', message);
    await runGit(ctx, args, { write: true });
  } else if (action === 'pop') {
    await runGit(ctx, ['stash', 'pop', ref], { write: true });
  } else if (action === 'apply') {
    await runGit(ctx, ['stash', 'apply', ref], { write: true });
  } else if (action === 'drop') {
    await runGit(ctx, ['stash', 'drop', ref], { write: true });
  } else {
    throw new Error(`Unknown stash action: ${action}`);
  }
  invalidateRepoSnapshot(ctx.repoRoot);
  return { ok: true };
}

/**
 * T3 Code inspired non-destructive Checkpoints:
 * Captures working tree + index + untracked files into `refs/cockpit/checkpoints/<id>`
 * WITHOUT modifying the current working directory or cluttering `git stash list`.
 */
export async function createCheckpoint(repoPath, { label = '' } = {}) {
  const ctx = await resolveRepoContext(repoPath);
  if (ctx.isBare) throw new Error('Saving a checkpoint requires a working tree.');
  const slug = (label || 'snapshot')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'snapshot';
  return withRepoMutex(ctx.lockKey, async () => {
    const headCheck = await runGit(ctx, ['rev-parse', '--verify', 'HEAD'], { allowExitCodes: [0, 128] });
    if (headCheck.exitCode !== 0) {
      throw new Error('Create an initial commit before saving a checkpoint.');
    }
    const head = headCheck.stdout.trim();
    const indexPath = (await runGit(ctx, ['rev-parse', '--git-path', 'index'])).stdout.replace(/\r?\n$/, '');
    const tempDir = mkdtempSync(join(tmpdir(), 'git-cockpit-checkpoint-'));
    const tempIndex = join(tempDir, 'index');
    const writeOpts = { write: true, lockHeld: true };
    const output = async (args, opts = writeOpts) => (await runGit(ctx, args, opts)).stdout.trim();
    const runWithTempIndex = (args) => output(['-c', 'core.splitIndex=false', ...args], {
      ...writeOpts, env: { GIT_INDEX_FILE: tempIndex, GIT_WORK_TREE: ctx.repoRoot },
    });
    try {
      try {
        copyFileSync(resolve(ctx.repoRoot, indexPath), tempIndex);
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }

      // write-tree can update the index's cache tree. Use the copy from the first write.
      const indexTree = await runWithTempIndex(['write-tree']);
      const indexCommit = await output(['commit-tree', indexTree, '-p', head, '-m', 'git-cockpit-checkpoint-index:v2']);
      await runWithTempIndex(['add', '-A']);
      const worktreeTree = await runWithTempIndex(['write-tree']);
      const subject = `git-cockpit-checkpoint:v2 ${label || slug}`;
      const oid = await output(['commit-tree', worktreeTree, '-p', head, '-p', indexCommit, '-m', subject]);
      const id = `${Date.now()}-${slug}`;
      const fullRef = `refs/cockpit/checkpoints/${id}`;
      await runGit(ctx, ['update-ref', '-m', subject, fullRef, oid, ''], writeOpts);
      invalidateRepoSnapshot(ctx.repoRoot);
      return { ok: true, id, fullRef, oid };
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
}

export async function restoreCheckpoint(repoPath, { id } = {}) {
  const ctx = await resolveRepoContext(repoPath);
  const fullRef = `refs/cockpit/checkpoints/${id}`;
  return withRepoMutex(ctx.lockKey, async () => {
    const [subject, parents] = await Promise.all([
      runGit(ctx, ['show', '-s', '--format=%s', fullRef]),
      runGit(ctx, ['rev-list', '--parents', '-n', '1', fullRef]),
    ]);
    const parts = parents.stdout.trim().split(/\s+/);
    const writeOpts = { write: true, lockHeld: true };
    try {
      if (parts.length === 3 && subject.stdout.startsWith('git-cockpit-checkpoint:v2')) {
        // Remove tracked paths absent from the checkpoint tree as part of restoring deletions.
        try {
          await runGit(ctx, ['checkout', '--no-overlay', fullRef, '--', '.'], writeOpts);
        } catch (err) {
          if (err.exitCode !== 1) throw err;
          // Git reports an unmatched pathspec when both the checkpoint tree and index are empty.
          const limit = { maxStdoutBytes: 1 };
          const [saved, current] = await Promise.all([
            runGit(ctx, ['ls-tree', '-z', parts[0]], limit),
            runGit(ctx, ['ls-files', '-z'], limit),
          ]);
          if (saved.stdout || current.stdout) throw err;
        }
        await runGit(ctx, ['read-tree', '--reset', parts[2]], writeOpts);
      } else if (parts.length >= 3 && /^(?:WIP on |On |checkpoint:)/.test(subject.stdout)) {
        await runGit(ctx, ['stash', 'apply', '--index', fullRef], writeOpts);
      } else {
        await runGit(ctx, ['checkout', fullRef, '--', '.'], writeOpts);
      }
      return { ok: true, id };
    } finally {
      invalidateRepoSnapshot(ctx.repoRoot);
    }
  });
}

export async function deleteCheckpoint(repoPath, { id } = {}) {
  const ctx = await resolveRepoContext(repoPath);
  const fullRef = `refs/cockpit/checkpoints/${id}`;
  await runGit(ctx, ['update-ref', '-d', fullRef], { write: true });
  invalidateRepoSnapshot(ctx.repoRoot);
  return { ok: true, id };
}

export async function resolveConflictFile(repoPath, { filePath, side = 'ours' } = {}) {
  const ctx = await resolveRepoContext(repoPath);
  if (!['ours', 'theirs'].includes(side)) throw new Error('side must be "ours" or "theirs"');
  await runGit(ctx, ['checkout', `--${side}`, '--', filePath], { write: true });
  await runGit(ctx, ['add', '--', filePath], { write: true });
  invalidateRepoSnapshot(ctx.repoRoot);
  return { ok: true, filePath, side };
}

export async function controlGitOperation(repoPath, { action = 'continue' } = {}) {
  const ctx = await resolveRepoContext(repoPath);
  const op = detectGitOperationState(ctx.gitDir);
  if (!op.active) throw new Error('No active merge, rebase, cherry-pick, or revert in progress');

  const env = { GIT_EDITOR: 'true' };
  if (op.isRebase) {
    const flag = action === 'abort' ? '--abort' : action === 'skip' ? '--skip' : '--continue';
    await runGit(ctx, ['rebase', flag], { write: true, env });
  } else if (op.isMerge) {
    const args = action === 'abort' ? ['merge', '--abort'] : ['merge', '--continue'];
    await runGit(ctx, args, { write: true, env });
  } else if (op.isCherryPick) {
    const flag = action === 'abort' ? '--abort' : action === 'skip' ? '--skip' : '--continue';
    await runGit(ctx, ['cherry-pick', flag], { write: true, env });
  } else if (op.isRevert) {
    const flag = action === 'abort' ? '--abort' : action === 'skip' ? '--skip' : '--continue';
    await runGit(ctx, ['revert', flag], { write: true, env });
  }

  invalidateRepoContext(ctx.repoRoot);
  invalidateRepoSnapshot(ctx.repoRoot);
  return { ok: true, operation: op.active, action };
}

export async function getDraftMessage(repoPath, { preferredLang = 'auto' } = {}) {
  const snap = await getRepoSnapshot(repoPath, { force: true });
  const files = snap.status.staged.length > 0 ? snap.status.staged : snap.status.files;
  let additions = 0;
  let deletions = 0;
  try {
    const mode = snap.status.staged.length > 0 ? 'staged' : 'working';
    const diff = await getRepoDiff(snap.repoRoot, { mode });
    additions = diff.totalAdditions;
    deletions = diff.totalDeletions;
  } catch {}
  return generateCommitAndPrDraft({
    files,
    recentCommits: snap.commits,
    branch: snap.status.head,
    stats: { additions, deletions },
    preferredLang,
  });
}
