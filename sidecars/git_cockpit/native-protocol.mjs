import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';

export const NATIVE_BINDING_NAME = '__gitCockpitNativeHost';
export const NATIVE_GLOBAL_NAME = '__gitCockpitNative';
export const CHUNK_MAX_CHARS = 256 * 1024;
export const LEASE_TTL_MS = 35_000;
export const HEARTBEAT_INTERVAL_MS = 12_000;

export const ALLOWED_NATIVE_ACTIONS = Object.freeze([
  'bind', 'heartbeat', 'summary', 'snapshot', 'diff', 'forge', 'draft', 'stage',
  'unstage', 'hunk', 'discard', 'switchBranch', 'createBranch', 'deleteBranch',
  'mergeBranch', 'rebaseBranch', 'createWorktree', 'removeWorktree', 'pruneWorktrees',
  'ship', 'requestConfirm', 'resolveConflict', 'controlOp', 'createCheckpoint',
  'restoreCheckpoint', 'deleteCheckpoint', 'stash', 'fetch', 'pull', 'push',
  'pinRepo', 'addRepo', 'getSettings', 'updateSettings',
]);

const CONFIRM_TTL_MS = 60_000;
const MAX_CONFIRM_TOKENS = 1024;
const randomId = () => randomBytes(18).toString('base64url');

export function pathWithin(root, path) {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export class CapabilityRegistry {
  #entries = new Map();
  #now;

  constructor({ now = Date.now } = {}) {
    this.#now = now;
  }

  issue({ targetId, mainFrameId, executionContextId, navGen, conversationId, allowedRoots, workspaceKind }) {
    if (!targetId || !mainFrameId || !Number.isSafeInteger(executionContextId) || executionContextId < 1 ||
        !Number.isSafeInteger(navGen) || navGen < 0) {
      throw new TypeError('Invalid native capability source');
    }
    const roots = new Set();
    if (workspaceKind !== 'outside-of-project') {
      for (const root of allowedRoots ?? []) roots.add(realpathSync(root));
    }
    const issuedAt = this.#now();
    this.#removeWhere((entry) => entry.expiresAt <= issuedAt);
    this.revokeByContext(targetId, executionContextId);
    const entry = {
      capabilityId: randomId(), targetId, mainFrameId, executionContextId, navGen,
      conversationId, allowedRoots: roots, workspaceKind, issuedAt, expiresAt: issuedAt + LEASE_TTL_MS,
    };
    this.#entries.set(entry.capabilityId, entry);
    return this.#copy(entry);
  }

  verify({ capabilityId, targetId, mainFrameId, executionContextId, navGen, repoPath, requireWrite = false }) {
    const entry = this.#entries.get(capabilityId);
    if (!entry) return null;
    if (entry.expiresAt <= this.#now()) {
      this.#entries.delete(capabilityId);
      return null;
    }
    if (entry.targetId !== targetId || entry.executionContextId !== executionContextId ||
        entry.navGen !== navGen || (mainFrameId !== undefined && entry.mainFrameId !== mainFrameId)) {
      return null;
    }
    if (requireWrite || repoPath !== undefined) {
      if (!entry.allowedRoots.size || typeof repoPath !== 'string' || !isAbsolute(repoPath)) return null;
      let canonical;
      try { canonical = realpathSync(repoPath); } catch { return null; }
      if (![...entry.allowedRoots].some((root) => pathWithin(root, canonical))) return null;
    }
    return this.#copy(entry);
  }

  renew(source) {
    const entry = this.verify(source);
    if (!entry) return null;
    entry.expiresAt = this.#now() + LEASE_TTL_MS;
    this.#entries.get(entry.capabilityId).expiresAt = entry.expiresAt;
    return entry;
  }

  revokeByContext(targetId, executionContextId) {
    this.#removeWhere((entry) => entry.targetId === targetId && entry.executionContextId === executionContextId);
  }

  revokeByTarget(targetId) {
    this.#removeWhere((entry) => entry.targetId === targetId);
  }

  revokeStaleNav(targetId, navGen) {
    this.#removeWhere((entry) => entry.targetId === targetId && entry.navGen !== navGen);
  }

  #removeWhere(predicate) {
    for (const [id, entry] of this.#entries) if (predicate(entry)) this.#entries.delete(id);
  }

  #copy(entry) {
    return { ...entry, allowedRoots: new Set(entry.allowedRoots) };
  }
}

export class ConfirmTokenStore {
  #entries = new Map();
  #now;

  constructor({ now = Date.now } = {}) {
    this.#now = now;
  }

  issue({ capabilityId, repoRoot, action, targetBranch = '', nonce, intent = '' }) {
    const now = this.#now();
    for (const [token, entry] of this.#entries) if (entry.expiresAt <= now) this.#entries.delete(token);
    if (this.#entries.size >= MAX_CONFIRM_TOKENS) this.#entries.delete(this.#entries.keys().next().value);
    const confirmToken = randomId();
    this.#entries.set(confirmToken, {
      capabilityId, repoRoot, action, targetBranch, nonce: nonce ?? confirmToken, intent,
      expiresAt: now + CONFIRM_TTL_MS,
    });
    return confirmToken;
  }

  consume(confirmToken, { capabilityId, repoRoot, action, targetBranch = '', nonce, intent = '' }) {
    const entry = this.#entries.get(confirmToken);
    if (!entry) return false;
    if (entry.expiresAt <= this.#now()) {
      this.#entries.delete(confirmToken);
      return false;
    }
    if (entry.capabilityId !== capabilityId || entry.repoRoot !== repoRoot || entry.action !== action ||
        entry.targetBranch !== targetBranch || entry.nonce !== (nonce ?? confirmToken) || entry.intent !== intent) {
      return false;
    }
    this.#entries.delete(confirmToken);
    return true;
  }
}

export function splitReplyChunks(serialized, chunkChars = CHUNK_MAX_CHARS) {
  if (!Number.isSafeInteger(chunkChars) || chunkChars < 2 || chunkChars > CHUNK_MAX_CHARS) {
    throw new RangeError('Invalid native reply chunk size');
  }
  const chunks = [];
  for (let start = 0; start < serialized.length;) {
    let end = Math.min(start + chunkChars, serialized.length);
    if (end < serialized.length && /[\uD800-\uDBFF]/.test(serialized[end - 1]) &&
        /[\uDC00-\uDFFF]/.test(serialized[end])) end--;
    chunks.push(serialized.slice(start, end));
    start = end;
  }
  return chunks;
}
