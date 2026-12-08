import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

import {
  commandBus,
  getCommandLogs,
  probeGitCapabilities,
  resolveRepoContext,
} from '../../core/git-runner.mjs';
import {
  applyHunkAction,
  cherryPickCommit,
  commitChanges,
  controlGitOperation,
  createBranch,
  createCheckpoint,
  deleteBranch,
  deleteCheckpoint,
  discardFiles,
  fetchRemote,
  getDraftMessage,
  getRepoDiff,
  getRepoSnapshot,
  getRepoSummary,
  invalidateRepoSnapshot,
  mergeBranch,
  pullBranch,
  pushBranch,
  rebaseBranch,
  renameBranch,
  resolveConflictFile,
  restoreCheckpoint,
  revertCommit,
  shipChanges,
  stageFiles,
  stashOp,
  switchBranch,
  undoLastCommitSoft,
  unstageFiles,
} from '../../core/repo-service.mjs';
import {
  createWorktree,
  discoverRepositories,
  pruneWorktrees,
  removeWorktree,
} from '../../core/worktree-service.mjs';
import {
  checkoutPullRequest,
  createPullRequest,
  getForgeOverview,
  probeForgeClis,
} from '../../core/forge-service.mjs';
import { RepoWatcherManager } from '../../core/watcher.mjs';
import { SettingsStore, resolveDataDir } from '../../core/settings-store.mjs';
import { createNativeCdpBridge } from './native-bridge.mjs';
import { prepareWorktreeLaunch } from './session-launch.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BIND_HOST = '127.0.0.1';
const MAX_BODY_BYTES = 2 * 1024 * 1024;

function findPreloadJs() {
  const candidates = [
    process.env.ANTIGRAVITY_APP_DATA_DIR &&
      join(process.env.ANTIGRAVITY_APP_DATA_DIR, 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'),
    join(homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'),
  ].filter(Boolean);
  for (const p of candidates) {
    if (existsSync(p)) {
      try {
        return readFileSync(p, 'utf8');
      } catch {}
    }
  }
  return `// Standalone fallback preload when opened outside Antigravity\n(function(){if(window.sidecar)return;window.sidecar={conversationId:'',fetch:(u,o)=>fetch(u,o),getWorkspaceUris:async()=>[],onWorkspaceChange:()=>()=>{},agent:{sendMessage:async()=>{throw new Error('Standalone mode');},startConversation:async()=>{throw new Error('Standalone mode');},getConversationMetadata:async()=>({})},ui:{toggleAuxPane:()=>{},toggleConversation:()=>{},addArtifactComment:()=>{},setTabTitle:(t)=>{if(t)document.title=t;}}};})();\n`;
}

function readUiHtml() {
  const override = process.env.GIT_COCKPIT_UI_HTML;
  const candidates = [
    override,
    join(__dirname, 'dist', 'index.sidecar.html'),
    join(__dirname, 'dist', 'index.html'),
  ].filter(Boolean);
  for (const p of candidates) {
    if (existsSync(p)) {
      return readFileSync(p, 'utf8');
    }
  }
  return '<!doctype html><html><body><p>Git Cockpit UI bundle not built yet. Run <code>npm run build</code>.</p></body></html>';
}

function safeEqualToken(expected, provided) {
  if (!expected) return true;
  if (typeof provided !== 'string' || !provided) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function readJsonBody(req) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        rejectPromise(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolvePromise({});
        return;
      }
      try {
        resolvePromise(JSON.parse(raw));
      } catch {
        rejectPromise(Object.assign(new Error('Invalid JSON request body'), { statusCode: 400 }));
      }
    });
    req.on('error', rejectPromise);
  });
}

function execAgentApi(args, { projectId } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const env = { ...process.env };
    if (projectId) env.ANTIGRAVITY_PROJECT_ID = projectId;
    const exe = process.env.ANTIGRAVITY_AGENTAPI_EXE;
    const file = exe || 'agentapi';
    const fullArgs = exe ? ['agentapi', ...args] : args;
    execFile(file, fullArgs, { encoding: 'utf8', env, timeout: 15_000 }, (err, stdout, stderr) => {
      if (err) {
        rejectPromise(new Error(stderr?.trim() || err.message));
        return;
      }
      const trimmed = (stdout || '').trim();
      try {
        resolvePromise(trimmed ? JSON.parse(trimmed) : {});
      } catch {
        resolvePromise({ raw: trimmed });
      }
    });
  });
}

function sendJson(res, status, data) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

export function createSidecarServer({
  port = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || 0),
  token = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '',
  dataDir = resolveDataDir(),
  enableNativeBridge = false,
} = {}) {
  const settingsStore = new SettingsStore(dataDir);
  const watcher = new RepoWatcherManager();
  const preloadJs = findPreloadJs();
  const nativeBridge = enableNativeBridge
    ? createNativeCdpBridge({ watcher, settingsStore, dataDir })
    : null;

  const sseClients = new Set(); // { res, repoRoot, release }

  const broadcastRepoSnapshot = async (repoRoot) => {
    const targets = [...sseClients].filter((c) => c.repoRoot === repoRoot);
    if (targets.length === 0) return;
    try {
      const settings = settingsStore.get();
      const snapshot = await getRepoSnapshot(repoRoot, { force: true, customForges: settings.customForges });
      const frame = `event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`;
      for (const client of targets) {
        try { client.res.write(frame); } catch {}
      }
    } catch {
      // Ignore transient git state mid-operation
    }
  };

  const onWatchChange = ({ repoRoot }) => {
    void broadcastRepoSnapshot(repoRoot);
  };
  watcher.on('change', onWatchChange);

  const onCommandLog = (entry) => {
    const frame = `event: log\ndata: ${JSON.stringify(entry)}\n\n`;
    for (const client of sseClients) {
      if (!entry.repoRoot || entry.repoRoot === client.repoRoot) {
        try { client.res.write(frame); } catch {}
      }
    }
  };
  commandBus.on('log', onCommandLog);

  const heartbeat = setInterval(() => {
    for (const client of sseClients) {
      try { client.res.write(': ping\n\n'); } catch {}
    }
  }, 25_000);
  heartbeat.unref?.();

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${BIND_HOST}:${port || 80}`);
    const pathname = url.pathname;
    const method = (req.method || 'GET').toUpperCase();

    // Public static assets (no token required per Antigravity sidecar contract)
    if (method === 'GET' && pathname === '/') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(readUiHtml());
      return;
    }
    if (method === 'GET' && pathname === '/preload.js') {
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'private, max-age=60',
      });
      res.end(preloadJs);
      return;
    }

    // Constant-time token validation for all API, SSE, and _sidecar endpoints
    const providedToken = req.headers['x-sidecar-token'] || url.searchParams.get('token') || '';
    if (!safeEqualToken(token, String(providedToken))) {
      sendJson(res, 401, { error: 'Unauthorized' });
      return;
    }

    try {
      // Antigravity Sidecar Agent API bridge routes (matches sidecar_sdk/preload.js)
      if (method === 'POST' && pathname === '/_sidecar/send-message') {
        const body = await readJsonBody(req);
        const args = ['send-message'];
        if (body.title) args.push('--title', String(body.title));
        args.push(String(body.conversationId || ''), String(body.message || ''));
        const out = await execAgentApi(args, { projectId: body.projectId });
        sendJson(res, 200, out);
        return;
      }
      if (method === 'POST' && pathname === '/_sidecar/new-conversation') {
        const body = await readJsonBody(req);
        const args = ['new-conversation'];
        if (body.model) args.push('--model', String(body.model));
        if (body.title) args.push('--title', String(body.title));
        args.push(String(body.message || ''));
        const out = await execAgentApi(args, { projectId: body.projectId });
        sendJson(res, 200, out);
        return;
      }
      if (method === 'POST' && pathname === '/_sidecar/get-conversation-metadata') {
        const body = await readJsonBody(req);
        const out = await execAgentApi(['get-conversation-metadata', String(body.conversationId || '')]);
        sendJson(res, 200, out);
        return;
      }

      // SSE real-time stream
      if (method === 'GET' && pathname === '/api/events') {
        const repoParam = url.searchParams.get('repo') || '';
        if (!repoParam) {
          sendJson(res, 400, { error: 'repo query param is required' });
          return;
        }
        const sub = await watcher.subscribe(repoParam);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        res.write(`event: ready\ndata: ${JSON.stringify({ repoRoot: sub.repoRoot, ts: Date.now() })}\n\n`);

        const client = { res, repoRoot: sub.repoRoot, release: sub.release };
        sseClients.add(client);

        const cleanup = () => {
          if (sseClients.delete(client)) {
            sub.release();
          }
        };
        req.on('close', cleanup);
        req.on('error', cleanup);
        return;
      }

      // Health & diagnostics
      if (method === 'GET' && pathname === '/api/health') {
        const [git, clis] = await Promise.all([probeGitCapabilities(), probeForgeClis()]);
        sendJson(res, 200, {
          ok: true,
          mode: 'sidecar',
          git,
          clis,
          dataDir,
          nativeBridge: nativeBridge ? nativeBridge.health() : { running: false, connected: false, targets: 0, boundTargets: 0 },
        });
        return;
      }

      // Ultra-lightweight summary (< 32 KiB)
      if (method === 'GET' && pathname === '/api/summary') {
        const repo = url.searchParams.get('repo') || '';
        const force = url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true';
        if (!repo) {
          sendJson(res, 400, { error: 'repo query param is required' });
          return;
        }
        const settings = settingsStore.get();
        const summary = await getRepoSummary(repo, { force, customForges: settings.customForges });
        sendJson(res, 200, summary);
        return;
      }

      // Discover repos
      if (method === 'POST' && pathname === '/api/repos') {
        const body = await readJsonBody(req);
        const settings = settingsStore.get();
        const workspaceUris = Array.isArray(body.workspaceUris) ? body.workspaceUris : [];
        const repos = await discoverRepositories({
          workspaceUris,
          pinnedRepos: settings.pinnedRepos,
          recentRepos: settings.recentRepos,
        });
        sendJson(res, 200, { repos, settings });
        return;
      }

      // Add/validate manual repo path
      if (method === 'POST' && pathname === '/api/repo/add') {
        const body = await readJsonBody(req);
        const ctx = await resolveRepoContext(body.path);
        const settings = settingsStore.recordRecentRepo(ctx.repoRoot);
        sendJson(res, 200, { ok: true, repoRoot: ctx.repoRoot, settings });
        return;
      }

      if (method === 'POST' && pathname === '/api/repo/pin') {
        const body = await readJsonBody(req);
        const settings = settingsStore.togglePinRepo(body.repo);
        sendJson(res, 200, { ok: true, settings });
        return;
      }

      // Settings
      if (method === 'GET' && pathname === '/api/settings') {
        sendJson(res, 200, settingsStore.get());
        return;
      }
      if (method === 'POST' && pathname === '/api/settings') {
        const body = await readJsonBody(req);
        sendJson(res, 200, settingsStore.update(body));
        return;
      }

      // Tier-1 Local Snapshot (with ETag short-circuit)
      if (method === 'GET' && pathname === '/api/snapshot') {
        const repo = url.searchParams.get('repo') || '';
        const etag = url.searchParams.get('etag') || '';
        const force = url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true';
        const limit = Number(url.searchParams.get('limit')) || 60;
        if (!repo) {
          sendJson(res, 400, { error: 'repo query param is required' });
          return;
        }
        const settings = settingsStore.get();
        const snap = await getRepoSnapshot(repo, { force, commitLimit: limit, customForges: settings.customForges });
        settingsStore.recordRecentRepo(snap.repoRoot);
        if (etag && etag === snap.etag) {
          sendJson(res, 200, { unchanged: true, etag: snap.etag, repoRoot: snap.repoRoot });
          return;
        }
        sendJson(res, 200, snap);
        return;
      }

      // Tier-2 Async Forge Overview (PRs / CI)
      if (method === 'GET' && pathname === '/api/forge') {
        const repo = url.searchParams.get('repo') || '';
        const branch = url.searchParams.get('branch') || '';
        const force = url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true';
        if (!repo) {
          sendJson(res, 400, { error: 'repo query param is required' });
          return;
        }
        const settings = settingsStore.get();
        const data = await getForgeOverview(repo, { branch, force, customForges: settings.customForges });
        sendJson(res, 200, data);
        return;
      }

      // Diff inspector
      if (method === 'GET' && pathname === '/api/diff') {
        const repo = url.searchParams.get('repo') || '';
        const mode = url.searchParams.get('mode') || 'working';
        const filePath = url.searchParams.get('file') || '';
        const commitHash = url.searchParams.get('commit') || '';
        const baseRef = url.searchParams.get('base') || '';
        const full = url.searchParams.get('full') === '1' || url.searchParams.get('full') === 'true';
        if (!repo) {
          sendJson(res, 400, { error: 'repo query param is required' });
          return;
        }
        const data = await getRepoDiff(repo, { mode, filePath, commitHash, baseRef, full });
        sendJson(res, 200, data);
        return;
      }

      // Command console logs
      if (method === 'GET' && pathname === '/api/logs') {
        const repo = url.searchParams.get('repo') || null;
        sendJson(res, 200, { logs: getCommandLogs(repo, 80) });
        return;
      }

      // POST mutations
      if (method === 'POST') {
        const body = await readJsonBody(req);
        const repo = body.repo;
        const settings = settingsStore.get();

        const respondWithSnapshot = async (result) => {
          const snapshot = repo
            ? await getRepoSnapshot(repo, { force: true, customForges: settings.customForges })
            : null;
          if (snapshot) {
            void broadcastRepoSnapshot(snapshot.repoRoot);
            nativeBridge?.pushRepoSummary(snapshot.repoRoot);
          }
          sendJson(res, 200, { ...result, snapshot });
        };

        switch (pathname) {
          case '/api/draft':
            sendJson(res, 200, await getDraftMessage(repo, { preferredLang: body.preferredLang || 'auto' }));
            return;
          case '/api/stage':
            await respondWithSnapshot(await stageFiles(repo, body.paths || []));
            return;
          case '/api/unstage':
            await respondWithSnapshot(await unstageFiles(repo, body.paths || []));
            return;
          case '/api/hunk':
            await respondWithSnapshot(await applyHunkAction(repo, body));
            return;
          case '/api/discard':
            await respondWithSnapshot(await discardFiles(repo, body));
            return;
          case '/api/commit':
            await respondWithSnapshot(await commitChanges(repo, {
              ...body,
              stripCoAuthor: body.stripCoAuthor ?? settings.shipStripCoAuthor,
            }));
            return;
          case '/api/push':
            await respondWithSnapshot(await pushBranch(repo, {
              ...body,
              autoPullRebase: body.autoPullRebase ?? settings.shipAutoPullRebase,
            }));
            return;
          case '/api/pull':
            await respondWithSnapshot(await pullBranch(repo, body));
            return;
          case '/api/fetch':
            await respondWithSnapshot(await fetchRemote(repo, body));
            return;
          case '/api/ship': {
            const shipRes = await shipChanges(repo, {
              ...body,
              dataDir,
              protectedBranches: settings.protectedBranches,
              autoStageAll: body.autoStageAll ?? settings.shipAutoStageAll,
              draftPr: body.draftPr ?? settings.shipDraftPr,
              stripCoAuthor: body.stripCoAuthor ?? settings.shipStripCoAuthor,
              autoPullRebase: body.autoPullRebase ?? settings.shipAutoPullRebase,
              customForges: settings.customForges,
            });
            if (shipRes.snapshot) {
              void broadcastRepoSnapshot(shipRes.snapshot.repoRoot);
              nativeBridge?.pushRepoSummary(shipRes.snapshot.repoRoot);
            }
            sendJson(res, 200, shipRes);
            return;
          }
          case '/api/branch/switch':
            await respondWithSnapshot(await switchBranch(repo, body));
            return;
          case '/api/branch/create':
            await respondWithSnapshot(await createBranch(repo, body));
            return;
          case '/api/branch/delete':
            await respondWithSnapshot(await deleteBranch(repo, body));
            return;
          case '/api/branch/rename':
            await respondWithSnapshot(await renameBranch(repo, body));
            return;
          case '/api/branch/merge':
            await respondWithSnapshot(await mergeBranch(repo, body));
            return;
          case '/api/branch/rebase':
            await respondWithSnapshot(await rebaseBranch(repo, body));
            return;
          case '/api/commit/cherry-pick':
            await respondWithSnapshot(await cherryPickCommit(repo, body));
            return;
          case '/api/commit/revert':
            await respondWithSnapshot(await revertCommit(repo, body));
            return;
          case '/api/commit/undo-soft':
            await respondWithSnapshot(await undoLastCommitSoft(repo));
            return;
          case '/api/stash':
            await respondWithSnapshot(await stashOp(repo, body));
            return;
          case '/api/checkpoint/create':
            await respondWithSnapshot(await createCheckpoint(repo, body));
            return;
          case '/api/checkpoint/restore':
            await respondWithSnapshot(await restoreCheckpoint(repo, body));
            return;
          case '/api/checkpoint/delete':
            await respondWithSnapshot(await deleteCheckpoint(repo, body));
            return;
          case '/api/conflict/resolve':
            await respondWithSnapshot(await resolveConflictFile(repo, body));
            return;
          case '/api/operation/control':
            await respondWithSnapshot(await controlGitOperation(repo, body));
            return;
          case '/api/worktree/create': {
            const wtRes = await createWorktree(repo, {
              ...body,
              locationMode: body.locationMode || settings.worktreeLocation,
              sharedAssets: body.sharedAssets || settings.worktreeSharedAssets,
              linkNodeModules: body.linkNodeModules ?? settings.worktreeAutoLinkNodeModules,
            });
            const launch = await prepareWorktreeLaunch({
              repoRoot: repo,
              worktreePath: wtRes.path,
              branch: wtRes.branch,
            }).catch(() => null);
            invalidateRepoSnapshot(repo);
            await respondWithSnapshot({ ...wtRes, launch });
            return;
          }
          case '/api/worktree/prepare': {
            const launch = await prepareWorktreeLaunch({
              repoRoot: repo,
              worktreePath: body.worktreePath,
              branch: body.branch || '',
            });
            sendJson(res, 200, launch);
            return;
          }
          case '/api/worktree/remove':
            await respondWithSnapshot(await removeWorktree(repo, body));
            return;
          case '/api/worktree/prune':
            await respondWithSnapshot(await pruneWorktrees(repo));
            return;
          case '/api/pr/create': {
            const prRes = await createPullRequest(repo, {
              ...body,
              customForges: settings.customForges,
            });
            sendJson(res, 200, prRes);
            return;
          }
          case '/api/pr/checkout':
            await respondWithSnapshot(await checkoutPullRequest(repo, body.number, { customForges: settings.customForges }));
            return;
          default:
            sendJson(res, 404, { error: `Unknown endpoint: ${pathname}` });
            return;
        }
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      const status = err.statusCode || 500;
      sendJson(res, status, { error: err.message || 'Internal error' });
    }
  });

  return {
    server,
    start() {
      return new Promise((resolvePromise) => {
        server.listen(port, BIND_HOST, () => {
          const addr = server.address();
          const actualPort = typeof addr === 'object' && addr ? addr.port : port;
          console.log(`[git-cockpit] sidecar listening on http://${BIND_HOST}:${actualPort}`);
          if (nativeBridge) {
            void nativeBridge.start().catch(() => {});
          }
          resolvePromise({ port: actualPort, host: BIND_HOST });
        });
      });
    },
    async close() {
      clearInterval(heartbeat);
      watcher.off('change', onWatchChange);
      commandBus.off('log', onCommandLog);
      if (nativeBridge) {
        await nativeBridge.close().catch(() => {});
      }
      for (const client of sseClients) {
        try { client.res.end(); } catch {}
        client.release();
      }
      sseClients.clear();
      watcher.closeAll();
      return new Promise((resolvePromise) => server.close(() => resolvePromise()));
    },
  };
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  const norm = (p) => {
    try { return realpathSync(p); } catch { return p; }
  };
  return norm(fileURLToPath(import.meta.url)) === norm(process.argv[1]);
})();

if (isDirectRun) {
  const port = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || process.env.PORT || 0);
  const enableNativeBridge = process.env.GIT_COCKPIT_DISABLE_NATIVE_BRIDGE !== '1';
  const instance = createSidecarServer({ port, enableNativeBridge });
  await instance.start();
  const shutdown = async () => {
    await instance.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
