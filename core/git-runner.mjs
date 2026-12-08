import { spawn } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { resolve, isAbsolute, join } from 'node:path';
import { EventEmitter } from 'node:events';

const MAX_LOG_ENTRIES = 120;
const REPO_CTX_TTL_MS = 10_000;

export const commandBus = new EventEmitter();
commandBus.setMaxListeners(64);

const commandLog = [];
let logSeq = 0;

export function getCommandLogs(repoRoot = null, limit = 60) {
  const filtered = repoRoot
    ? commandLog.filter((item) => !item.repoRoot || item.repoRoot === repoRoot)
    : commandLog;
  return filtered.slice(-limit);
}

function recordCommand(entry) {
  const item = { id: ++logSeq, ts: Date.now(), ...entry };
  commandLog.push(item);
  if (commandLog.length > MAX_LOG_ENTRIES) {
    commandLog.splice(0, commandLog.length - MAX_LOG_ENTRIES);
  }
  commandBus.emit('log', item);
  return item;
}

let cachedCapsPromise = null;

export function compareSemver(a, b) {
  for (let i = 0; i < 3; i++) {
    const diff = (a[i] || 0) - (b[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export async function probeGitCapabilities() {
  if (cachedCapsPromise) return cachedCapsPromise;
  cachedCapsPromise = (async () => {
    try {
      const { stdout } = await execFileRaw('git', ['--version'], { timeout: 5000 });
      const match = stdout.match(/(\d+)\.(\d+)(?:\.(\d+))?/);
      const version = match
        ? [Number(match[1]), Number(match[2]), Number(match[3] || 0)]
        : [2, 20, 0];
      return {
        available: true,
        raw: stdout.trim(),
        version,
        versionString: version.join('.'),
        supportsNoOptionalLocks: compareSemver(version, [2, 15, 0]) >= 0,
        supportsPorcelainV2: compareSemver(version, [2, 11, 0]) >= 0,
        supportsSwitch: compareSemver(version, [2, 23, 0]) >= 0,
        supportsRestore: compareSemver(version, [2, 23, 0]) >= 0,
        supportsWorktreeZ: compareSemver(version, [2, 36, 0]) >= 0,
        supportsForEachRefWorktreePath: compareSemver(version, [2, 23, 0]) >= 0,
      };
    } catch (err) {
      return {
        available: false,
        raw: '',
        version: [0, 0, 0],
        versionString: 'missing',
        error: err.message,
        supportsNoOptionalLocks: false,
        supportsPorcelainV2: false,
        supportsSwitch: false,
        supportsRestore: false,
        supportsWorktreeZ: false,
        supportsForEachRefWorktreePath: false,
      };
    }
  })();
  return cachedCapsPromise;
}

export async function execFileRaw(file, args, {
  cwd,
  env,
  timeout = 30_000,
  maxBuffer = 16 * 1024 * 1024,
  maxStdoutBytes,
  stdin,
  allowExitCodes = [0],
  signal,
} = {}) {
  if (maxStdoutBytes !== undefined && (!Number.isSafeInteger(maxStdoutBytes) || maxStdoutBytes < 0)) {
    throw new RangeError('Invalid stdout byte limit');
  }
  signal?.throwIfAborted();
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(file, args, {
      cwd,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'never',
        LC_ALL: process.env.LC_ALL || 'C.UTF-8',
        ...env,
      },
      stdio: [stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    const stdoutLimit = maxStdoutBytes ?? maxBuffer;
    let stdoutLen = 0;
    let stderrLen = 0;
    let failure;
    let truncated = false;
    let killTimer;

    const stop = (error) => {
      failure ??= error;
      if (killTimer) return;
      clearTimeout(timer);
      child.kill('SIGTERM');
      killTimer = setTimeout(() => child.kill('SIGKILL'), 150);
      killTimer.unref();
      child.stdout.destroy();
      child.stderr.destroy();
      child.stdin?.destroy();
    };
    const abort = () => stop(signal.reason);
    signal?.addEventListener('abort', abort, { once: true });
    const timer = timeout > 0 ? setTimeout(() => {
      stop(new Error(`Command timed out after ${timeout}ms: ${file} ${args.join(' ')}`));
    }, timeout) : null;

    child.stdout.on('data', (chunk) => {
      const remaining = stdoutLimit - stdoutLen;
      const kept = chunk.subarray(0, remaining);
      if (kept.length) stdoutChunks.push(kept);
      stdoutLen += kept.length;
      if (chunk.length > remaining) {
        truncated = maxStdoutBytes !== undefined;
        stop(truncated ? undefined : new Error('stdout maxBuffer exceeded'));
      }
    });
    child.stderr.on('data', (chunk) => {
      const remaining = maxBuffer - stderrLen;
      const kept = chunk.subarray(0, remaining);
      if (kept.length) stderrChunks.push(kept);
      stderrLen += kept.length;
      if (chunk.length > remaining) stop(new Error('stderr maxBuffer exceeded'));
    });
    child.once('error', (err) => { failure ??= err; });
    child.once('close', (code) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted) return rejectPromise(signal.reason);
      if (failure) return rejectPromise(failure);
      const stdoutBuffer = Buffer.concat(stdoutChunks, stdoutLen);
      const stdout = truncated
        ? new TextDecoder('utf-8', { ignoreBOM: true }).decode(stdoutBuffer, { stream: true })
        : stdoutBuffer.toString('utf8');
      const stderr = Buffer.concat(stderrChunks, stderrLen).toString('utf8');
      const exitCode = code ?? 1;
      if (truncated || (code !== null && allowExitCodes.includes(exitCode))) {
        resolvePromise({ stdout, stderr, exitCode, ...(maxStdoutBytes !== undefined && { truncated }) });
      } else {
        const err = new Error(enhanceGitError(stderr || stdout || `${file} exited with code ${exitCode}`, cwd));
        Object.assign(err, { exitCode, stdout, stderr });
        rejectPromise(err);
      }
    });
    if (child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(stdin);
    }
  });
}

function enhanceGitError(message, cwd) {
  const clean = String(message || '').trim();
  if (/index\.lock|Unable to create .*\.lock/i.test(clean)) {
    return `${clean}\n[Git Cockpit] Another git process appears to hold a lock file in ${cwd || 'this repo'}. Wait a moment or verify no external git command is running before removing the stale .lock file.`;
  }
  return clean;
}

// Per-repo write serialization queue keyed by commonGitDir so linked worktrees
// sharing the same .git metadata never race on ref/index/worktree locks.
const repoLocks = new Map();

export function withRepoMutex(lockKey, fn) {
  const prev = repoLocks.get(lockKey) || Promise.resolve();
  let release;
  const current = new Promise((res) => {
    release = res;
  });
  const chained = prev.then(() => current);
  repoLocks.set(lockKey, chained);

  return prev
    .catch(() => {})
    .then(async () => {
      try {
        return await fn();
      } finally {
        release();
        if (repoLocks.get(lockKey) === chained) {
          repoLocks.delete(lockKey);
        }
      }
    });
}

const repoContextCache = new Map();

export function invalidateRepoContext(inputPath) {
  if (!inputPath) {
    repoContextCache.clear();
    return;
  }
  repoContextCache.delete(resolve(inputPath));
}

export function normalizeSafePath(inputPath) {
  if (typeof inputPath !== 'string' || !inputPath.trim() || inputPath.includes('\0')) {
    throw new Error('Invalid repository path');
  }
  let raw = inputPath.trim();
  if (raw.startsWith('file://')) {
    try {
      const u = new URL(raw);
      raw = decodeURIComponent(u.pathname);
      if (/^\/[A-Za-z]:\//.test(raw)) raw = raw.slice(1);
    } catch {
      throw new Error(`Invalid file URI: ${inputPath}`);
    }
  }
  const abs = resolve(raw);
  if (!isAbsolute(abs) || !existsSync(abs)) {
    throw new Error(`Path does not exist: ${abs}`);
  }
  return abs;
}

export async function resolveRepoContext(inputPath) {
  const abs = normalizeSafePath(inputPath);
  const st = statSync(abs);
  const cwd = realpathSync(st.isDirectory() ? abs : resolve(abs, '..'));

  const cached = repoContextCache.get(cwd);
  if (cached && Date.now() - cached.at < REPO_CTX_TTL_MS) {
    return cached.ctx;
  }

  const caps = await probeGitCapabilities();
  const baseArgs = [];
  if (caps.supportsNoOptionalLocks) baseArgs.push('--no-optional-locks');
  baseArgs.push(
    'rev-parse',
    '--is-bare-repository',
    '--is-shallow-repository',
    '--git-dir',
    '--git-common-dir',
    '--show-toplevel'
  );

  // Bare repos fail on --show-toplevel, so fall back cleanly when bare.
  let out;
  try {
    out = await execFileRaw('git', baseArgs, { cwd, timeout: 5000 });
  } catch {
    const bareArgs = [];
    if (caps.supportsNoOptionalLocks) bareArgs.push('--no-optional-locks');
    bareArgs.push('rev-parse', '--is-bare-repository', '--is-shallow-repository', '--git-dir', '--git-common-dir');
    const bareRes = await execFileRaw('git', bareArgs, { cwd, timeout: 5000 });
    const lines = bareRes.stdout.trim().split(/\r?\n/);
    const isBare = lines[0] === 'true';
    const isShallow = lines[1] === 'true';
    const gitDir = realpathSync(resolve(cwd, lines[2]));
    const commonGitDir = realpathSync(resolve(cwd, lines[3]));
    const ctx = {
      repoRoot: gitDir,
      gitDir,
      commonGitDir,
      isBare,
      isShallow,
      lockKey: commonGitDir,
    };
    repoContextCache.set(cwd, { ctx, at: Date.now() });
    return ctx;
  }

  const lines = out.stdout.trim().split(/\r?\n/);
  const isBare = lines[0] === 'true';
  const isShallow = lines[1] === 'true';
  const gitDir = realpathSync(resolve(cwd, lines[2]));
  const commonGitDir = realpathSync(resolve(cwd, lines[3]));
  const repoRoot = lines[4] ? realpathSync(lines[4]) : cwd;

  const ctx = {
    repoRoot,
    gitDir,
    commonGitDir,
    isBare,
    isShallow,
    lockKey: commonGitDir,
  };
  repoContextCache.set(cwd, { ctx, at: Date.now() });
  repoContextCache.set(repoRoot, { ctx, at: Date.now() });
  return ctx;
}

export async function runGit(repoOrCtx, args, opts = {}) {
  const {
    write = false,
    lockHeld = false,
    signal,
    maxStdoutBytes,
    log = write,
    stdin,
    timeout = write ? 90_000 : 20_000,
    maxBuffer = 16 * 1024 * 1024,
    allowExitCodes = [0],
    env,
  } = opts;

  signal?.throwIfAborted();
  const ctx = typeof repoOrCtx === 'string'
    ? await resolveRepoContext(repoOrCtx)
    : repoOrCtx;
  const caps = await probeGitCapabilities();

  const fullArgs = [];
  if (!write && caps.supportsNoOptionalLocks) {
    fullArgs.push('--no-optional-locks');
  }
  fullArgs.push('-c', 'core.quotepath=false', '-c', 'color.ui=false', ...args);

  const execute = async () => {
    const started = Date.now();
    try {
      const res = await execFileRaw('git', fullArgs, {
        cwd: ctx.repoRoot,
        stdin,
        timeout,
        maxBuffer,
        maxStdoutBytes,
        signal,
        allowExitCodes,
        env,
      });
      const ms = Date.now() - started;
      if (log) {
        recordCommand({
          repoRoot: ctx.repoRoot,
          cmd: `git ${args.join(' ')}`,
          ms,
          ok: true,
          exitCode: res.exitCode,
          output: (res.stdout || res.stderr || '').trim().slice(0, 2000),
        });
      }
      return { ...res, ms };
    } catch (err) {
      const ms = Date.now() - started;
      recordCommand({
        repoRoot: ctx.repoRoot,
        cmd: `git ${args.join(' ')}`,
        ms,
        ok: false,
        exitCode: err.exitCode ?? 1,
        output: (err.stderr || err.message || '').trim().slice(0, 2000),
      });
      throw err;
    }
  };

  return write && !lockHeld ? withRepoMutex(ctx.lockKey, execute) : execute();
}

export async function runExternalTool(file, args, opts = {}) {
  const { cwd, timeout = 30_000, log = true, repoRoot = cwd, allowExitCodes = [0], env } = opts;
  const started = Date.now();
  try {
    const res = await execFileRaw(file, args, { cwd, timeout, allowExitCodes, env });
    const ms = Date.now() - started;
    if (log) {
      recordCommand({
        repoRoot,
        cmd: `${file} ${args.join(' ')}`,
        ms,
        ok: true,
        exitCode: res.exitCode,
        output: (res.stdout || res.stderr || '').trim().slice(0, 2000),
      });
    }
    return { ...res, ms };
  } catch (err) {
    const ms = Date.now() - started;
    if (log) {
      recordCommand({
        repoRoot,
        cmd: `${file} ${args.join(' ')}`,
        ms,
        ok: false,
        exitCode: err.exitCode ?? 1,
        output: (err.stderr || err.message || '').trim().slice(0, 2000),
      });
    }
    throw err;
  }
}

export function detectGitOperationState(gitDir) {
  const isRebaseMerge = existsSync(join(gitDir, 'rebase-merge'));
  const isRebaseApply = existsSync(join(gitDir, 'rebase-apply'));
  const isMerge = existsSync(join(gitDir, 'MERGE_HEAD'));
  const isCherryPick = existsSync(join(gitDir, 'CHERRY_PICK_HEAD'));
  const isRevert = existsSync(join(gitDir, 'REVERT_HEAD'));
  const isBisect = existsSync(join(gitDir, 'BISECT_LOG'));
  const hasIndexLock = existsSync(join(gitDir, 'index.lock'));

  let active = null;
  if (isRebaseMerge || isRebaseApply) active = 'rebase';
  else if (isMerge) active = 'merge';
  else if (isCherryPick) active = 'cherry-pick';
  else if (isRevert) active = 'revert';
  else if (isBisect) active = 'bisect';

  return {
    active,
    isMerge,
    isRebase: isRebaseMerge || isRebaseApply,
    isCherryPick,
    isRevert,
    isBisect,
    hasIndexLock,
  };
}
