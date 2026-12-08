import { lstatSync, readdirSync, realpathSync, watch } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { EventEmitter } from 'node:events';
import { withCanonicalDirectory } from './fs-safe.mjs';
import { resolveRepoContext } from './git-runner.mjs';
import { invalidateRepoSnapshot, waitForRepoSnapshots } from './repo-service.mjs';

const DEBOUNCE_MS = 120;
const MAX_WAIT_MS = 450;
const IDLE_CLOSE_MS = 60_000;
const MAX_DIRECTORY_WATCHES = 512;
const IGNORED_DIRECTORIES = new Set([
  '.git', 'node_modules', 'dist', 'build', 'target', '.venv', 'venv',
  '__pycache__', '.next', '.nuxt', '.cache', 'vendor', 'coverage',
]);

export class RepoWatcherManager extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(128);
    this.entries = new Map();
    this.commonEntries = new Map();
    this.directoryWatches = 0;
  }

  async subscribe(repoPath) {
    const ctx = await resolveRepoContext(repoPath);
    const key = realpathSync(ctx.repoRoot);
    let entry = this.entries.get(key);
    if (!entry) {
      const commonKey = realpathSync(ctx.commonGitDir);
      const common = this.commonEntries.get(commonKey) || this.watchCommonDir(commonKey);
      entry = {
        repoRoot: key, snapshotRoot: ctx.repoRoot, common, refs: 0, idleTimer: null,
        timer: null, maxTimer: null, pending: '', running: false, trailing: '',
      };
      this.entries.set(key, entry);
      common.worktrees.add(entry);
      if (ctx.gitDir !== ctx.commonGitDir) {
        entry.gitdir = this.watchDirectory(ctx.gitDir, (_event, name) => this.schedule(entry, `gitdir:${name}`),
          { ignoreLockFiles: true });
      }
      if (!ctx.isBare) {
        entry.tree = this.watchTree(key, (name) => this.schedule(entry, `worktree:${name}`),
          { ignored: IGNORED_DIRECTORIES });
      }
    }

    entry.refs++;
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
    let released = false;
    return {
      repoRoot: key,
      release: () => {
        if (released) return;
        released = true;
        this.release(key);
      },
    };
  }

  watchDirectory(path, onEvent, { children = false, ignoreLockFiles = false } = {}) {
    if (this.directoryWatches >= MAX_DIRECTORY_WATCHES) return undefined;
    try {
      const start = (target, stat) => {
        if (!stat.isDirectory()) return undefined;
        const entries = children ? readdirSync(target, { withFileTypes: true }) : [];
        const watcher = watch(target, { persistent: false }, (event, filename) => {
          const name = String(filename || '');
          if (ignoreLockFiles && name.endsWith('.lock')) return;
          onEvent(event, name);
        });
        this.directoryWatches++;
        let open = true;
        const close = () => {
          if (!open) return;
          open = false;
          this.directoryWatches--;
          watcher.close();
        };
        watcher.on('error', close);
        watcher.on('close', close);
        return { close, stat, entries, get open() { return open; } };
      };
      if (process.platform === 'linux') return withCanonicalDirectory(path, start);
      if (realpathSync(path) !== path) return undefined;
      return start(path, lstatSync(path));
    } catch (err) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EMFILE', 'ENFILE', 'ENOSPC', 'ENOSYS'].includes(err.code)) throw err;
      return undefined;
    }
  }

  watchTree(root, onChange, { ignored = new Set(), rootChildren, ignoreLockFiles = false } = {}) {
    const watchers = new Map();
    const remove = (path) => {
      for (const [dir, current] of watchers) {
        const rel = relative(path, dir);
        if (rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel))) {
          current.close();
          watchers.delete(dir);
        }
      }
    };
    const scan = (path) => {
      let stat;
      try {
        stat = lstatSync(path, { throwIfNoEntry: false });
        if (stat?.isDirectory() && realpathSync(path) !== path) stat = undefined;
      } catch (err) {
        if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP'].includes(err.code)) throw err;
      }
      const old = watchers.get(path);
      if (old?.open && old.stat.ino === stat?.ino && old.stat.dev === stat?.dev) return;
      if (old) remove(path);
      if (!stat?.isDirectory()) return;
      const watcher = this.watchDirectory(path, (event, name) => {
        if (name && (ignored.has(name) || name.endsWith('.tmp') || name.endsWith('.swp'))) return;
        if (path === root && rootChildren && name && !rootChildren.has(name)) return;
        if (event === 'rename') {
          if (name && !name.includes('/') && !name.includes('\\')) scan(join(path, name));
          else if (!name) {
            remove(path);
            scan(path);
          }
        }
        onChange(relative(root, join(path, name)) || 'update');
      }, { children: true, ignoreLockFiles });
      if (!watcher) return;
      watchers.set(path, watcher);
      for (const item of watcher.entries) {
        if (this.directoryWatches >= MAX_DIRECTORY_WATCHES) break;
        if (!item.isDirectory() || ignored.has(item.name)) continue;
        if (path !== root || !rootChildren || rootChildren.has(item.name)) scan(join(path, item.name));
      }
      watcher.entries.length = 0;
    };
    scan(root);
    return () => remove(root);
  }

  watchCommonDir(key) {
    const common = { key, worktrees: new Set(), refs: null, worktreeMetadata: null };
    const notify = (name) => {
      for (const entry of common.worktrees) this.schedule(entry, `gitdir:${name}`);
    };
    const metadataOptions = { ignoreLockFiles: true };
    const watchRefs = () => this.watchTree(join(key, 'refs'), (name) => notify(`refs/${name}`),
      { ...metadataOptions, rootChildren: new Set(['heads', 'remotes']) });
    const watchWorktrees = () => this.watchDirectory(join(key, 'worktrees'),
      (_event, name) => notify(`worktrees/${name}`), metadataOptions);
    common.root = this.watchDirectory(key, (event, name) => {
      if (event === 'rename' && name === 'refs') {
        common.refs();
        common.refs = watchRefs();
      }
      if (event === 'rename' && name === 'worktrees') {
        common.worktreeMetadata?.close();
        common.worktreeMetadata = watchWorktrees();
      }
      notify(name || 'update');
    }, metadataOptions);
    common.refs = watchRefs();
    common.worktreeMetadata = watchWorktrees();
    this.commonEntries.set(key, common);
    return common;
  }

  schedule(entry, reason) {
    if (entry.timer) entry.trailing = reason;
    else {
      entry.maxTimer = setTimeout(() => this.flush(entry), MAX_WAIT_MS);
      entry.maxTimer.unref();
    }
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => this.flush(entry), DEBOUNCE_MS);
    entry.timer.unref();
    if (!entry.trailing) this.requestRefresh(entry, reason);
  }

  flush(entry) {
    clearTimeout(entry.timer);
    clearTimeout(entry.maxTimer);
    entry.timer = entry.maxTimer = null;
    const reason = entry.trailing;
    entry.trailing = '';
    if (reason) this.requestRefresh(entry, reason);
  }

  requestRefresh(entry, reason) {
    entry.pending = reason;
    if (!entry.running) void this.refresh(entry);
  }

  async refresh(entry) {
    entry.running = true;
    try {
      while (entry.pending && this.entries.get(entry.repoRoot) === entry) {
        const reason = entry.pending;
        entry.pending = '';
        invalidateRepoSnapshot(entry.snapshotRoot);
        const change = { repoRoot: entry.repoRoot, reason, ts: Date.now() };
        await Promise.allSettled(this.rawListeners('change').map(async (listener) => listener.call(this, change)));
        // The sidecar starts its snapshot inside a fire-and-forget listener.
        await waitForRepoSnapshots(entry.repoRoot);
      }
    } finally {
      entry.running = false;
    }
  }

  release(repoRoot) {
    const entry = this.entries.get(resolve(repoRoot));
    if (!entry) return;
    entry.refs = Math.max(0, entry.refs - 1);
    if (entry.refs === 0 && !entry.idleTimer) {
      entry.idleTimer = setTimeout(() => this.destroyEntry(entry.repoRoot), IDLE_CLOSE_MS);
      entry.idleTimer.unref();
    }
  }

  destroyEntry(repoRoot) {
    const entry = this.entries.get(repoRoot);
    if (!entry) return;
    this.entries.delete(repoRoot);
    clearTimeout(entry.timer);
    clearTimeout(entry.maxTimer);
    clearTimeout(entry.idleTimer);
    entry.tree?.();
    entry.gitdir?.close();
    const { common } = entry;
    common.worktrees.delete(entry);
    if (!common.worktrees.size) {
      common.root?.close();
      common.refs();
      common.worktreeMetadata?.close();
      this.commonEntries.delete(common.key);
    }
  }

  closeAll() {
    for (const key of this.entries.keys()) this.destroyEntry(key);
  }
}
