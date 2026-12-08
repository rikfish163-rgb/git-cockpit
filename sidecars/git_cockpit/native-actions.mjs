import { createHash } from 'node:crypto';
import { constants, lstatSync, realpathSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as repo from '../../core/repo-service.mjs';
import * as worktrees from '../../core/worktree-service.mjs';
import * as forge from '../../core/forge-service.mjs';
import { resolveRepoContext, runGit, withRepoMutex } from '../../core/git-runner.mjs';
import { slugifyBranchName } from '../../core/commit-draft.mjs';
import { DEFAULT_SETTINGS, SettingsStore, resolveDataDir } from '../../core/settings-store.mjs';
import { ALLOWED_NATIVE_ACTIONS, CapabilityRegistry, ConfirmTokenStore, LEASE_TTL_MS, pathWithin } from './native-protocol.mjs';

const actions = new Set(ALLOWED_NATIVE_ACTIONS);
const readActions = new Set(['summary', 'snapshot', 'diff', 'forge', 'draft', 'getSettings']);
const confirmActions = new Set([
  'discard', 'hunk', 'switchBranch', 'deleteBranch', 'removeWorktree', 'ship', 'push',
  'restoreCheckpoint', 'stash', 'controlOp', 'createBranch', 'mergeBranch', 'rebaseBranch', 'pull',
]);
const sessionActions = new Set([
  'switchBranch', 'removeWorktree', 'restoreCheckpoint', 'createBranch', 'mergeBranch',
  'rebaseBranch', 'pull', 'ship', 'stash', 'controlOp',
]);
const operations = Object.freeze({
  discard: ['discardFiles', 'paths includeUntracked'],
  switchBranch: ['switchBranch', 'branch isRemote autoStash'],
  createBranch: ['createBranch', 'name startPoint checkout'],
  deleteBranch: ['deleteBranch', 'name force'],
  mergeBranch: ['mergeBranch', 'branch'],
  rebaseBranch: ['rebaseBranch', 'onto'],
  createWorktree: ['createWorktree', 'branch baseRef existingBranch targetPath locationMode sharedAssets linkNodeModules'],
  removeWorktree: ['removeWorktree', 'worktreePath deleteBranch force'],
  pruneWorktrees: ['pruneWorktrees', ''],
  ship: ['shipChanges', 'mode commitTitle commitBody prTitle prBody baseBranch newBranchName autoBranchFromProtected autoStageAll draftPr stripCoAuthor autoPullRebase resumeOperationId'],
  resolveConflict: ['resolveConflictFile', 'filePath side'],
  controlOp: ['controlGitOperation', 'action'],
  createCheckpoint: ['createCheckpoint', 'label'],
  restoreCheckpoint: ['restoreCheckpoint', 'id'],
  deleteCheckpoint: ['deleteCheckpoint', 'id'],
  stash: ['stashOp', 'action ref message'],
  fetch: ['fetchRemote', 'prune all'],
  pull: ['pullBranch', 'rebase'],
  push: ['pushBranch', 'remote branch setUpstream forceWithLease autoPullRebase'],
});
const writableSettings = Object.keys(DEFAULT_SETTINGS).filter((key) =>
  !['pinnedRepos', 'recentRepos', 'customForges'].includes(key));
const boolFields = new Set(('includeUntracked isRemote autoStash checkout force existingBranch linkNodeModules ' +
  'deleteBranch autoBranchFromProtected autoStageAll draftPr stripCoAuthor autoPullRebase setUpstream forceWithLease prune all rebase full focus').split(' '));
const refFields = new Set(['branch', 'name', 'onto', 'startPoint', 'baseRef', 'baseBranch', 'newBranchName']);
const requiredRefs = { switchBranch: 'branch', createBranch: 'name', deleteBranch: 'name',
  mergeBranch: 'branch', rebaseBranch: 'onto', createWorktree: 'branch' };
const failure = (code, error) => ({ ok: false, code, error });
const pick = (input, keys) => Object.fromEntries(keys.filter((key) =>
  Object.hasOwn(input, key)).map((key) => [key, input[key]]));

async function optionalImport(name) {
  const href = new URL(`../../core/${name}.mjs`, import.meta.url).href;
  try { return await import(href); } catch (error) {
    if (error.code === 'ERR_MODULE_NOT_FOUND' && error.url === href) return {};
    throw error;
  }
}

function canonicalPath(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) return undefined;
  try { return realpathSync(path); } catch { return undefined; }
}

function safePath(root, input, { allowLeafSymlink = false } = {}) {
  if (typeof input !== 'string' || !input || isAbsolute(input) || win32.isAbsolute(input) ||
      /[:*?\[\]\\\x00-\x1f]/.test(input)) throw new Error('Invalid file path');
  const parts = input.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..' || /^\.git$/i.test(part))) {
    throw new Error('Invalid file path');
  }
  let path = root;
  for (const [index, part] of parts.entries()) {
    path = join(path, part);
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() &&
        !(allowLeafSymlink && index === parts.length - 1)) throw new Error('Symbolic link in file path');
  }
  return input;
}

function validateOptions(action, options, root) {
  for (const [key, value] of Object.entries(options)) {
    if (boolFields.has(key)) {
      if (typeof value !== 'boolean') throw new Error('Invalid boolean option');
    } else if (key === 'paths' || key === 'sharedAssets') {
      if (!Array.isArray(value) || value.length > 512) throw new Error('Invalid file list');
      for (const path of value) safePath(root, path, { allowLeafSymlink: key === 'paths' });
    } else if (typeof value !== 'string' || value.includes('\0')) {
      throw new Error('Invalid operation option');
    } else if (refFields.has(key) && value && (/^[-/]|[\s\\:*?\[\]~^@{}]/.test(value) || value.includes('..'))) {
      throw new Error('Invalid Git reference');
    }
  }
  const required = requiredRefs[action];
  if (required && !options[required]) throw new Error('Git reference is required');
  if (action === 'resolveConflict') safePath(root, options.filePath, { allowLeafSymlink: true });
  if (['restoreCheckpoint', 'deleteCheckpoint'].includes(action) && !/^\d+-[a-z0-9_-]+$/.test(options.id ?? '')) {
    throw new Error('Invalid checkpoint ID');
  }
  if (action === 'stash' && (!['push', 'pop', 'apply', 'drop'].includes(options.action) ||
      (options.ref !== undefined && !/^stash@\{\d+\}$/.test(options.ref)))) throw new Error('Invalid stash operation');
  if (action === 'controlOp' && options.action && !['continue', 'skip', 'abort'].includes(options.action)) {
    throw new Error('Invalid Git operation');
  }
  if (action === 'ship' && options.resumeOperationId !== undefined &&
      !/^[a-zA-Z0-9_-]{8,128}$/.test(options.resumeOperationId)) throw new Error('Invalid Ship operation ID');
}

async function readShipOperation(dataDir, id, root) {
  let file;
  let operations;
  try {
    file = await open(join(dataDir, 'ship-ops.json'),
      constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
    if (!(await file.stat()).isFile()) throw new Error('Invalid Ship operation journal');
    const content = await file.readFile('utf8');
    try { operations = JSON.parse(content); } catch { throw new Error('Invalid Ship operation journal'); }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  } finally {
    await file?.close();
  }
  const record = operations && Object.hasOwn(operations, id) && operations[id];
  if (!record || record.repoRoot !== root) throw new Error('Ship operation not found for this worktree');
  if (typeof record.branch !== 'string') throw new Error('Invalid Ship operation branch');
  return record;
}

async function resolveStashOid(root, ref) {
  const { exitCode, stdout } = await runGit(root, ['rev-parse', '--verify', ref], { allowExitCodes: [0, 128] });
  return exitCode === 0 ? stdout.trim() : '';
}

function summaryOf(snapshot) {
  const { repoRoot, repoName, etag, status, operation } = snapshot;
  return { repoRoot, repoName, etag, head: status?.head, counts: status?.counts,
    ahead: status?.ahead, behind: status?.behind, operation };
}

export function sanitizeActionError(error) {
  const message = String(error?.message || error || '')
    .replace(/:\/\/[^/\s?#<>]+@/g, '://***@')
    .replace(/\bBearer\s+[a-z0-9._~+/=-]+/gi, 'Bearer ***')
    .replace(/\b(?:gh[pousr]_[a-z0-9_]+|glpat-[a-z0-9_-]+)/gi, '***')
    .replace(/(\b(?:x[-_])?(?:antigravity[-_](?:ls[-_])?)?csrf(?:[-_ ]?token)?["']?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s&;,"'\]}]+)/gi,
      (_, key, value) => key + (value.startsWith('"') ? '"***"' : value.startsWith("'") ? "'***'" : '***'))
    .replace(/\s+/g, ' ').trim();
  return message.slice(0, 360) || 'Native action failed';
}

export function createNativeActionDispatcher(deps = {}) {
  const core = { ...repo, ...worktrees, ...forge,
    ...deps.repoService, ...deps.worktreeService, ...deps.forgeService, ...deps.core };
  const dataDir = resolveDataDir(deps.dataDir);
  const serviceOptions = {
    appDataDir: process.env.ANTIGRAVITY_APP_DATA_DIR || join(homedir(), '.gemini', 'antigravity'),
    lsAddress: process.env.ANTIGRAVITY_LS_ADDRESS?.trim().replace(/^http:\/\//i, '').replace(/\/$/, ''),
    csrfToken: process.env.ANTIGRAVITY_CSRF_TOKEN ?? process.env.ANTIGRAVITY_LS_CSRF_TOKEN,
    ...deps.workspaceOptions,
  };
  const settingsStore = deps.settingsStore ?? new SettingsStore(dataDir);
  const registry = deps.capabilityRegistry ?? new CapabilityRegistry();
  const confirmations = deps.confirmTokenStore ?? new ConfirmTokenStore();
  let workspaceModule;
  let sessionModule;
  const workspaceResolver = () => deps.workspaceResolver ??
    (workspaceModule ??= optionalImport('workspace-resolver'));
  const sessionLaunch = () => deps.sessionLaunch ??
    (sessionModule ??= import('./session-launch.mjs').catch((error) => {
      if (error.code === 'ERR_MODULE_NOT_FOUND' && error.url === new URL('./session-launch.mjs', import.meta.url).href) return {};
      throw error;
    }));
  const settingsForPage = (settings) => pick(settings, Object.keys(DEFAULT_SETTINGS));
  const resolveSummary = async (root, settings, force = false) =>
    core.getRepoSummary ? core.getRepoSummary(root, { force }) :
      summaryOf(await core.getRepoSnapshot(root, { force, customForges: settings.customForges }));

  async function bind(params, source, settings) {
    const conversationId = typeof params.conversationId === 'string' ? params.conversationId : '';
    if (source.conversationId !== undefined && conversationId && source.conversationId !== conversationId) {
      return failure('INVALID_CONVERSATION', 'Conversation does not match the Hub route');
    }
    const resolvedId = source.conversationId ?? conversationId;
    const module = await workspaceResolver();
    const resolver = typeof module === 'function' ? module : module.resolveConversationWorkspace;
    const workspace = resolvedId && resolver ? await resolver(resolvedId, serviceOptions) : null;
    const workspaceKind = workspace?.projectId === 'outside-of-project' ? 'outside-of-project' :
      workspace?.workspaceKind ?? workspace?.kind ?? 'outside-of-project';
    const workspaceUris = ['outside-of-project', 'remote', 'unknown', 'empty'].includes(workspaceKind)
      ? [] : workspace.workspaceUris ?? workspace.workspaces?.map((item) => item.uri ?? item.path) ?? [...(workspace.allowedRoots ?? [])];
    const workspaceRoots = workspaceUris.flatMap((uri) => {
      try { return [realpathSync(canonicalWorkspacePath(uri))]; } catch { return []; }
    });
    const repos = workspaceRoots.length ? (await core.discoverRepositories({ workspaceUris,
      pinnedRepos: [], recentRepos: [] })).flatMap((item) => {
      const path = canonicalPath(item.path ?? item.repoRoot);
      if (!path || !workspaceRoots.some((root) => pathWithin(root, path) || pathWithin(path, root))) return [];
      return [{ ...item, path }];
    }) : [];
    const allowedRoots = new Set(repos.map(({ path }) => path));
    const manualRepo = canonicalPath(params.manualRepo);
    if (params.manualRepo && !allowedRoots.has(manualRepo)) {
      return failure('REPO_NOT_ALLOWED', 'Manual repository is outside the conversation workspace');
    }
    const activeRepo = manualRepo ?? repos[0]?.path ?? null;
    const summary = activeRepo ? await resolveSummary(activeRepo, settings) : null;
    if (source.isCurrent?.() === false) return failure('STALE_CONTEXT', 'Hub context has changed');
    const lease = registry.issue({ ...source, conversationId: resolvedId, workspaceKind, allowedRoots });
    return { capabilityId: lease.capabilityId, navGen: lease.navGen, workspaceKind, repos, activeRepo, summary,
      settings: settingsForPage(settings), leaseMs: LEASE_TTL_MS };
  }

  async function pushLocalBranch(root, options, assertCurrent) {
    const ctx = await resolveRepoContext(root);
    return withRepoMutex(ctx.lockKey, async () => {
      const snapshot = await core.getRepoSnapshot(root, { force: true });
      if (!assertCurrent()) return failure('INVALID_CAPABILITY', 'Native capability is no longer valid');
      const { branch, forceWithLease, setUpstream = true, autoPullRebase } = options;
      const remote = options.remote || snapshot.remoteName || 'origin';
      const ref = `refs/heads/${branch}`;
      const args = ['push'];
      if (setUpstream && (!snapshot.status.upstream || snapshot.status.head !== branch)) args.push('-u');
      if (forceWithLease) args.push('--force-with-lease');
      // An explicit destination prevents remote.<name>.push from mapping this
      // local branch to a different protected destination.
      args.push('--', remote, `${ref}:${ref}`);
      const write = (argv) => runGit(ctx, argv, { write: true, lockHeld: true, timeout: 120_000 });
      let result;
      let autoRebased = false;
      try {
        result = await write(args);
      } catch (error) {
        if (!autoPullRebase || forceWithLease || snapshot.status.head !== branch ||
            !/non-fast-forward|rejected|fetch first/i.test(error.message)) throw error;
        if (!assertCurrent()) return failure('INVALID_CAPABILITY', 'Native capability is no longer valid');
        const { stdout } = await runGit(ctx, ['symbolic-ref', '-q', 'HEAD'], { allowExitCodes: [0, 1] });
        if (stdout.trim() !== ref || !assertCurrent()) throw error;
        await write(['pull', '--rebase', '--', remote, ref]);
        autoRebased = true;
        if (!assertCurrent()) return failure('INVALID_CAPABILITY', 'Native capability is no longer valid');
        result = await write(args);
      } finally {
        core.invalidateRepoSnapshot(root);
        core.invalidateForgeCache(root);
      }
      return { ok: true, output: (result.stdout || result.stderr).trim(), branch, remote, autoRebased };
    });
  }

  async function mutation(action, params, root, lease, settings, verify, requestOnly) {
    const operation = operations[action];
    const options = pick(params, operation ? operation[1].split(' ').filter(Boolean) : []);
    validateOptions(action, options, root);

    let targetBranch = options.branch || options.name || options.onto || '';
    const risks = [];
    let protectedPush = false;
    let sessionBlocked = false;
    const protectedBranches = settings.protectedBranches ?? DEFAULT_SETTINGS.protectedBranches;
    if (action === 'push') {
      const snapshot = await core.getRepoSnapshot(root, { force: true });
      targetBranch = options.branch || snapshot.status?.head;
      if (!targetBranch || targetBranch === '(detached)') throw new Error('Cannot push from detached HEAD');
      if (options.remote) {
        const { remotes } = await core.getRepoRemotes(root);
        if (!remotes.some(({ name }) => name === options.remote) || options.remote.startsWith('-')) {
          throw new Error('Unknown remote');
        }
      }
      targetBranch = targetBranch.replace(/^refs\/heads\//, '');
      if (!targetBranch || targetBranch === 'HEAD' || targetBranch.startsWith('refs/') ||
          (snapshot.branches?.local && !snapshot.branches.local.some(({ name }) => name === targetBranch))) {
        throw new Error('Push requires a local branch');
      }
      options.branch = targetBranch;
      options.autoPullRebase ??= settings.shipAutoPullRebase;
      protectedPush = protectedBranches.includes(targetBranch);
    } else if (action === 'ship') {
      const record = options.resumeOperationId ? await readShipOperation(dataDir, options.resumeOperationId, root) : null;
      options.mode = record ? record.mode : options.mode ?? settings.shipDefaultMode ?? DEFAULT_SETTINGS.shipDefaultMode;
      if (!['commit', 'commit_push', 'commit_push_pr'].includes(options.mode)) throw new Error('Invalid ship mode');
      if (record) {
        targetBranch = record.branch;
      } else {
        const snapshot = await core.getRepoSnapshot(root, { force: true });
        targetBranch = snapshot.status?.head;
        const candidate = options.newBranchName ? slugifyBranchName(options.newBranchName, '') :
          protectedBranches.includes(targetBranch) && options.autoBranchFromProtected !== false && options.mode !== 'commit'
            ? repo.chooseShipBranch(options.commitTitle || options.prTitle || 'changes', snapshot.branches?.local) : '';
        if (candidate && candidate !== targetBranch) {
          options.newBranchName = candidate;
          targetBranch = candidate;
        } else {
          delete options.newBranchName;
        }
      }
      protectedPush = options.mode !== 'commit' && protectedBranches.includes(targetBranch);
      options.protectedBranches = protectedBranches;
      options.autoStageAll ??= settings.shipAutoStageAll;
      options.draftPr ??= settings.shipDraftPr;
      options.stripCoAuthor ??= settings.shipStripCoAuthor;
      options.autoPullRebase ??= settings.shipAutoPullRebase;
      options.customForges = settings.customForges;
    }
    if (protectedPush) risks.push({ code: 'protected_push', reason: 'Push targets a protected branch' });

    if (action === 'hunk') {
      options.filePath = safePath(root, params.filePath);
      options.mode = params.mode ?? 'working';
      options.hunkIndex = params.hunkIndex ?? 0;
      options.action = params.hunkAction ?? params.action ?? 'stage';
      options.expectedHunkId = params.expectedHunkId;
      options.requireHunkId = true;
      if (!['working', 'staged'].includes(options.mode) || !['stage', 'unstage', 'discard'].includes(options.action) ||
          !Number.isSafeInteger(options.hunkIndex) || options.hunkIndex < 0) throw new Error('Invalid hunk operation');
    }
    if (action === 'discard' || options.action === 'discard' || options.force ||
        action === 'restoreCheckpoint' || (action === 'stash' && options.action === 'drop') ||
        (action === 'controlOp' && ['skip', 'abort'].includes(options.action))) {
      risks.push({ code: 'discard_changes', reason: 'Operation can discard changes' });
    }

    let resolvedStashOid;
    let checkout;
    if (action === 'stash' && options.action === 'drop') {
      options.ref ??= 'stash@{0}';
      resolvedStashOid = await resolveStashOid(root, options.ref);
      if (!resolvedStashOid) {
        return params.confirmToken && !requestOnly
          ? { ok: false, code: 'CONFIRM_REQUIRED', reason: 'Selected stash no longer exists' }
          : failure('ACTION_FAILED', 'Selected stash no longer exists');
      }
    } else if (action === 'discard') {
      const { status } = await core.getRepoSnapshot(root, { force: true });
      checkout = { branch: status.head, oid: status.oid };
    }

    const verifyWorktree = async (path) => verify(path) ||
      (await core.listWorktrees(root)).some((wt) => !wt.isMain && canonicalPath(wt.path) === path);
    if (action === 'removeWorktree') {
      const path = canonicalPath(options.worktreePath);
      if (!path || !await verifyWorktree(path)) {
        return failure('REPO_NOT_ALLOWED', 'Worktree is outside the capability roots');
      }
      options.worktreePath = path;
    }
    if (action === 'createWorktree') {
      options.locationMode ??= settings.worktreeLocation ?? DEFAULT_SETTINGS.worktreeLocation;
      if (!['inside', 'sibling', 'global'].includes(options.locationMode)) throw new Error('Invalid worktree location');
      const branch = options.existingBranch ? options.branch : slugifyBranchName(options.branch, 'feat');
      const destination = core.computeWorktreePath(root, branch, options.locationMode);
      if (options.targetPath && (!isAbsolute(options.targetPath) || resolve(options.targetPath) !== destination)) {
        throw new Error('Worktree path must match the configured destination');
      }
      for (let parent = dirname(destination); parent !== dirname(parent); parent = dirname(parent)) {
        if (lstatSync(parent, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('Symbolic link in worktree destination');
      }
      options.targetPath = destination;
      options.sharedAssets ??= settings.worktreeSharedAssets ?? [];
      options.linkNodeModules ??= settings.worktreeAutoLinkNodeModules;
      // Shared assets can traverse paths checked out in the new worktree by legacy core.
      // Limit native sharing to root-level names on both sides of the copy.
      if (!options.sharedAssets.every((path) => typeof path === 'string' && !path.includes('/'))) {
        throw new Error('Worktree shared assets must be root-level names');
      }
      for (const path of options.sharedAssets) safePath(root, path);
    }

    if (sessionActions.has(action) || (action === 'push' && options.autoPullRebase && !options.forceWithLease)) {
      const check = (await sessionLaunch()).checkSafeForGitMutation;
      if (check) {
        const state = await check(options.worktreePath ?? root, { ...serviceOptions, action,
          worktreePath: options.worktreePath, targetBranch, conversationId: lease.conversationId });
        if (state === false || state?.allowed === false || state?.ok === false || state?.safe === false || state?.blocked === true) {
          sessionBlocked = true;
          risks.push({ code: 'session_blocked', sessionCode: state?.code,
            reason: state?.reason || 'An active conversation is using this workspace' });
        }
      }
    }
    if ((options.worktreePath && !await verifyWorktree(options.worktreePath)) || !verify(root)) {
      return failure('INVALID_CAPABILITY', 'Native capability is no longer valid');
    }

    const intent = createHash('sha256').update(JSON.stringify({ options, risks, resolvedStashOid, checkout })).digest('hex');
    const binding = { capabilityId: lease.capabilityId, repoRoot: root, action, targetBranch: targetBranch ?? '', intent };
    if (typeof params.nonce === 'string' && params.nonce.length <= 128) binding.nonce = params.nonce;
    const reason = (sessionBlocked ? risks.at(-1) : risks[0])?.reason;
    if (requestOnly || reason) {
      if (!reason) return failure('CONFIRM_NOT_REQUIRED', 'Operation does not require confirmation');
      if (requestOnly || !confirmations.consume(params.confirmToken, binding)) {
        const result = { ok: false, code: 'CONFIRM_REQUIRED', reason };
        if (requestOnly || (sessionBlocked && ['switchBranch', 'removeWorktree'].includes(action) && !options.force)) {
          result.confirmToken = confirmations.issue(binding);
        }
        return result;
      }
    }
    if (action === 'ship' || action === 'push') options.allowProtectedPush = protectedPush;
    if (action === 'ship') {
      options.dataDir = dataDir;
      if (protectedPush && !options.resumeOperationId && core.shipChanges === repo.shipChanges) {
        // Core chooses the branch under its Git lock. Pin the confirmed branch so
        // intervening checkout changes cannot redirect the protected push.
        if (slugifyBranchName(targetBranch, '') !== targetBranch) {
          return failure('INVALID_BRANCH', 'Core cannot pin this protected branch for Ship');
        }
        options.newBranchName = targetBranch;
      }
    }

    if (action === 'stage' || action === 'unstage') {
      const paths = params.paths ?? [];
      validateOptions(action, { paths }, root);
      return core[action === 'stage' ? 'stageFiles' : 'unstageFiles'](root, paths);
    }
    if (action === 'hunk') return core.applyHunkAction(root, options);
    if (action === 'push' && core.pushBranch === repo.pushBranch) return pushLocalBranch(root, options, () => verify(root));
    if (action === 'pinRepo') return { ok: true, settings: settingsForPage(settingsStore.togglePinRepo(root)) };
    if (action === 'addRepo') return { ok: true, repoRoot: root, settings: settingsForPage(settingsStore.recordRecentRepo(root)) };
    if (action === 'updateSettings') {
      const patch = pick(params.settings ?? params, writableSettings);
      if (Array.isArray(patch.protectedBranches)) {
        patch.protectedBranches = [...new Set([...(settings.protectedBranches ?? DEFAULT_SETTINGS.protectedBranches),
          ...patch.protectedBranches.filter((branch) => typeof branch === 'string' && branch.trim())])].slice(0, 30);
      } else {
        delete patch.protectedBranches;
      }
      return settingsForPage(settingsStore.update(patch));
    }
    if (resolvedStashOid) {
      if (await resolveStashOid(root, options.ref) !== resolvedStashOid) {
        return { ok: false, code: 'CONFIRM_REQUIRED', reason: 'Selected stash has changed' };
      }
      if (!verify(root)) return failure('INVALID_CAPABILITY', 'Native capability is no longer valid');
    }
    return core[operation[0]](root, options);
  }

  async function dispatch(request, source) {
    const { action } = request;
    const params = request.params ?? request.payload ?? request;
    if (!actions.has(action)) return failure('UNKNOWN_ACTION', 'Unsupported native action');
    if (!source || source.isCurrent?.() === false) return failure('STALE_CONTEXT', 'Hub context has changed');
    if (action === 'bind') return bind(params, source, settingsStore.get());
    const identity = { ...source, capabilityId: request.capabilityId ?? params.capabilityId };
    if (action === 'heartbeat') {
      const lease = registry.renew(identity);
      return lease ? { ok: true, navGen: lease.navGen, leaseMs: LEASE_TTL_MS } :
        failure('INVALID_CAPABILITY', 'Native capability is no longer valid');
    }
    const verify = (repoPath, requireWrite = false) =>
      source.isCurrent?.() === false ? null : registry.verify({ ...identity, repoPath, requireWrite });
    const lease = verify();
    if (!lease) return failure('INVALID_CAPABILITY', 'Native capability is no longer valid');
    const settings = settingsStore.get();
    if (action === 'getSettings') return settingsForPage(settings);

    const requestOnly = action === 'requestConfirm';
    const targetAction = requestOnly ? params.targetAction ?? params.confirmAction ?? params.action : action;
    const input = requestOnly ? { ...params, ...params.options } : params;
    if (requestOnly && input.action === targetAction) delete input.action;
    if (requestOnly && !confirmActions.has(targetAction)) return failure('UNKNOWN_ACTION', 'Unsupported confirmation action');
    if (targetAction === 'hunk' && (typeof input.expectedHunkId !== 'string' || !input.expectedHunkId.trim())) {
      return failure('HUNK_ID_REQUIRED', 'expectedHunkId is required');
    }
    const requireWrite = !readActions.has(action);
    const path = input.repoPath ?? input.repo ?? (['addRepo', 'pinRepo'].includes(action) ? input.path : undefined) ??
      (lease.allowedRoots.size === 1 ? lease.allowedRoots.values().next().value : undefined);
    const root = canonicalPath(path);
    // The registry also accepts descendants. Actions must run at an issued Git root,
    // since core can resolve an arbitrary input directory to another repository.
    if (!root || !lease.allowedRoots.has(root) || !verify(root, requireWrite)) {
      return failure('REPO_NOT_ALLOWED', 'Repository is outside the capability roots');
    }
    switch (action) {
      case 'summary': return resolveSummary(root, settings, input.force === true);
      case 'snapshot': {
        validateOptions(action, pick(input, ['focus']), root);
        const snapshot = await core.getRepoSnapshot(root, { force: input.force === true,
          commitLimit: Number.isSafeInteger(input.commitLimit) ? input.commitLimit : 60, customForges: settings.customForges });
        return input.etag && input.etag === snapshot.etag ? { unchanged: true, etag: snapshot.etag, repoRoot: root } : snapshot;
      }
      case 'diff': {
        const options = pick(input, ['mode', 'filePath', 'commitHash', 'baseRef', 'full']);
        validateOptions(action, options, root);
        if (options.filePath) safePath(root, options.filePath, { allowLeafSymlink: options.mode !== 'untracked' });
        return core.getRepoDiff(root, options);
      }
      case 'forge': {
        const options = pick(input, ['branch', 'force']);
        validateOptions(action, pick(options, ['branch']), root);
        return core.getForgeOverview(root, { ...options, force: options.force === true, customForges: settings.customForges });
      }
      case 'draft': return core.getDraftMessage(root, { preferredLang: typeof input.preferredLang === 'string' ? input.preferredLang : 'auto' });
      default: return mutation(targetAction, input, root, lease, settings, verify, requestOnly);
    }
  }

  return Object.assign(async (request, source) => {
    try { return await dispatch(request, source); } catch (error) {
      if (error?.code === 'STALE_DIFF') return failure('STALE_DIFF', 'The selected hunk has changed');
      const sanitized = sanitizeActionError(error);
      console.error('[git-cockpit] native action failed:', request?.action, sanitized);
      return { ok: false, code: 'ACTION_FAILED', error: sanitized,
        ...(error?.operationId ? { operationId: error.operationId } : {}) };
    }
  }, { registry });
}

function canonicalWorkspacePath(uri) {
  if (typeof uri !== 'string') throw new Error('Invalid workspace URI');
  if (isAbsolute(uri)) return uri;
  const url = new URL(uri);
  if (url.protocol !== 'file:' || url.hostname) throw new Error('Workspace URI is not local');
  return fileURLToPath(url);
}
