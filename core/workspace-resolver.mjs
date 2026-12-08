import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, posix, relative, sep } from 'node:path';
import { execFileRaw, resolveRepoContext } from './git-runner.mjs';

const MAX_BLOB_BYTES = 4 * 1024 * 1024;
const MAX_PROTO_DEPTH = 8;
const MAX_CONVERSATION_PAGES = 50;
const CONVERSATION_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const RUN_STATES = new Set(['RUN_STATE_IDLE', 'RUN_STATE_RUNNING', 'RUN_STATE_CANCELLING']);
const utf8 = new TextDecoder('utf-8', { fatal: true });

let DatabaseSync;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {
  // SQLite is optional on older Node versions.
}

export function parseWorkspaceUri(uri) {
  if (typeof uri !== 'string' || !/^(file|vscode-remote):\/\//i.test(uri)) return null;
  try {
    const url = new URL(uri);
    const isRemote = url.protocol === 'vscode-remote:';
    if (url.username || url.password || url.port || url.search || url.hash) return null;
    if (isRemote ? !url.hostname : url.hostname !== '') return null;
    if (!url.pathname.startsWith('/') || /%2f/i.test(url.pathname)) return null;
    let path = decodeURIComponent(url.pathname);
    if (path.includes('\0') || path.includes('\\') || (!isRemote && path.startsWith('//'))) return null;
    if (!isRemote && /^\/[a-zA-Z]:\//.test(path)) path = path.slice(1);
    if (path !== '/' && !/^[a-zA-Z]:\/$/.test(path)) path = path.replace(/\/+$/, '');
    return { path, name: posix.basename(path) || path, uri, isRemote };
  } catch {
    return null;
  }
}

// Visit only the requested length-delimited field. Unknown fields never allocate entries.
function visitFields(bytes, depth, visit) {
  if (bytes.length > MAX_BLOB_BYTES || depth > MAX_PROTO_DEPTH) throw new Error('Protobuf size limit');
  let offset = 0;
  function readVarint() {
    let value = 0n;
    for (let i = 0; i < 10 && offset < bytes.length; i++) {
      const byte = bytes[offset++];
      if (i === 9 && byte > 1) break;
      value |= BigInt(byte & 127) << BigInt(i * 7);
      if (byte < 128) return value;
    }
    throw new Error('Invalid protobuf varint');
  }

  while (offset < bytes.length) {
    const key = readVarint();
    if (key < 8n || key > 0xffffffffn) throw new Error('Invalid protobuf field');
    const wire = Number(key & 7n);
    if (wire === 0) {
      readVarint();
      continue;
    }
    if (wire !== 1 && wire !== 2 && wire !== 5) throw new Error('Unsupported protobuf wire type');
    const length = wire === 2 ? Number(readVarint()) : wire === 1 ? 8 : 4;
    const end = offset + length;
    if (end > bytes.length) throw new Error('Truncated protobuf field');
    if (wire === 2) visit(Number(key >> 3n), offset, end);
    offset = end;
  }
}

function decodeWorkspaceUris(bytes) {
  const uris = new Set();
  // Trajectory metadata field 1 contains repeated workspace records.
  visitFields(bytes, 1, (field, start, end) => {
    if (field !== 1) return;
    const entry = bytes.subarray(start, end);
    let primary = '';
    let fallback = '';
    visitFields(entry, 2, (number, from, to) => {
      if (number === 1) primary = utf8.decode(entry.subarray(from, to));
      if (number === 2) fallback = utf8.decode(entry.subarray(from, to));
    });
    const uri = primary || fallback;
    if (!uri) throw new Error('Missing workspace URI');
    uris.add(uri);
  });
  return [...uris];
}

export function readConversationWorkspaceFromDb(appDataDir, conversationId) {
  if (!DatabaseSync || typeof appDataDir !== 'string' || !appDataDir ||
      typeof conversationId !== 'string' || !CONVERSATION_ID.test(conversationId)) return null;

  let db;
  try {
    db = new DatabaseSync(join(appDataDir, 'conversations', `${conversationId}.db`), { readOnly: true });
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=500;');
    // Apply the limit before SQLite copies the BLOB into JS memory.
    const row = db.prepare(`
      SELECT data FROM trajectory_metadata_blob
      WHERE id = 'main' AND typeof(data) = 'blob' AND length(data) <= ?
    `).get(MAX_BLOB_BYTES);
    if (!row) return null;
    const workspaceUris = decodeWorkspaceUris(row.data);
    const workspaces = workspaceUris.map(parseWorkspaceUri);
    if (workspaces.includes(null)) return null;
    return { workspaceUris, workspaces, source: 'sqlite', isRemote: workspaces.some((w) => w.isRemote) };
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

export async function queryConversationService(method, body, { lsAddress, csrfToken, timeoutMs = 6000 } = {}) {
  if (typeof lsAddress !== 'string' || !lsAddress || /[/?#@\\\s]/.test(lsAddress) ||
      typeof method !== 'string' || !/^[A-Z][A-Za-z0-9]*$/.test(method)) {
    throw new Error('Invalid ConversationService address or method');
  }
  const response = await fetch(`http://${lsAddress}/product.v1.ConversationService/${method}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': csrfToken ?? '',
    },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`ConversationService ${method} failed (HTTP ${response.status})`);
  return response.json();
}

function normalizeRunState(state) {
  return RUN_STATES.has(state) ? state : 'UNKNOWN';
}

function conversationProjectId(entry) {
  return entry?.metadata?.projectId ?? entry?.projectId ?? null;
}

function conversationRunState(entry, fallback) {
  return normalizeRunState(entry?.state?.runState ?? entry?.runState ?? fallback);
}

function conversationTitle(entry) {
  return entry?.annotations?.title ?? entry?.title ?? entry?.state?.summary ?? '';
}

async function checkoutContext(path) {
  // A Windows file URI must never resolve relative to the working directory on POSIX.
  if (process.platform !== 'win32' && /^[a-zA-Z]:\//.test(path)) return null;
  let canonical;
  try {
    canonical = await realpath(path);
    if (!(await stat(canonical)).isDirectory()) return null;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
  let ctx;
  try {
    ctx = await resolveRepoContext(canonical);
  } catch (error) {
    if (error.exitCode === 128) {
      // Git uses 128 for several failures. Check the diagnostic in a fixed locale.
      const { stderr } = await execFileRaw('git', ['rev-parse', '--git-dir'], {
        cwd: canonical, env: { LC_ALL: 'C' }, timeout: 5000, allowExitCodes: [0, 128],
      });
      if (/^fatal: not a git repository\b/.test(stderr)) return null;
    }
    throw error;
  }
  if (ctx.isBare || ctx.repoRoot === ctx.gitDir) return null;
  const repoRoot = await realpath(ctx.repoRoot);
  const fromRoot = relative(repoRoot, canonical);
  if (isAbsolute(fromRoot) || fromRoot === '..' || fromRoot.startsWith(`..${sep}`)) {
    throw new Error('Git checkout does not contain the workspace');
  }
  return { repoRoot, commonGitDir: await realpath(ctx.commonGitDir) };
}

// The optional fetcher uses the same (method, body, options) contract as the service client.
export async function resolveConversationWorkspace(conversationId, opts = {}) {
  const { fetcher = queryConversationService, appDataDir, workspaceUris } = opts;
  let conversation;
  if (typeof conversationId === 'string' && CONVERSATION_ID.test(conversationId) && (opts.fetcher || opts.lsAddress)) {
    try {
      const response = await fetcher('GetConversation', { conversationId }, opts);
      conversation = response?.conversation ?? response;
      const responseId = conversation?.id ?? conversation?.conversationId;
      if (responseId != null && responseId !== conversationId) conversation = undefined;
    } catch {
      // A missing service binding can still be recovered from this conversation's database.
    }
  }

  const projectId = opts.projectId ?? conversationProjectId(conversation);
  const runState = conversationRunState(conversation, opts.runState);
  const title = conversationTitle(conversation);
  const uris = workspaceUris ?? conversation?.workspaceUris;
  let workspaces;
  if (projectId === 'outside-of-project' || conversationId === 'outside-of-project') {
    workspaces = [];
  } else if (Array.isArray(uris)) {
    workspaces = [...new Set(uris)].map(parseWorkspaceUri);
  } else if (uris == null) {
    workspaces = readConversationWorkspaceFromDb(appDataDir, conversationId)?.workspaces;
  }

  let kind = 'unknown';
  const allowedRoots = new Set();
  if (workspaces?.some((w) => w?.isRemote)) kind = 'remote';
  else if (workspaces && !workspaces.includes(null)) {
    kind = workspaces.length === 0 ? 'empty' : workspaces.length === 1 ? 'bound' : 'multi-root';
    for (const workspace of workspaces) {
      try {
        const checkout = await checkoutContext(workspace.path);
        if (checkout) allowedRoots.add(checkout.repoRoot);
      } catch {
        // A workspace can be a local folder without a Git checkout.
      }
    }
  }
  return { kind, conversationId, projectId, runState, title, workspaces: workspaces?.filter(Boolean) ?? [], allowedRoots: [...allowedRoots] };
}

export async function checkCheckoutActivity(repoRoot, opts = {}) {
  const { fetcher = queryConversationService, appDataDir } = opts;
  const runningConversations = [];
  const result = (reason, indeterminate = false) => ({
    safe: !indeterminate && runningConversations.length === 0,
    runningConversations,
    indeterminate,
    reason,
  });
  const target = await checkoutContext(repoRoot).catch(() => null);
  if (!target) return result('Unable to resolve the target Git checkout.', true);

  const pageTokens = new Set();
  let pageToken;
  let indeterminate = false;
  for (let pageNumber = 1; pageNumber <= MAX_CONVERSATION_PAGES; pageNumber++) {
    let page;
    try {
      page = await fetcher('ListConversations', pageToken ? { pageToken } : {}, opts);
    } catch {
      return result('ConversationService ListConversations is unavailable.', true);
    }
    if (!Array.isArray(page?.conversations)) return result('Invalid conversation list.', true);

    for (const entry of page.conversations) {
      const id = entry?.id ?? entry?.conversationId;
      const runState = conversationRunState(entry);
      if (runState === 'RUN_STATE_IDLE' || conversationProjectId(entry) === 'outside-of-project') continue;
      const workspaces = Array.isArray(entry?.workspaceUris)
        ? entry.workspaceUris.map(parseWorkspaceUri)
        : entry?.workspaceUris == null ? readConversationWorkspaceFromDb(appDataDir, id)?.workspaces : undefined;
      if (!workspaces || workspaces.includes(null)) indeterminate = true;

      for (const workspace of workspaces ?? []) {
        if (!workspace || workspace.isRemote) continue;
        let checkout;
        try {
          checkout = await checkoutContext(workspace.path);
        } catch {
          indeterminate = true;
          continue;
        }
        if (!checkout || (checkout.repoRoot !== target.repoRoot && checkout.commonGitDir !== target.commonGitDir)) continue;
        if (runState === 'UNKNOWN') indeterminate = true;
        else if (!runningConversations.some((item) => item.id === id)) {
          runningConversations.push({ id, title: conversationTitle(entry), runState });
        }
        break;
      }
    }

    pageToken = page.nextPageToken;
    if (!pageToken) break;
    if (typeof pageToken !== 'string' || pageTokens.has(pageToken)) {
      return result('Invalid conversation pagination token.', true);
    }
    if (pageNumber === MAX_CONVERSATION_PAGES) return result('Conversation pagination limit reached.', true);
    pageTokens.add(pageToken);
  }

  if (runningConversations.length) return result('An active conversation is using this checkout.', indeterminate);
  if (indeterminate) return result('Unable to verify conversation workspace or run state.', true);
  return result(null);
}
