import { execFileSync } from 'node:child_process';
import { constants, existsSync } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { homedir, release } from 'node:os';
import { posix, win32 } from 'node:path';
import { createNativeActionDispatcher, sanitizeActionError } from './native-actions.mjs';
import {
  ALLOWED_NATIVE_ACTIONS, CHUNK_MAX_CHARS, HEARTBEAT_INTERVAL_MS, LEASE_TTL_MS,
  NATIVE_BINDING_NAME, NATIVE_GLOBAL_NAME, splitReplyChunks,
} from './native-protocol.mjs';

const PROBE_MS = 10_000;
const COMMAND_MS = 2_000;
const MAX_FRAME_CHARS = 512 * 1024;
const MAX_REQUEST_CHARS = 64 * 1024;
const MAX_REPLY_BYTES = 8 * 1024 * 1024;
const MAX_QUEUE_BYTES = 16 * 1024 * 1024;
const MAX_PENDING = 12;
const MAX_TARGETS = 32;
const allowed = new Set(ALLOWED_NATIVE_ACTIONS);
const overlayActions = new Map(Object.entries({
  'branch/switch': 'switchBranch', 'branch/create': 'createBranch', 'branch/delete': 'deleteBranch',
  'branch/merge': 'mergeBranch', 'branch/rebase': 'rebaseBranch', 'worktree/create': 'createWorktree',
  'worktree/remove': 'removeWorktree', 'worktree/prune': 'pruneWorktrees',
  'checkpoint/create': 'createCheckpoint', 'checkpoint/restore': 'restoreCheckpoint',
  'checkpoint/delete': 'deleteCheckpoint', 'conflict/resolve': 'resolveConflict', 'operation/control': 'controlOp',
}));
const overlaySnapshotActions = new Set(['stage', 'unstage', 'hunk', 'discard', 'switchBranch', 'createBranch',
  'deleteBranch', 'mergeBranch', 'rebaseBranch', 'createWorktree', 'removeWorktree', 'pruneWorktrees',
  'createCheckpoint', 'restoreCheckpoint', 'deleteCheckpoint', 'resolveConflict', 'controlOp', 'stash', 'fetch', 'pull', 'push']);
const receiver = `globalThis.${NATIVE_GLOBAL_NAME}`;
const hubPath = /^\/(?:hub|c\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}|customizations|automations)(?:\/|$)/;
const hubTitle = /(?:^| - )(?:Antigravity(?: Hub)?)(?:\s*(?:\([^)]+\)|\[[^\]]+\]))?$/i;
const devtoolsPath = /^\/(?:devtools|json)(?:\/|$)/i;
const noOp = () => {};
let wslAppData;

function windowsAppDataInWsl(env) {
  let appData = env.APPDATA;
  if (!appData && env === process.env) {
    wslAppData ??= (() => {
      try {
        return execFileSync('cmd.exe', ['/d', '/c', 'echo %APPDATA%'], {
          encoding: 'utf8', timeout: 750, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
      } catch { return ''; }
    })();
    appData = wslAppData;
  }
  if (appData?.startsWith('/')) return appData;
  const drive = appData?.match(/^([a-z]):[\\/](.+)$/i);
  return drive ? `/mnt/${drive[1].toLowerCase()}/${drive[2].replaceAll('\\', '/')}` : '';
}

export function resolveDevToolsPortFile({ platform = process.platform, env = process.env, home = homedir(),
  wsl = Boolean(env.WSL_DISTRO_NAME || env.WSL_INTEROP || (env === process.env && /microsoft/i.test(release()))) } = {}) {
  if (env.ANTIGRAVITY_CDP_PORT_FILE) return env.ANTIGRAVITY_CDP_PORT_FILE;
  const path = platform === 'win32' ? win32 : posix;
  const filename = 'DevToolsActivePort';
  if (env.ANTIGRAVITY_USER_DATA_DIR) return path.join(env.ANTIGRAVITY_USER_DATA_DIR, filename);
  if (platform === 'win32') return path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Antigravity', filename);
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Antigravity', filename);
  const linuxFile = path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'Antigravity', filename);
  if (wsl && !existsSync(linuxFile) && !(env.SSH_CONNECTION || env.SSH_CLIENT)) {
    const appData = windowsAppDataInWsl(env);
    if (appData) return path.join(appData, 'Antigravity', filename);
  }
  return linuxFile;
}

function parseHubUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && ['127.0.0.1', 'localhost'].includes(url.hostname) &&
        !url.username && !url.password && !devtoolsPath.test(url.pathname)) return url;
  } catch {}
  return null;
}

function isHubTarget(target) {
  if (target?.type !== 'page') return false;
  const url = parseHubUrl(target.url);
  return Boolean(url && (hubPath.test(url.pathname) || hubTitle.test(target.title ?? '')));
}

function createCdpConnection(url, onEvent, onClose) {
  const socket = new WebSocket(url);
  const pending = new Map();
  let nextId = 0;
  let releaseOpen;
  const opened = new Promise((resolve) => { releaseOpen = resolve; });
  const deadline = setTimeout(() => close(), COMMAND_MS);
  deadline.unref();
  let closed = false;

  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(deadline);
    releaseOpen(false);
    socket.removeEventListener('open', handleOpen);
    socket.removeEventListener('message', handleMessage);
    socket.removeEventListener('close', close);
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error('CDP disconnected'));
    }
    pending.clear();
    if (socket.readyState < 2) socket.close();
    onClose();
  }

  function handleOpen() {
    clearTimeout(deadline);
    releaseOpen(true);
  }

  function handleMessage(event) {
    if (typeof event.data !== 'string' || event.data.length > MAX_FRAME_CHARS) return;
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    if (!message || typeof message !== 'object') return;
    if (!Object.hasOwn(message, 'id')) {
      onEvent(message);
      return;
    }
    const request = pending.get(message.id);
    if (!request || request.sessionId !== message.sessionId) return;
    pending.delete(message.id);
    clearTimeout(request.timer);
    if (message.error) request.reject(new Error('CDP command failed'));
    else request.resolve(message.result ?? {});
  }

  function command(method, params = {}, sessionId) {
    if (closed || socket.readyState !== 1 || pending.size >= 256 || socket.bufferedAmount >= MAX_QUEUE_BYTES) {
      return Promise.reject(new Error('CDP unavailable'));
    }
    return new Promise((resolve, reject) => {
      const id = ++nextId;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('CDP command timed out'));
      }, COMMAND_MS);
      timer.unref();
      pending.set(id, { resolve, reject, timer, sessionId });
      try { socket.send(JSON.stringify({ id, method, params, sessionId })); } catch { close(); }
    });
  }

  socket.addEventListener('open', handleOpen, { once: true });
  socket.addEventListener('message', handleMessage);
  socket.addEventListener('close', close, { once: true });
  socket.addEventListener('error', close, { once: true });
  return { opened, command, close };
}

export function createNativeCdpBridge({ watcher, settingsStore, dataDir,
  overlayScriptPath = new URL('./dist/native-overlay.iife.js', import.meta.url), dispatcher } = {}) {
  const dispatch = typeof dispatcher === 'function' ? dispatcher :
    dispatcher?.dispatch?.bind(dispatcher) ?? createNativeActionDispatcher({ settingsStore, dataDir });
  const registry = dispatcher?.registry ?? dispatch.registry;
  const targets = new Map();
  const sessions = new Map();
  let running = false;
  let closing;
  let probing;
  let connection;
  let overlay;
  let pollTimer;
  let heartbeatTimer;

  function clearBinding(target) {
    target.watchRelease?.();
    target.watchRelease = null;
    target.binding = null;
    target.queuedSummaries.clear();
  }

  function invalidate(target, keepContext = false) {
    target.navGen++;
    target.retryInstallAt = Date.now() + HEARTBEAT_INTERVAL_MS;
    registry?.revokeStaleNav(target.id, target.navGen);
    if (!keepContext) target.context = null;
    clearBinding(target);
  }

  function clearTarget(target) {
    invalidate(target);
    registry?.revokeByTarget(target.id);
    targets.delete(target.id);
    sessions.delete(target.sessionId);
  }

  function current(target, navGen, context) {
    return running && targets.get(target.id) === target && !target.removing &&
      target.navGen === navGen && target.context === context && context != null &&
      target.frameUrl?.origin === target.origin && isHubTarget(target.info);
  }

  function evaluate(target, context, expression) {
    const executionContext = context.uniqueId ? { uniqueContextId: context.uniqueId } : { contextId: context.id };
    return target.connection.command('Runtime.evaluate', {
      expression, ...executionContext, silent: true, returnByValue: true,
    }, target.sessionId);
  }

  function enqueue(target, source, bytes, send) {
    if (!source.isCurrent() || target.queuedBytes + bytes > MAX_QUEUE_BYTES || target.queuedCount >= 32) return;
    target.queuedBytes += bytes;
    target.queuedCount++;
    target.queue = target.queue.then(async () => {
      if (source.isCurrent()) await send();
    }).catch(noOp).finally(() => {
      target.queuedBytes -= bytes;
      target.queuedCount--;
    });
  }

  function reply(target, source, id, wireNavGen, result) {
    const serialize = (payload) => JSON.stringify(source.overlayWire
      ? payload?.ok === false
        ? { ...payload, id, navGen: wireNavGen, error: payload.error ?? payload.reason }
        : { id, navGen: wireNavGen, ok: true, result: payload }
      : payload ?? null);
    let serialized = serialize(result);
    let bytes = Buffer.byteLength(serialized);
    if (bytes > MAX_REPLY_BYTES) {
      serialized = serialize({ ok: false, code: 'REPLY_TOO_LARGE', error: 'Native reply exceeded the size limit' });
      bytes = Buffer.byteLength(serialized);
    }
    enqueue(target, source, bytes, async () => {
      if (bytes <= CHUNK_MAX_CHARS) {
        const args = source.overlayWire ? serialized : `${JSON.stringify(id)},${wireNavGen},${serialized}`;
        await evaluate(target, source.context, `${receiver}?.receiveReply(${args})`);
        return;
      }
      const chunks = splitReplyChunks(serialized);
      for (const [index, data] of chunks.entries()) {
        if (!source.isCurrent()) break;
        const args = source.overlayWire ? JSON.stringify({ id, navGen: wireNavGen, index, total: chunks.length, data })
          : `${JSON.stringify(id)},${wireNavGen},${index},${chunks.length},${JSON.stringify(data)}`;
        await evaluate(target, source.context, `${receiver}?.receiveChunk(${args})`);
      }
    });
  }

  function liveBinding(target, binding) {
    if (binding !== target.binding || !binding.source.isCurrent()) return false;
    if (binding.expiresAt > Date.now()) return true;
    clearBinding(target);
    return false;
  }

  function push(target, binding, event, data, repoRoot) {
    if (!liveBinding(target, binding)) return;
    const payload = JSON.stringify({ navGen: binding.wireNavGen, event, data });
    enqueue(target, binding.source, Buffer.byteLength(payload), async () => {
      if (!liveBinding(target, binding) || (repoRoot !== undefined && binding.repoRoot !== repoRoot)) return;
      const result = await evaluate(target, binding.source.context,
        `(()=>{const native=${receiver};if(!native)return false;if(native.receivePush)native.receivePush(${payload});` +
        `else native.receiveReply?.(null,${binding.wireNavGen},${payload});return true;})()`);
      // The overlay's message-object protocol acknowledges the host heartbeat
      // through the CDP evaluation result. Positional clients send heartbeat actions.
      if (event === 'heartbeat' && binding.source.overlayWire && result.result?.value === true &&
          liveBinding(target, binding)) {
        const renewed = await dispatch({ action: 'heartbeat', capabilityId: binding.capabilityId }, binding.source);
        if (renewed?.ok && liveBinding(target, binding)) binding.expiresAt = Date.now() + LEASE_TTL_MS;
      }
    });
  }

  async function watchRepo(target, binding, root) {
    target.watchRelease?.();
    target.watchRelease = null;
    target.queuedSummaries.clear();
    binding.repoRoot = root;
    if (!root || !watcher?.subscribe) return;
    let release;
    const stop = () => release?.();
    target.watchRelease = stop;
    const subscription = await watcher.subscribe(root);
    if (liveBinding(target, binding) && target.watchRelease === stop) release = subscription.release;
    else subscription.release();
  }

  async function handleBinding(target, event) {
    const context = target.context;
    const navGen = target.navGen;
    if (event.name !== NATIVE_BINDING_NAME || context?.id !== event.executionContextId ||
        !current(target, navGen, context) || typeof event.payload !== 'string' ||
        event.payload.length > MAX_REQUEST_CHARS) return;
    let request;
    try { request = JSON.parse(event.payload); } catch { return; }
    if (!request || typeof request !== 'object') return;
    const { id, navGen: wireNavGen } = request;
    const overlayWire = typeof request.op === 'string';
    const action = overlayWire ? overlayActions.get(request.op) ?? request.op : request.action;
    if (typeof id !== 'string' || !id || id.length > 128 || !Number.isSafeInteger(wireNavGen) ||
        wireNavGen < 0 || !allowed.has(action)) return;
    const params = request.params ?? request.payload ?? {};
    if (!params || typeof params !== 'object' || Array.isArray(params)) return;
    const conversationId = target.frameUrl.pathname.match(/^\/c\/([a-zA-Z0-9][a-zA-Z0-9_-]{0,127})(?:\/|$)/)?.[1] ?? '';
    const source = { targetId: target.id, mainFrameId: target.mainFrameId,
      executionContextId: context.id, context, navGen, conversationId, overlayWire,
      isCurrent: () => current(target, navGen, context) };
    const requestedConversation = request.conversationId ?? params.conversationId;
    if (requestedConversation && requestedConversation !== conversationId) {
      reply(target, source, id, wireNavGen, { ok: false, code: 'STALE_NAV', error: 'Conversation changed' });
      return;
    }
    const inflightKey = JSON.stringify([context.id, navGen, id]);
    if (target.inflight.has(inflightKey)) return;
    if ((target.inflight.size >= MAX_PENDING && action !== 'heartbeat') || target.inflight.size >= MAX_PENDING + 1) {
      reply(target, source, id, wireNavGen, { ok: false, code: 'BUSY', error: 'Too many native requests' });
      return;
    }
    target.inflight.set(inflightKey, { action, source });
    const existing = target.binding;
    const bound = existing && wireNavGen === existing.wireNavGen && liveBinding(target, existing) ? existing : null;
    const capabilityId = request.capabilityId ?? params.capabilityId ?? (overlayWire ? bound?.capabilityId : undefined);
    try {
      let result = await dispatch({ action, capabilityId, params: { ...params, conversationId,
        navGen } }, source);
      if (overlayWire && result?.code === 'CONFIRM_REQUIRED' && !result.confirmToken && source.isCurrent()) {
        result = await dispatch({ action: 'requestConfirm', capabilityId,
          params: { ...params, targetAction: action } }, source);
        if (params.confirmToken && result?.code === 'CONFIRM_REQUIRED') {
          result = { ...result, reason: '确认已过期或内容已变更，请重新确认。' + (result.reason ? ` ${result.reason}` : '') };
        }
      }
      if (overlayWire && result?.ok !== false && overlaySnapshotActions.has(action) && source.isCurrent()) {
        const root = params.repoPath ?? params.repo ?? bound?.repoRoot;
        const snapshot = await dispatch({ action: 'snapshot', capabilityId, params: { repoPath: root, force: true } }, source);
        if (snapshot?.ok !== false) result = { ...result, snapshot };
      }
      if (!source.isCurrent()) return;
      if (action === 'bind' && result?.capabilityId) {
        clearBinding(target);
        const binding = { capabilityId: result.capabilityId, source, wireNavGen, expiresAt: Date.now() + LEASE_TTL_MS };
        target.binding = binding;
        void watchRepo(target, binding, result.activeRepo).catch(noOp);
        if (overlayWire) result = { ...result, repoRoot: result.activeRepo };
      } else if (action === 'heartbeat' && result?.ok === true && capabilityId === target.binding?.capabilityId) {
        target.binding.expiresAt = Date.now() + LEASE_TTL_MS;
      } else if (overlayWire && action === 'snapshot' && params.focus === true && result?.ok !== false &&
          typeof result?.repoRoot === 'string' && bound && capabilityId === bound.capabilityId && liveBinding(target, bound) &&
          result.repoRoot !== bound.repoRoot) {
        void watchRepo(target, bound, result.repoRoot).catch(noOp);
      }
      reply(target, source, id, wireNavGen, result);
    } catch (error) {
      const sanitized = sanitizeActionError(error);
      console.error('[git-cockpit] native action failed:', action, sanitized);
      reply(target, source, id, wireNavGen, { ok: false, code: 'ACTION_FAILED', error: sanitized,
        ...(error?.operationId ? { operationId: error.operationId } : {}) });
    } finally {
      target.inflight.delete(inflightKey);
    }
  }

  function pushRepoSummary(repoRoot, summary) {
    if (repoRoot && typeof repoRoot === 'object') {
      summary = repoRoot.summary ?? repoRoot;
      repoRoot = repoRoot.repoRoot;
    }
    if (!running || typeof repoRoot !== 'string') return;
    for (const target of targets.values()) {
      const binding = target.binding;
      if (binding?.repoRoot !== repoRoot || !liveBinding(target, binding)) continue;
      if (summary !== undefined) {
        push(target, binding, 'pushSummary', summary, repoRoot);
        continue;
      }
      if (target.queuedSummaries.has(repoRoot)) continue;
      const marker = {};
      target.queuedSummaries.set(repoRoot, marker);
      void Promise.resolve().then(() => dispatch({
        action: binding.source.overlayWire ? 'snapshot' : 'summary',
        capabilityId: binding.capabilityId, params: { repoPath: repoRoot, force: true },
      }, binding.source)).then((data) => {
        if (data?.ok !== false && target.queuedSummaries.get(repoRoot) === marker) {
          push(target, binding, 'pushSummary', data, repoRoot);
        }
      }).catch(noOp).finally(() => {
        if (target.queuedSummaries.get(repoRoot) === marker) target.queuedSummaries.delete(repoRoot);
      });
    }
  }

  const onWatchChange = ({ repoRoot }) => pushRepoSummary(repoRoot);

  function injectCurrent(target, forceReinstall = false) {
    const context = target.context;
    const script = forceReinstall ? target.reinstallSource : target.source;
    if (!script || !current(target, target.navGen, context)) return;
    if (forceReinstall) {
      if (target.binding || [...target.inflight.values()].some(
        ({ action, source }) => action === 'bind' && source.isCurrent())) return;
      target.retryInstallAt = Date.now() + HEARTBEAT_INTERVAL_MS;
    }
    void evaluate(target, context, script).catch(noOp);
  }

  function setFrameUrl(target, value) {
    target.frameUrl = parseHubUrl(value);
    if (target.frameUrl?.origin !== target.origin) {
      void detach(target);
    }
  }

  async function detach(target) {
    if (target.removing) return;
    target.removing = true;
    const context = target.context;
    const { connection: conn, sessionId } = target;
    invalidate(target);
    const commands = [];
    if (context) commands.push(evaluate(target, context,
      `(()=>{try{${receiver}?.dispose?.()}finally{Reflect.deleteProperty(globalThis,${JSON.stringify(NATIVE_BINDING_NAME)})}})()`));
    if (target.scriptId) {
      commands.push(conn.command('Page.removeScriptToEvaluateOnNewDocument', { identifier: target.scriptId }, sessionId));
    }
    commands.push(conn.command('Runtime.removeBinding', { name: NATIVE_BINDING_NAME }, sessionId));
    await Promise.allSettled(commands);
    await conn.command('Target.detachFromTarget', { sessionId }).catch(noOp);
    if (targets.get(target.id) === target) clearTarget(target);
  }

  async function attach(info, conn) {
    if (!running || conn !== connection || !isHubTarget(info) || targets.has(info.targetId) ||
        targets.size >= MAX_TARGETS) return;
    const origin = parseHubUrl(info.url).origin;
    const target = { id: info.targetId, info, origin, connection: conn, navGen: 0, context: null,
      queue: Promise.resolve(), queuedBytes: 0, queuedCount: 0, inflight: new Map(), queuedSummaries: new Map() };
    targets.set(info.targetId, target);
    const assertAttached = () => {
      if (!running || conn !== connection || target.removing || targets.get(target.id) !== target) {
        throw new Error('Target unavailable');
      }
    };
    try {
      const { sessionId } = await conn.command('Target.attachToTarget', { targetId: target.id, flatten: true });
      target.sessionId = sessionId;
      if (!sessionId) throw new Error('Target unavailable');
      assertAttached();
      sessions.set(sessionId, target);
      const command = (method, params) => conn.command(method, params, sessionId);
      await command('Page.enable');
      const { frameTree } = await command('Page.getFrameTree');
      assertAttached();
      if (!target.mainFrameId) {
        target.mainFrameId = frameTree.frame.id;
        setFrameUrl(target, frameTree.frame.url);
      }
      assertAttached();
      await command('Runtime.addBinding', { name: NATIVE_BINDING_NAME });
      assertAttached();
      await command('Runtime.enable');
      assertAttached();
      const guardedOverlay = (prepare) => `(()=>{if(window!==window.top||location.origin!==${JSON.stringify(origin)}||` +
        `!${hubPath}.test(location.pathname)&&!${hubTitle}.test(document.title)||` +
        `${devtoolsPath}.test(location.pathname)||!document.documentElement)return;${prepare}\n${overlay}\n})()`;
      target.source = guardedOverlay(`if(${receiver})return;`);
      target.reinstallSource = guardedOverlay(`try{${receiver}?.dispose?.()}catch{}`);
      const { identifier } = await command('Page.addScriptToEvaluateOnNewDocument', { source: target.source });
      target.scriptId = identifier;
      assertAttached();
      injectCurrent(target, !target.binding);
    } catch {
      if (target.sessionId && !target.removing) await detach(target);
      else if (targets.get(target.id) === target && !target.removing) clearTarget(target);
    }
  }

  function handleEvent(conn, { method, params = {}, sessionId }) {
    if (conn !== connection) return;
    const target = sessions.get(sessionId);
    switch (method) {
      case 'Target.targetCreated':
      case 'Target.targetInfoChanged': {
        const info = params.targetInfo;
        const existing = targets.get(info?.targetId);
        if (!existing) void attach(info, conn);
        else if (!isHubTarget(info) || parseHubUrl(info.url)?.origin !== existing.origin) void detach(existing);
        else {
          const titleChanged = existing.info.title !== info.title;
          existing.info = info;
          if (titleChanged && !existing.binding) injectCurrent(existing);
        }
        break;
      }
      case 'Target.targetDestroyed':
      case 'Target.detachedFromTarget': {
        const gone = targets.get(params.targetId) ?? sessions.get(params.sessionId);
        if (gone) clearTarget(gone);
        break;
      }
      case 'Page.frameNavigated': {
        if (!target || !params.frame || params.frame.parentId) break;
        invalidate(target);
        target.mainFrameId = params.frame.id;
        setFrameUrl(target, params.frame.url);
        break;
      }
      case 'Page.domContentEventFired':
        if (target && !target.binding) injectCurrent(target);
        break;
      case 'Page.navigatedWithinDocument':
        if (target && params.frameId === target.mainFrameId) {
          invalidate(target, true);
          setFrameUrl(target, params.url);
        }
        break;
      case 'Runtime.executionContextCreated': {
        const context = params.context;
        if (!target || !context?.auxData?.isDefault || context.auxData.frameId !== target.mainFrameId ||
            context.origin !== target.origin) break;
        if (target.context?.id === context.id && target.context?.uniqueId === context.uniqueId) break;
        if (target.context) invalidate(target);
        target.context = context;
        target.retryInstallAt = Date.now() + HEARTBEAT_INTERVAL_MS;
        injectCurrent(target);
        break;
      }
      case 'Runtime.executionContextDestroyed':
        if (target?.context && (params.executionContextUniqueId
          ? target.context.uniqueId === params.executionContextUniqueId : target.context.id === params.executionContextId)) {
          registry?.revokeByContext(target.id, target.context.id);
          invalidate(target);
        }
        break;
      case 'Runtime.executionContextsCleared':
        if (target) invalidate(target);
        break;
      case 'Runtime.bindingCalled':
        if (target) void handleBinding(target, params).catch(noOp);
        break;
    }
  }

  async function probe() {
    if (!running || connection || typeof WebSocket !== 'function') return;
    const portFile = resolveDevToolsPortFile();
    try {
      const file = await open(portFile, constants.O_RDONLY | (constants.O_NONBLOCK || 0));
      let content;
      try {
        if (!(await file.stat()).isFile()) return;
        const bytes = Buffer.alloc(513);
        const { bytesRead } = await file.read(bytes);
        if (bytesRead === bytes.length) return;
        content = bytes.toString('utf8', 0, bytesRead);
      } finally {
        await file.close();
      }
      const [port, browserPath] = content.trim().split(/\r?\n/);
      if (!/^\d{1,5}$/.test(port) || +port < 1 || +port > 65535 ||
          !/^\/devtools\/browser\/[a-zA-Z0-9_-]+$/.test(browserPath ?? '')) return;
      overlay = await readFile(overlayScriptPath, 'utf8');
      if (!running || connection || !overlay) return;
      const conn = createCdpConnection(`ws://127.0.0.1:${port}${browserPath}`,
        (message) => handleEvent(conn, message), () => {
          if (connection !== conn) return;
          connection = null;
          for (const target of targets.values()) clearTarget(target);
        });
      connection = conn;
      if (!await conn.opened || !running) return;
      await conn.command('Target.setDiscoverTargets', { discover: true });
      const { targetInfos = [] } = await conn.command('Target.getTargets');
      for (const info of targetInfos) void attach(info, conn);
    } catch {
      connection?.close();
    }
  }

  function start() {
    if (running) return probing;
    if (closing) return closing;
    running = true;
    watcher?.on?.('change', onWatchChange);
    const scheduleProbe = () => {
      probing ??= probe().finally(() => { probing = null; });
      return probing;
    };
    pollTimer = setInterval(scheduleProbe, PROBE_MS);
    pollTimer.unref();
    heartbeatTimer = setInterval(() => {
      for (const target of targets.values()) {
        if (target.binding && liveBinding(target, target.binding)) {
          push(target, target.binding, 'heartbeat', { leaseMs: LEASE_TTL_MS });
        } else if (target.reinstallSource && target.context && Date.now() >= target.retryInstallAt) {
          injectCurrent(target, true);
        }
      }
    }, HEARTBEAT_INTERVAL_MS);
    heartbeatTimer.unref();
    return scheduleProbe();
  }

  function health() {
    return { running, connected: Boolean(connection), targets: sessions.size,
      boundTargets: [...targets.values()].filter((target) => target.binding?.expiresAt > Date.now()).length };
  }

  function close() {
    if (closing) return closing;
    running = false;
    clearInterval(pollTimer);
    clearInterval(heartbeatTimer);
    watcher?.off?.('change', onWatchChange);
    closing = (async () => {
      await Promise.allSettled([...sessions.values()].map(detach));
      connection?.close();
      await probing;
      overlay = undefined;
    })();
    return closing;
  }

  return { start, pushRepoSummary, health, close };
}
