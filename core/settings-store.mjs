import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { randomBytes } from 'node:crypto';

export const DEFAULT_SETTINGS = Object.freeze({
  language: 'zh-CN',
  worktreeLocation: 'sibling', // 'sibling' | 'inside' | 'global'
  worktreeSharedAssets: ['.env', '.env.local', '.env.development'],
  worktreeAutoLinkNodeModules: false,
  protectedBranches: ['main', 'master', 'production', 'release'],
  shipDefaultMode: 'commit_push_pr', // 'commit' | 'commit_push' | 'commit_push_pr'
  shipAutoStageAll: true,
  shipDraftPr: false,
  shipStripCoAuthor: true,
  shipAutoPullRebase: true,
  diffMode: 'unified', // 'unified' | 'split'
  autoFetchIntervalSec: 0, // 0 = manual/on-demand only (zero surprise network traffic)
  pinnedRepos: [],
  recentRepos: [],
  customForges: [], // [{ host: 'git.corp.com', type: 'gitlab' | 'github' | 'gitea', prUrlTemplate?: string }]
});

export function resolveDataDir(explicitDir = '') {
  if (explicitDir && explicitDir.trim()) return resolve(explicitDir.trim());
  if (process.env.GIT_COCKPIT_DATA_DIR) return resolve(process.env.GIT_COCKPIT_DATA_DIR);
  if (process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR) return resolve(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR);
  return join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'git-cockpit');
}

export function atomicWriteJson(filePath, data) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, filePath);
}

export class SettingsStore {
  constructor(dataDir = resolveDataDir()) {
    this.dataDir = resolve(dataDir);
    this.filePath = join(this.dataDir, 'settings.json');
    this._cache = null;
  }

  get() {
    if (this._cache) return { ...this._cache };
    let loaded = {};
    if (existsSync(this.filePath)) {
      try {
        loaded = JSON.parse(readFileSync(this.filePath, 'utf8')) || {};
      } catch {
        loaded = {};
      }
    }
    this._cache = sanitizeSettings({ ...DEFAULT_SETTINGS, ...loaded });
    return { ...this._cache };
  }

  update(patch) {
    const current = this.get();
    const next = sanitizeSettings({ ...current, ...(patch && typeof patch === 'object' ? patch : {}) });
    this._cache = next;
    try {
      atomicWriteJson(this.filePath, next);
    } catch {
      // Keep in-memory settings even on read-only fs
    }
    return { ...next };
  }

  recordRecentRepo(repoPath) {
    if (!repoPath || typeof repoPath !== 'string') return this.get();
    const abs = resolve(repoPath);
    const current = this.get();
    const recent = [abs, ...current.recentRepos.filter((r) => r !== abs)].slice(0, 20);
    return this.update({ recentRepos: recent });
  }

  togglePinRepo(repoPath) {
    const abs = resolve(repoPath);
    const current = this.get();
    const exists = current.pinnedRepos.includes(abs);
    const pinnedRepos = exists
      ? current.pinnedRepos.filter((r) => r !== abs)
      : [abs, ...current.pinnedRepos].slice(0, 30);
    return this.update({ pinnedRepos });
  }
}

function sanitizeSettings(raw) {
  const out = { ...DEFAULT_SETTINGS };
  if (typeof raw.language === 'string' && raw.language) out.language = raw.language;
  if (['sibling', 'inside', 'global'].includes(raw.worktreeLocation)) {
    out.worktreeLocation = raw.worktreeLocation;
  }
  if (Array.isArray(raw.worktreeSharedAssets)) {
    out.worktreeSharedAssets = raw.worktreeSharedAssets
      .filter((s) => typeof s === 'string' && s.trim() && !s.includes('..'))
      .slice(0, 30);
  }
  if (typeof raw.worktreeAutoLinkNodeModules === 'boolean') {
    out.worktreeAutoLinkNodeModules = raw.worktreeAutoLinkNodeModules;
  }
  if (Array.isArray(raw.protectedBranches)) {
    out.protectedBranches = raw.protectedBranches
      .filter((s) => typeof s === 'string' && s.trim())
      .slice(0, 30);
  }
  if (['commit', 'commit_push', 'commit_push_pr'].includes(raw.shipDefaultMode)) {
    out.shipDefaultMode = raw.shipDefaultMode;
  }
  for (const key of ['shipAutoStageAll', 'shipDraftPr', 'shipStripCoAuthor', 'shipAutoPullRebase']) {
    if (typeof raw[key] === 'boolean') out[key] = raw[key];
  }
  if (['unified', 'split'].includes(raw.diffMode)) out.diffMode = raw.diffMode;
  if (Number.isFinite(Number(raw.autoFetchIntervalSec)) && Number(raw.autoFetchIntervalSec) >= 0) {
    out.autoFetchIntervalSec = Math.min(3600, Math.floor(Number(raw.autoFetchIntervalSec)));
  }
  if (Array.isArray(raw.pinnedRepos)) {
    out.pinnedRepos = [...new Set(raw.pinnedRepos.filter((s) => typeof s === 'string' && s.trim()))].slice(0, 30);
  }
  if (Array.isArray(raw.recentRepos)) {
    out.recentRepos = [...new Set(raw.recentRepos.filter((s) => typeof s === 'string' && s.trim()))].slice(0, 20);
  }
  if (Array.isArray(raw.customForges)) {
    out.customForges = raw.customForges
      .filter((f) => f && typeof f.host === 'string' && f.host.trim())
      .map((f) => ({
        host: f.host.trim().toLowerCase(),
        type: typeof f.type === 'string' ? f.type : 'custom',
        prUrlTemplate: typeof f.prUrlTemplate === 'string' ? f.prUrlTemplate : '',
      }))
      .slice(0, 30);
  }
  return out;
}
