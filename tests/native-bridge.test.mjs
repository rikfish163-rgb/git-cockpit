import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { createContext, runInContext } from 'node:vm';
import { shipChanges } from '../core/repo-service.mjs';
import { createNativeActionDispatcher } from '../sidecars/git_cockpit/native-actions.mjs';
import { createNativeCdpBridge, resolveDevToolsPortFile } from '../sidecars/git_cockpit/native-bridge.mjs';
import {
  CapabilityRegistry, CHUNK_MAX_CHARS, ConfirmTokenStore, HEARTBEAT_INTERVAL_MS, LEASE_TTL_MS,
  NATIVE_BINDING_NAME, splitReplyChunks,
} from '../sidecars/git_cockpit/native-protocol.mjs';

const source = { targetId: 'hub', mainFrameId: 'main', executionContextId: 7, navGen: 1 };
const hubUrl = 'https://127.0.0.1:8443/c/conversation';
const hubOrigin = new URL(hubUrl).origin;
const repoInfo = (path) => ({ path, inWorkspace: true });
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

async function fixture(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'cockpit-native-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const repoRoot = join(dir, 'repo');
  const otherRoot = join(dir, 'repo-other');
  await Promise.all([mkdir(repoRoot), mkdir(otherRoot)]);
  return { dir, repoRoot, otherRoot };
}

function mockDispatcher(repoRoot, extra = {}) {
  return createNativeActionDispatcher({
    workspaceResolver: async () => ({ kind: 'bound', workspaceUris: [repoRoot] }),
    sessionLaunch: {},
    settingsStore: { get: () => ({ protectedBranches: ['main'], shipDefaultMode: 'commit_push' }) },
    ...extra,
    core: {
      discoverRepositories: async () => [repoInfo(repoRoot)],
      getRepoSummary: async () => ({ repoRoot, head: 'main', counts: { total: 0 } }),
      getRepoSnapshot: async () => ({ repoRoot, status: { head: 'main' }, branches: { local: [{ name: 'main' }] } }),
      ...extra.core,
    },
  });
}

async function bind(dispatcher, overrides = {}) {
  return dispatcher({ action: 'bind', params: { conversationId: 'conversation', ...overrides } }, source);
}

function seedRepo(repoRoot, branch = 'main') {
  git(repoRoot, 'init', '-b', branch);
  git(repoRoot, 'config', 'user.name', 'Test');
  git(repoRoot, 'config', 'user.email', 'test@example.test');
  git(repoRoot, 'commit', '--allow-empty', '-m', 'seed');
}

async function bindActions(dispatcher, repo) {
  const { capabilityId, activeRepo } = await bind(dispatcher);
  assert.equal(activeRepo, repo);
  return (action, params) => dispatcher({ action, capabilityId, params: { repo, ...params } }, source);
}

test('native diff returns full working-file and branch patches', async (t) => {
  const { repoRoot } = await fixture(t);
  seedRepo(repoRoot);
  const file = join(repoRoot, 'a.txt');
  await writeFile(file, 'base line\n');
  git(repoRoot, 'add', 'a.txt');
  git(repoRoot, 'commit', '-m', 'Add file');
  git(repoRoot, 'switch', '-c', 'topic');
  await writeFile(file, 'changed line\n');
  const send = await bindActions(mockDispatcher(repoRoot), repoRoot);
  for (const args of [{ filePath: 'a.txt', mode: 'working' }, { mode: 'branch', baseRef: 'main' }]) {
    const result = await send('diff', { ...args, full: true });
    assert.equal(result.ok === false, false, JSON.stringify(result));
    assert.equal(result.files.length, 1);
    assert.equal(result.files[0].path, 'a.txt');
  }
});

test('capabilities bind to their native source and canonical repository roots', async (t) => {
  const { repoRoot, otherRoot } = await fixture(t);
  let now = 100;
  const registry = new CapabilityRegistry({ now: () => now });
  const lease = registry.issue({ ...source, conversationId: 'conversation', allowedRoots: new Set([repoRoot]), workspaceKind: 'bound' });
  const verify = (patch = {}) => registry.verify({ ...source, capabilityId: lease.capabilityId, repoPath: repoRoot, requireWrite: true, ...patch });
  assert.equal(verify()?.capabilityId, lease.capabilityId);
  assert.equal(verify({ executionContextId: 8 }), null);
  assert.equal(verify({ targetId: 'other' }), null);
  assert.equal(verify({ mainFrameId: 'iframe' }), null);
  assert.equal(verify({ navGen: 2 }), null);
  assert.equal(verify({ repoPath: otherRoot }), null);
  await symlink(otherRoot, join(repoRoot, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(verify({ repoPath: join(repoRoot, 'escape') }), null);
  verify().allowedRoots.add(otherRoot);
  assert.equal(verify({ repoPath: otherRoot }), null);
  now += LEASE_TTL_MS - 1;
  assert.equal(registry.renew({ ...source, capabilityId: lease.capabilityId }).expiresAt, now + LEASE_TTL_MS);
  registry.revokeStaleNav(source.targetId, 2);
  assert.equal(verify(), null);
  const outside = registry.issue({ ...source, workspaceKind: 'outside-of-project', allowedRoots: new Set([repoRoot]) });
  assert.equal(verify({ capabilityId: outside.capabilityId }), null);
  now += LEASE_TTL_MS;
  assert.equal(registry.verify({ ...source, capabilityId: outside.capabilityId }), null);
});

test('confirmation token expires and is bound to its full intent', () => {
  let now = 0;
  const store = new ConfirmTokenStore({ now: () => now });
  const intent = { capabilityId: 'lease', repoRoot: '/repo', action: 'ship', targetBranch: 'main', nonce: 'intent' };
  const token = store.issue(intent);
  for (const field of Object.keys(intent)) {
    assert.equal(store.consume(token, { ...intent, [field]: 'different' }), false);
  }
  assert.equal(store.consume(token, intent), true);
  assert.equal(store.consume(token, intent), false);
  const expired = store.issue(intent);
  now = 60_000;
  assert.equal(store.consume(expired, intent), false);
});

test('protected Ship ignores page overrides and requires a single-use confirmation', async (t) => {
  const { repoRoot } = await fixture(t);
  const shipChanges = t.mock.fn(async () => ({ ok: true }));
  const dispatcher = mockDispatcher(repoRoot, { core: { shipChanges } });
  const { capabilityId } = await bind(dispatcher);
  const params = { repoPath: repoRoot, mode: 'commit_push', autoBranchFromProtected: false,
    allowProtectedPush: true, protectedBranches: [] };
  const ship = (patch = {}) => dispatcher({ action: 'ship', capabilityId, params: { ...params, ...patch } }, source);
  const denied = await ship();
  assert.equal(denied.code, 'CONFIRM_REQUIRED');
  assert.equal(denied.confirmToken, undefined);
  assert.equal(shipChanges.mock.callCount(), 0);
  const { confirmToken } = await dispatcher({ action: 'requestConfirm', capabilityId,
    params: { ...params, targetAction: 'ship' } }, source);
  assert.equal(typeof confirmToken, 'string');
  assert.equal((await ship({ confirmToken, commitTitle: 'different intent' })).code, 'CONFIRM_REQUIRED');
  assert.equal((await ship({ confirmToken })).ok, true);
  assert.equal(shipChanges.mock.calls[0].arguments[1].allowProtectedPush, true);
  assert.deepEqual(shipChanges.mock.calls[0].arguments[1].protectedBranches, ['main']);
  assert.equal((await ship({ confirmToken })).code, 'CONFIRM_REQUIRED');
  assert.equal(shipChanges.mock.callCount(), 1);
  assert.equal((await ship({ autoBranchFromProtected: true })).ok, true);
  assert.equal(shipChanges.mock.calls[1].arguments[1].allowProtectedPush, false);
  assert.match(shipChanges.mock.calls[1].arguments[1].newBranchName, /^feat\//);
});

test('protected pushes require a new confirmation when session risks change', async (t) => {
  const { repoRoot } = await fixture(t);
  let sessionReason;
  const shipChanges = t.mock.fn(async () => ({ ok: true }));
  const pushBranch = t.mock.fn(async () => ({ ok: true }));
  const send = await bindActions(mockDispatcher(repoRoot, {
    core: { shipChanges, pushBranch },
    sessionLaunch: { checkSafeForGitMutation: async () => ({ allowed: !sessionReason, reason: sessionReason }) },
  }), repoRoot);
  for (const [action, args, mutate] of [
    ['ship', { mode: 'commit_push', autoBranchFromProtected: false }, shipChanges],
    ['push', { branch: 'main', autoPullRebase: true }, pushBranch],
  ]) {
    sessionReason = undefined;
    const confirm = () => send('requestConfirm', { ...args, targetAction: action });
    const idle = await confirm();
    assert.equal(idle.reason, 'Push targets a protected branch');
    sessionReason = 'An active conversation is using this checkout.';
    const active = await send(action, { ...args, confirmToken: idle.confirmToken });
    assert.equal(active.code, 'CONFIRM_REQUIRED');
    assert.equal(active.reason, sessionReason);
    const firstSession = await confirm();
    sessionReason = 'Checkout activity could not be determined.';
    assert.equal((await send(action, { ...args, confirmToken: firstSession.confirmToken })).code, 'CONFIRM_REQUIRED');
    assert.equal(mutate.mock.callCount(), 0);
    const latest = await confirm();
    assert.equal((await send(action, { ...args, confirmToken: latest.confirmToken })).ok, true);
    assert.equal(mutate.mock.callCount(), 1);
  }
});

test('stash drop confirmation follows the exact stash behind the selector', async (t) => {
  const { repoRoot } = await fixture(t);
  seedRepo(repoRoot);
  let beforeDrop;
  const stash = async (message) => {
    await writeFile(join(repoRoot, 'a.txt'), message);
    git(repoRoot, 'stash', 'push', '-u', '-m', message);
    return git(repoRoot, 'rev-parse', 'stash@{0}');
  };
  const send = await bindActions(mockDispatcher(repoRoot, {
    sessionLaunch: { checkSafeForGitMutation: async () => {
      await beforeDrop?.();
      return { allowed: true };
    } },
  }), repoRoot);
  const args = { action: 'drop', ref: 'stash@{0}' };
  const confirm = () => send('requestConfirm', { ...args, targetAction: 'stash' });
  const firstOid = await stash('first');
  const { confirmToken } = await confirm();
  assert.equal(typeof confirmToken, 'string');
  const secondOid = await stash('second');
  assert.equal((await send('stash', { ...args, confirmToken })).code, 'CONFIRM_REQUIRED');
  assert.equal(git(repoRoot, 'stash', 'list', '--format=%H'), `${secondOid}\n${firstOid}`);

  const second = await confirm();
  let thirdOid;
  beforeDrop = async () => { thirdOid = await stash('third'); };
  assert.equal((await send('stash', { ...args, confirmToken: second.confirmToken })).code, 'CONFIRM_REQUIRED');
  beforeDrop = undefined;
  assert.equal(git(repoRoot, 'stash', 'list', '--format=%H'), `${thirdOid}\n${secondOid}\n${firstOid}`);

  const latest = await confirm();
  assert.equal((await send('stash', { action: 'drop', confirmToken: latest.confirmToken })).ok, true);
  assert.equal(git(repoRoot, 'stash', 'list', '--format=%H'), `${secondOid}\n${firstOid}`);
});

test('discard confirmation is invalidated by a branch switch or a new HEAD', async (t) => {
  const { repoRoot } = await fixture(t);
  seedRepo(repoRoot);
  const file = join(repoRoot, 'a.txt');
  await writeFile(file, 'base\n');
  git(repoRoot, 'add', 'a.txt');
  git(repoRoot, 'commit', '-m', 'Add file');
  await writeFile(file, 'keep my edit\n');
  const dispatcher = createNativeActionDispatcher({
    workspaceResolver: async () => ({ kind: 'bound', workspaceUris: [repoRoot] }),
    sessionLaunch: {},
    settingsStore: { get: () => ({}) },
  });
  const send = await bindActions(dispatcher, repoRoot);
  const args = { paths: ['a.txt'] };
  const confirm = () => send('requestConfirm', { ...args, targetAction: 'discard' });
  const main = await confirm();
  git(repoRoot, 'switch', '-c', 'topic');
  assert.equal((await send('discard', { ...args, confirmToken: main.confirmToken })).code, 'CONFIRM_REQUIRED');
  const topic = await confirm();
  git(repoRoot, 'commit', '--allow-empty', '-m', 'Move topic HEAD');
  assert.equal((await send('discard', { ...args, confirmToken: topic.confirmToken })).code, 'CONFIRM_REQUIRED');
  assert.equal(await readFile(file, 'utf8'), 'keep my edit\n');
  const latest = await confirm();
  assert.equal((await send('discard', { ...args, confirmToken: latest.confirmToken })).ok, true);
  assert.equal(await readFile(file, 'utf8'), 'base\n');
});

test('native Ship resume validates the journal owner and uses the recorded mode and branch for guards', async (t) => {
  const { dir, repoRoot, otherRoot } = await fixture(t);
  const resumeOperationId = 'a667fe7c-b711-4bb8-8a51-336218c86d6b';
  const journal = (repoRoot, mode) => writeFile(join(dir, 'ship-ops.json'), JSON.stringify({
    [resumeOperationId]: { repoRoot, branch: 'main', mode },
  }));
  t.mock.method(console, 'error', () => {});
  const shipChanges = t.mock.fn(async () => ({ ok: true }));
  let activeSession = false;
  const checkSafeForGitMutation = t.mock.fn(async () => ({ allowed: !activeSession, reason: 'Agent is running' }));
  const send = await bindActions(mockDispatcher(repoRoot, {
    dataDir: dir, core: { shipChanges, getRepoSnapshot: async () => ({ status: { head: 'topic' } }) },
    sessionLaunch: { checkSafeForGitMutation },
  }), repoRoot);
  const args = { resumeOperationId, mode: 'commit', newBranchName: 'other-branch' };
  assert.match((await send('ship', { resumeOperationId: '../other' })).error, /Invalid.*operation ID/i);
  assert.match((await send('ship', args)).error, /Ship operation not found for this worktree/);
  await journal(otherRoot, 'commit_push');
  assert.match((await send('ship', args)).error, /Ship operation not found for this worktree/);
  assert.equal(shipChanges.mock.callCount(), 0);
  assert.equal(checkSafeForGitMutation.mock.callCount(), 0);

  await journal(repoRoot, 'commit_push');
  const blocked = await send('ship', args);
  assert.equal(blocked.code, 'CONFIRM_REQUIRED');
  assert.equal(blocked.reason, 'Push targets a protected branch');
  assert.equal(checkSafeForGitMutation.mock.calls[0].arguments[1].targetBranch, 'main');
  const { confirmToken } = await send('requestConfirm', { ...args, targetAction: 'ship' });
  assert.equal((await send('ship', { ...args, confirmToken })).ok, true);
  const options = shipChanges.mock.calls[0].arguments[1];
  assert.equal(options.resumeOperationId, resumeOperationId);
  assert.equal(options.dataDir, dir);
  assert.equal(options.allowProtectedPush, true);
  assert.equal(options.newBranchName, args.newBranchName);

  await journal(repoRoot, 'commit');
  activeSession = true;
  const commit = { ...args, mode: 'commit_push' };
  assert.equal((await send('ship', commit)).reason, 'Agent is running');
  const active = await send('requestConfirm', { ...commit, targetAction: 'ship' });
  assert.equal((await send('ship', { ...commit, confirmToken: active.confirmToken })).ok, true);
  assert.equal(shipChanges.mock.calls[1].arguments[1].allowProtectedPush, false);
});

test('removeWorktree authorizes a linked sibling and still checks sessions and unrelated paths', async (t) => {
  const { dir, repoRoot, otherRoot } = await fixture(t);
  seedRepo(repoRoot);
  seedRepo(otherRoot);
  const worktreePath = join(dir, '.worktrees', 'repo', 'topic');
  git(repoRoot, 'worktree', 'add', '-b', 'topic', worktreePath);
  const alias = join(dir, 'alias');
  await symlink(worktreePath, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const checkSafeForGitMutation = t.mock.fn(async () => ({ allowed: false, reason: 'Agent is running' }));
  const send = await bindActions(mockDispatcher(repoRoot, { sessionLaunch: { checkSafeForGitMutation } }), repoRoot);
  assert.equal((await send('removeWorktree', { worktreePath: otherRoot })).code, 'REPO_NOT_ALLOWED');
  assert.equal(checkSafeForGitMutation.mock.callCount(), 0);
  const blocked = await send('removeWorktree', { worktreePath: alias });
  assert.equal(blocked.code, 'CONFIRM_REQUIRED');
  assert.equal(checkSafeForGitMutation.mock.calls[0].arguments[0], worktreePath);
  const result = await send('removeWorktree', { worktreePath, confirmToken: blocked.confirmToken });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.removedPath, worktreePath);
  assert.doesNotMatch(git(repoRoot, 'worktree', 'list', '--porcelain'), /refs\/heads\/topic/);
});

test('push accepts local branches and rejects unconfirmed protected refs', async (t) => {
  const { repoRoot } = await fixture(t);
  const pushBranch = t.mock.fn(async () => ({ ok: true }));
  const dispatcher = mockDispatcher(repoRoot, { core: { pushBranch } });
  const { capabilityId } = await bind(dispatcher);
  const params = { repoPath: repoRoot, branch: 'refs/heads/main', allowProtectedPush: true };
  const push = (options) => dispatcher({ action: 'push', capabilityId, params: { ...params, ...options } }, source);
  assert.equal((await push({ branch: 'HEAD' })).ok, false);
  assert.equal((await push({ branch: 'topic:main' })).ok, false);
  assert.equal((await push()).code, 'CONFIRM_REQUIRED');
  assert.equal(pushBranch.mock.callCount(), 0);
  const { confirmToken } = await dispatcher({ action: 'requestConfirm', capabilityId,
    params: { ...params, targetAction: 'push' } }, source);
  assert.equal((await push({ confirmToken })).ok, true);
  assert.equal(pushBranch.mock.calls[0].arguments[1].allowProtectedPush, true);
  assert.equal((await push({ confirmToken })).code, 'CONFIRM_REQUIRED');
});

test('real Git push pins both refs even when the remote config maps the source to main', async (t) => {
  const { repoRoot, otherRoot } = await fixture(t);
  git(repoRoot, 'init', '-b', 'topic');
  git(repoRoot, '-c', 'user.name=Test', '-c', 'user.email=test@example.test',
    'commit', '--allow-empty', '-m', 'seed');
  git(otherRoot, 'init', '--bare');
  git(repoRoot, 'remote', 'add', 'origin', otherRoot);
  git(repoRoot, 'config', 'remote.origin.push', 'refs/heads/topic:refs/heads/main');
  const dispatcher = createNativeActionDispatcher({
    workspaceResolver: async () => ({ kind: 'bound', workspaceUris: [repoRoot] }),
    sessionLaunch: {},
    settingsStore: { get: () => ({ protectedBranches: ['main'], shipAutoPullRebase: false }) },
  });
  const { capabilityId } = await bind(dispatcher);
  const result = await dispatcher({ action: 'push', capabilityId, params: { repo: repoRoot } }, source);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(git(otherRoot, 'for-each-ref', '--format=%(refname)'), 'refs/heads/topic');
});

async function shipFixture(t, { branch = 'topic', blocked = false } = {}) {
  const { dir, repoRoot, otherRoot: remote } = await fixture(t);
  git(repoRoot, 'init', '-b', branch);
  git(repoRoot, 'config', 'user.name', 'Test');
  git(repoRoot, 'config', 'user.email', 'test@example.test');
  git(repoRoot, 'config', 'core.logAllRefUpdates', 'false');
  git(repoRoot, 'commit', '--allow-empty', '-m', 'seed');
  const initialHead = git(repoRoot, 'rev-parse', 'HEAD');
  git(remote, 'init', '--bare');
  git(repoRoot, 'remote', 'add', 'origin', remote);
  await writeFile(join(repoRoot, 'change.txt'), 'ship this\n');

  const repoRootUri = pathToFileURL(repoRoot).href;
  const dispatcher = createNativeActionDispatcher({
    dataDir: dir,
    workspaceOptions: {
      fetcher: async (method) => {
        const conversation = {
          id: 'conversation', metadata: { projectId: 'project' }, annotations: { title: 'Workspace session' },
          state: { runState: blocked ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE' }, workspaceUris: [repoRootUri],
        };
        return method === 'GetConversation' ? { conversation } : { conversations: [conversation] };
      },
    },
  });
  const { capabilityId, activeRepo } = await bind(dispatcher);
  assert.equal(activeRepo, repoRoot);
  const send = (action, params) => dispatcher({ action, capabilityId, params: { repoPath: repoRoot, ...params } }, source);
  return { dir, repoRoot, remote, initialHead, send };
}

test('real Git Ship commits and pushes with or without a session confirmation', async (t) => {
  for (const mode of ['commit', 'commit_push']) {
    for (const blocked of [false, true]) {
      await t.test(`${mode} with ${blocked ? 'running' : 'idle'} session`, async (t) => {
        const protectedShip = mode === 'commit_push' && blocked;
        const { repoRoot, remote, initialHead, send } = await shipFixture(t, { branch: protectedShip ? 'main' : 'topic', blocked });
        const commitTitle = protectedShip ? '修复提交问题' : 'Ship from native action';
        const branch = protectedShip ? 'feat/changes-3' : 'topic';
        const params = { mode, commitTitle };
        if (protectedShip) {
          git(repoRoot, 'branch', 'feat/changes');
          git(repoRoot, 'branch', 'feat/changes-2');
          t.mock.timers.enable({ apis: ['Date'], now: 59_999 });
        }

        let result = await send('ship', params);
        if (blocked) {
          assert.equal(result.code, 'CONFIRM_REQUIRED');
          assert.equal(result.reason, 'An active conversation is using this checkout.');
          assert.equal(result.confirmToken, undefined);
          const { confirmToken } = await send('requestConfirm', { ...params, targetAction: 'ship' });
          assert.equal(typeof confirmToken, 'string');
          assert.equal(git(repoRoot, 'rev-parse', 'HEAD'), initialHead);
          assert.equal(git(remote, 'for-each-ref', 'refs/heads'), '');
          if (protectedShip) t.mock.timers.tick(2);
          result = await send('ship', { ...params, confirmToken });
        }
        assert.equal(result.ok, true, JSON.stringify(result));
        assert.equal(result.branch, branch);
        const head = git(repoRoot, 'rev-parse', 'HEAD');
        assert.equal(git(repoRoot, 'rev-parse', 'HEAD^'), initialHead);
        assert.equal(git(repoRoot, 'log', '-1', '--format=%s'), commitTitle);
        assert.equal(git(repoRoot, 'show', 'HEAD:change.txt'), 'ship this');
        if (mode === 'commit_push') {
          assert.equal(git(remote, 'rev-parse', `refs/heads/${branch}`), head);
        } else {
          assert.equal(git(remote, 'for-each-ref', 'refs/heads'), '');
        }
        if (protectedShip) {
          for (const name of ['main', 'feat/changes', 'feat/changes-2']) {
            assert.equal(git(repoRoot, 'rev-parse', name), initialHead);
          }
        }
      });
    }
  }
});

test('core Ship picks the first free suffix for a generated branch and preserves explicit branch names', async (t) => {
  const { dir, repoRoot, remote, initialHead } = await shipFixture(t, { branch: 'main' });
  git(repoRoot, 'branch', 'feat/ship-test');
  git(repoRoot, 'branch', 'feat/ship-test-2');
  const options = { mode: 'commit_push', commitTitle: 'Ship test', dataDir: dir };
  await assert.rejects(shipChanges(repoRoot, { ...options, newBranchName: 'feat/ship-test' }), { exitCode: 128 });
  assert.equal(git(repoRoot, 'rev-parse', 'HEAD'), initialHead);
  const result = await shipChanges(repoRoot, options);
  assert.equal(result.branch, 'feat/ship-test-3');
  assert.equal(git(remote, 'rev-parse', 'refs/heads/feat/ship-test-3'), git(repoRoot, 'rev-parse', 'HEAD'));
});

test('Ship can commit when the HEAD reflog probe exits 128', { skip: process.platform === 'win32' }, async (t) => {
  const { dir, repoRoot, initialHead, send } = await shipFixture(t);
  assert.throws(() => git(repoRoot, 'reflog', 'exists', 'HEAD'), { status: 1 });
  const bin = join(dir, 'bin');
  await mkdir(bin);
  // Some Git versions return an empty success for a missing reflog. Force the
  // other exit status for this probe while running the rest of Ship with Git.
  await writeFile(join(bin, 'git'), `#!/bin/sh
for arg in "$@"; do
  case "$arg" in
    --grep-reflog=^git-cockpit:ship:*)
      echo 'fatal: no HEAD reflog' >&2
      exit 128 ;;
  esac
done
PATH=\${PATH#*:} exec git "$@"
`, { mode: 0o700 });
  const originalPath = process.env.PATH;
  t.after(() => { process.env.PATH = originalPath; });
  process.env.PATH = `${bin}${delimiter}${originalPath}`;
  const result = await send('ship', { mode: 'commit', commitTitle: 'Commit without a reflog' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(git(repoRoot, 'rev-parse', 'HEAD^'), initialHead);
  assert.equal(git(repoRoot, 'log', '-1', '--format=%s'), 'Commit without a reflog');
});

test('native Ship surfaces a sanitized push failure and resumes the recorded operation', async (t) => {
  const { repoRoot, remote, initialHead, send } = await shipFixture(t);
  const log = t.mock.method(console, 'error', () => {});
  const hook = join(repoRoot, '.git', 'hooks', 'pre-push');
  await writeFile(hook, `#!/bin/sh
printf '%s\\n' 'Push denied for https://user:secret@example.com/repo.git' \\
  'Authorization: Bearer private-bearer' 'ghp_private glpat-private' \\
  'x-antigravity-csrf-token: private-csrf' '${'x'.repeat(500)}' >&2
exit 1
`, { mode: 0o700 });
  const result = await send('ship', { mode: 'commit_push', commitTitle: 'Commit before rejected push' });
  assert.equal(result.code, 'ACTION_FAILED');
  assert.match(result.operationId, /^[a-f0-9-]{36}$/);
  assert.match(result.error, /Push denied for https:\/\/\*\*\*@example\.com\/repo\.git/);
  assert.doesNotMatch(result.error, /user:secret|private|[\r\n]| {2}/);
  assert.ok(result.error.length <= 360);
  assert.deepEqual(log.mock.calls.map(({ arguments: args }) => args), [
    ['[git-cockpit] native action failed:', 'ship', result.error],
  ]);
  assert.equal(git(repoRoot, 'log', '-1', '--format=%s'), 'Commit before rejected push');
  assert.equal(git(remote, 'for-each-ref', 'refs/heads'), '');
  const head = git(repoRoot, 'rev-parse', 'HEAD');
  await rm(hook);
  const resumed = await send('ship', { resumeOperationId: result.operationId });
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.equal(resumed.operationId, result.operationId);
  assert.equal(git(repoRoot, 'rev-parse', 'HEAD^'), initialHead);
  assert.equal(git(repoRoot, 'rev-parse', 'HEAD'), head);
  assert.equal(git(remote, 'rev-parse', 'refs/heads/topic'), head);
});

test('Ship creates the PR or returns a Web URL after a forge CLI list failure', { skip: process.platform === 'win32' }, async (t) => {
  const { dir } = await fixture(t);
  const bin = join(dir, 'bin');
  await mkdir(bin);
  const originalPath = process.env.PATH;
  t.after(() => { process.env.PATH = originalPath; });
  process.env.PATH = `${bin}${delimiter}${originalPath}`;
  for (const [cli, command, output] of [
    ['gh', 'pr', 'https://github.com/example/repo/pull/42'],
    ['glab', 'mr', 'Created successfully'],
  ]) {
    await writeFile(join(bin, cli), `#!/bin/sh
case "$1:$2" in
  --version:) echo '${cli} mock' ;;
  ${command}:list)
    # Fail the recovery lookup, then report no open PR to the create path.
    case " $* " in
      *" --state open "*) exit 1 ;;
    esac
    echo 'Transient list failure' >&2
    exit 2 ;;
  ${command}:view) exit 1 ;;
  ${command}:create) echo '${output}' ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 });
  }
  for (const [cli, domain] of [['gh', 'github.com'], ['glab', 'gitlab.com']]) {
    const { repoRoot, remote, send } = await shipFixture(t);
    git(repoRoot, 'remote', 'set-url', 'origin', `https://${domain}/example/repo.git`);
    git(repoRoot, 'remote', 'set-url', '--push', 'origin', remote);
    const result = await send('ship', { mode: 'commit_push_pr', commitTitle: 'Publish change', baseBranch: 'main' });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.pr.provider, cli);
    assert.match(result.pr.url, cli === 'gh' ? /\/pull\/42$/ : /\/merge_requests\/new\?/);
    assert.equal(git(remote, 'rev-parse', 'refs/heads/topic'), git(repoRoot, 'rev-parse', 'HEAD'));
  }
});

test('Hunk IDs are mandatory and active checkout overrides are one-time', async (t) => {
  const { repoRoot } = await fixture(t);
  const applyHunkAction = t.mock.fn(async () => ({ ok: true }));
  const switchBranch = t.mock.fn(async () => ({ ok: true }));
  const checkSafeForGitMutation = t.mock.fn(async () => ({ allowed: false, reason: 'Agent is running' }));
  const dispatcher = mockDispatcher(repoRoot, { core: { applyHunkAction, switchBranch },
    sessionLaunch: { checkSafeForGitMutation } });
  const { capabilityId } = await bind(dispatcher);
  const send = (action, params) => dispatcher({ action, capabilityId, params }, source);
  const file = { repo: repoRoot, filePath: 'file.txt', hunkIndex: 0 };
  assert.equal((await send('hunk', file)).code, 'HUNK_ID_REQUIRED');
  assert.equal(applyHunkAction.mock.callCount(), 0);
  assert.equal((await send('hunk', { ...file, expectedHunkId: 'hunk-1' })).ok, true);
  assert.equal(applyHunkAction.mock.calls[0].arguments[1].requireHunkId, true);
  const args = { repo: repoRoot, branch: 'topic' };
  const { code, confirmToken, reason } = await send('switchBranch', args);
  assert.equal(code, 'CONFIRM_REQUIRED');
  assert.equal(reason, 'Agent is running');
  assert.equal(checkSafeForGitMutation.mock.calls[0].arguments[0], repoRoot);
  assert.equal((await send('switchBranch', { ...args, confirmToken })).ok, true);
  assert.equal((await send('switchBranch', { ...args, confirmToken })).code, 'CONFIRM_REQUIRED');
  assert.equal(switchBranch.mock.callCount(), 1);
});

test('an outside-of-project binding cannot turn manual, pinned or distant paths into write access', async (t) => {
  const { repoRoot } = await fixture(t);
  const stageFiles = t.mock.fn();
  const discoverRepositories = t.mock.fn(async () => [repoInfo(repoRoot)]);
  const dispatcher = mockDispatcher(repoRoot, { core: { discoverRepositories, stageFiles },
    workspaceResolver: async () => ({ kind: 'empty', projectId: 'outside-of-project', workspaceUris: [repoRoot] }) });
  const lease = await bind(dispatcher);
  assert.equal(lease.workspaceKind, 'outside-of-project');
  assert.deepEqual(lease.repos, []);
  assert.equal((await bind(dispatcher, { manualRepo: repoRoot })).code, 'REPO_NOT_ALLOWED');
  assert.equal((await dispatcher({ action: 'stage', capabilityId: lease.capabilityId, params: { repo: repoRoot } }, source)).code,
    'REPO_NOT_ALLOWED');
  assert.equal(discoverRepositories.mock.callCount(), 0);
  assert.equal(stageFiles.mock.callCount(), 0);
});

test('port file resolution and UTF-16 chunks', () => {
  assert.equal(resolveDevToolsPortFile({ platform: 'linux', env: {}, home: '/home/user' }),
    '/home/user/.config/Antigravity/DevToolsActivePort');
  assert.equal(resolveDevToolsPortFile({ platform: 'darwin', env: {}, home: '/Users/user' }),
    '/Users/user/Library/Application Support/Antigravity/DevToolsActivePort');
  assert.equal(resolveDevToolsPortFile({ platform: 'win32', env: { APPDATA: 'C:\\Roaming' } }),
    'C:\\Roaming\\Antigravity\\DevToolsActivePort');
  assert.equal(resolveDevToolsPortFile({ platform: 'linux', env: { APPDATA: 'D:\\Roaming' }, home: '/wsl-user', wsl: true }),
    '/mnt/d/Roaming/Antigravity/DevToolsActivePort');
  assert.equal(resolveDevToolsPortFile({ env: { ANTIGRAVITY_CDP_PORT_FILE: '/override' } }), '/override');
  assert.deepEqual(splitReplyChunks('ab😀cd', 3), ['ab', '😀c', 'd']);
});

test('the bridge stays idle in SSH mode without a local port file', async (t) => {
  const { dir } = await fixture(t);
  const saved = { portFile: process.env.ANTIGRAVITY_CDP_PORT_FILE, ssh: process.env.SSH_CONNECTION };
  process.env.ANTIGRAVITY_CDP_PORT_FILE = join(dir, 'missing');
  process.env.SSH_CONNECTION = 'remote';
  t.after(() => {
    for (const [key, value] of Object.entries({ ANTIGRAVITY_CDP_PORT_FILE: saved.portFile, SSH_CONNECTION: saved.ssh })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const bridge = createNativeCdpBridge();
  await bridge.start();
  assert.deepEqual(bridge.health(), { running: true, connected: false, targets: 0, boundTargets: 0 });
  await bridge.close();
});

function websocketFrame(opcode, data) {
  const payload = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const header = Buffer.alloc(payload.length < 126 ? 2 : payload.length < 65536 ? 4 : 10);
  header[0] = 0x80 | opcode;
  if (header.length === 2) header[1] = payload.length;
  else if (header.length === 4) {
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  return Buffer.concat([header, payload]);
}

function readClientFrames(onFrame) {
  let buffer = Buffer.alloc(0);
  return (data) => {
    buffer = Buffer.concat([buffer, data]);
    while (buffer.length >= 2) {
      const kind = buffer[1] & 0x7f;
      const offset = kind < 126 ? 2 : kind === 126 ? 4 : 10;
      if (buffer.length < offset + 4) return;
      const length = kind < 126 ? kind : kind === 126 ? buffer.readUInt16BE(2) : Number(buffer.readBigUInt64BE(2));
      if (buffer.length < offset + 4 + length) return;
      const opcode = buffer[0] & 0x0f;
      const payload = buffer.subarray(offset + 4, offset + 4 + length);
      for (let index = 0; index < payload.length; index++) payload[index] ^= buffer[offset + index % 4];
      buffer = buffer.subarray(offset + 4 + length);
      onFrame(opcode, payload);
    }
  };
}

async function mockCdp(t, dir) {
  const calls = [];
  const messages = [];
  const sockets = new Set();
  let send;
  let frameUrl = hubUrl;
  let context = 7;
  let disposed = 0;
  let dropNextBind = false;
  let documentScript;
  const hubTarget = { targetId: 'hub', type: 'page', url: hubUrl, title: 'Antigravity Hub' };
  const world = createContext({
    location: { origin: hubOrigin, pathname: '/c/conversation' },
    document: { documentElement: {}, title: 'Antigravity Hub' },
    report: (message) => messages.push(message),
    disposed: () => { disposed++; },
    [NATIVE_BINDING_NAME]: (payload) => {
      const request = JSON.parse(payload);
      if (request.op === 'bind' && dropNextBind) {
        dropNextBind = false;
        return;
      }
      call(request);
    },
  });
  world.window = world;
  world.top = world;

  function emit(method, params) { send({ method, sessionId: 'session', params }); }
  function announceContext() {
    emit('Runtime.executionContextCreated', { context: { id: context, uniqueId: `unique-${context}`,
      origin: hubOrigin, auxData: { isDefault: true, frameId: 'main' } } });
  }
  function call(request, executionContextId = context) {
    emit('Runtime.bindingCalled', { name: NATIVE_BINDING_NAME, executionContextId, payload: JSON.stringify(request) });
  }

  function handleCommand(payload) {
    const message = JSON.parse(payload.toString());
    calls.push(message);
    const { method, id, params, sessionId } = message;
    let result = {};
    if (method === 'Target.getTargets') result = { targetInfos: [hubTarget,
      { ...hubTarget, targetId: 'external', url: 'https://example.test/c/conversation' },
      { ...hubTarget, targetId: 'devtools', url: `${hubOrigin}/devtools/inspector.html` },
      { ...hubTarget, targetId: 'frame', type: 'iframe' }] };
    if (method === 'Target.attachToTarget') result = { sessionId: 'session' };
    if (method === 'Page.getFrameTree') result = { frameTree: { frame: { id: 'main', url: frameUrl } } };
    if (method === 'Runtime.enable') announceContext();
    if (method === 'Page.addScriptToEvaluateOnNewDocument') {
      documentScript = params.source;
      result = { identifier: 'overlay-script' };
    }
    if (method === 'Runtime.evaluate') {
      assert.equal(params.uniqueContextId, `unique-${context}`);
      result = { result: { value: runInContext(params.expression, world) } };
    }
    send({ id, sessionId, result });
  }

  const server = createServer();
  server.on('upgrade', (req, socket, head) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    send = (message) => socket.write(websocketFrame(1, JSON.stringify(message)));
    const receive = readClientFrames((opcode, payload) => {
      if (opcode === 8) { socket.end(websocketFrame(8, payload)); return; }
      handleCommand(payload);
    });
    socket.on('data', receive);
    receive(head);
  });
  server.listen(0, '127.0.0.1');
  let port;
  try {
    await once(server, 'listening');
    port = server.address().port;
    t.after(() => {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => server.close(resolve));
    });
  } catch (error) {
    if (!['EPERM', 'EACCES'].includes(error.code)) throw error;
    t.diagnostic('Loopback listen restricted. Exercising the same mock CDP server over an in-memory WebSocket.');
    port = 9222;
    class InMemoryWebSocket extends EventTarget {
      readyState = 0;
      bufferedAmount = 0;

      constructor(url) {
        super();
        assert.equal(url, 'ws://127.0.0.1:9222/devtools/browser/test');
        sockets.add(this);
        send = (message) => queueMicrotask(() =>
          this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) })));
        queueMicrotask(() => {
          if (this.readyState !== 0) return;
          this.readyState = 1;
          this.dispatchEvent(new Event('open'));
        });
      }

      send(data) { queueMicrotask(() => handleCommand(data)); }

      close() {
        this.readyState = 3;
        sockets.delete(this);
        this.dispatchEvent(new Event('close'));
      }
    }
    const original = globalThis.WebSocket;
    globalThis.WebSocket = InMemoryWebSocket;
    t.after(() => { globalThis.WebSocket = original; });
  }
  const portFile = join(dir, 'DevToolsActivePort');
  await writeFile(portFile, `${port}\n/devtools/browser/test\n`);
  return { calls, messages, portFile, call, emit, get disposed() { return disposed; },
    get connected() { return sockets.size > 0; },
    disconnect() {
      for (const socket of sockets) {
        if (socket.destroy) socket.destroy();
        else socket.close();
      }
    },
    dropBind() { dropNextBind = true; },
    navigate(pathname) {
      emit('Runtime.executionContextDestroyed', { executionContextId: context, executionContextUniqueId: `unique-${context}` });
      frameUrl = hubOrigin + pathname;
      context++;
      world.location.pathname = pathname;
      delete world.__gitCockpitNative;
      emit('Page.frameNavigated', { frame: { id: 'main', url: frameUrl } });
      announceContext();
      runInContext(documentScript, world);
    } };
}

async function until(predicate) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const result = predicate();
    if (result) return result;
    await delay(10);
  }
  assert.fail('Timed out waiting for the mocked CDP result');
}

function useCdpPort(t, cdp) {
  const previous = process.env.ANTIGRAVITY_CDP_PORT_FILE;
  process.env.ANTIGRAVITY_CDP_PORT_FILE = cdp.portFile;
  t.after(() => {
    if (previous === undefined) delete process.env.ANTIGRAVITY_CDP_PORT_FILE;
    else process.env.ANTIGRAVITY_CDP_PORT_FILE = previous;
  });
}

async function writeOverlay(dir, extraSource = '') {
  const overlayScriptPath = join(dir, 'overlay.js');
  await writeFile(overlayScriptPath, `
    globalThis.__gitCockpitNative = {
      receiveReply(id, navGen, payload) { report(typeof id === 'object' ? id : { id, navGen, payload }); },
      receiveChunk(id, navGen, index, total, data) { report({ id, navGen, index, total, data }); },
      receivePush(payload) { report(payload); },
      dispose() { disposed(); delete globalThis.__gitCockpitNative; }
    };
    ${extraSource}
  `);
  return overlayScriptPath;
}

test('bridge binds a Hub, chunks replies, pushes heartbeats, revokes on navigation and disposes', async (t) => {
  const { dir, repoRoot } = await fixture(t);
  const cdp = await mockCdp(t, dir);
  useCdpPort(t, cdp);
  const interval = globalThis.setInterval;
  let heartbeat;
  t.mock.method(globalThis, 'setInterval', (callback, ms, ...args) => {
    if (ms === HEARTBEAT_INTERVAL_MS) heartbeat = callback;
    return interval(callback, ms, ...args);
  });
  const overlayScriptPath = await writeOverlay(dir);
  const big = `start:${'a'.repeat(CHUNK_MAX_CHARS - 18)}😀${'中'.repeat(CHUNK_MAX_CHARS / 2)}:end`;
  let resolveSlow;
  let confirmTime = 0;
  const shipChanges = t.mock.fn(async () => ({ ok: true }));
  const nativeDispatcher = mockDispatcher(repoRoot, {
    confirmTokenStore: new ConfirmTokenStore({ now: () => confirmTime }),
    core: { shipChanges, getRepoDiff: async (_, { filePath }) => {
      if (filePath === 'slow.txt') return new Promise((resolve) => { resolveSlow = resolve; });
      return { big };
    } },
  });
  const dispatcher = Object.assign(async (request, source) => {
    if (request.params?.filePath === 'bridge-error.txt') {
      throw Object.assign(new Error('Git refused https://name:password@example.com/repo.git\n{"csrfToken":"csrf-secret"}'), {
        operationId: 'operation-id',
      });
    }
    return nativeDispatcher(request, source);
  }, { registry: nativeDispatcher.registry });
  const watcher = new EventEmitter();
  let released = 0;
  watcher.subscribe = async () => ({ release: () => { released++; } });
  const bridge = createNativeCdpBridge({ overlayScriptPath, dispatcher, watcher });
  t.after(() => bridge.close());
  await Promise.all([bridge.start(), until(() => cdp.calls.some(({ method }) => method === 'Target.getTargets'))]);
  await until(() => cdp.calls.some(({ method, params }) => method === 'Runtime.evaluate' && params.expression.includes('receiveChunk')));
  assert.deepEqual(cdp.calls.filter(({ method }) => method === 'Target.attachToTarget').map(({ params }) => params.targetId), ['hub']);
  assert.ok(cdp.calls.some(({ method, params }) => method === 'Runtime.addBinding' && params.name === NATIVE_BINDING_NAME));

  const call = (id, action, capabilityId, { navGen = 1, executionContextId = undefined } = {}) =>
    cdp.call({ id, action, navGen, capabilityId, params: { repoPath: repoRoot } }, executionContextId);
  const byId = (id) => cdp.messages.find((message) => message.id === id);
  call('bind', 'bind');
  const { payload: lease } = await until(() => byId('bind'));
  assert.equal(lease.activeRepo, repoRoot);
  assert.equal(bridge.health().boundTargets, 1);
  call('forged', 'diff', lease.capabilityId, { executionContextId: 777 });
  call('diff', 'diff', lease.capabilityId);
  const first = await until(() => byId('diff'));
  const chunks = await until(() => {
    const list = cdp.messages.filter(({ id }) => id === 'diff');
    return list.length === first.total ? list : false;
  });
  assert.ok(first.total > 1);
  assert.deepEqual(chunks.map(({ index }) => index), chunks.map((_, index) => index));
  assert.deepEqual(JSON.parse(chunks.map(({ data }) => data).join('')), { big });
  assert.equal(byId('forged'), undefined);
  call('renew', 'heartbeat', lease.capabilityId);
  assert.equal((await until(() => byId('renew'))).payload.leaseMs, LEASE_TTL_MS);
  heartbeat();
  assert.equal((await until(() => cdp.messages.find(({ event }) => event === 'heartbeat'))).navGen, 1);
  watcher.emit('change', { repoRoot });
  assert.equal((await until(() => cdp.messages.find(({ event }) => event === 'pushSummary'))).data.repoRoot, repoRoot);

  cdp.call({ id: 'slow', navGen: 1, action: 'diff', capabilityId: lease.capabilityId,
    params: { repoPath: repoRoot, filePath: 'slow.txt' } });
  await until(() => resolveSlow);
  cdp.navigate('/c/next');
  call('old', 'summary', lease.capabilityId, { navGen: 1 });
  assert.equal((await until(() => byId('old'))).payload.code, 'INVALID_CAPABILITY');
  resolveSlow({ big });
  cdp.call({ id: 'rebind', op: 'bind', navGen: 1, conversationId: 'next', params: {} });
  const { result: rebound } = await until(() => byId('rebind'));
  assert.notEqual(rebound.capabilityId, lease.capabilityId);
  assert.ok(rebound.navGen > lease.navGen);
  assert.equal(rebound.repoRoot, repoRoot);
  cdp.call({ id: 'snapshot', op: 'snapshot', navGen: 1, conversationId: 'next', params: { repo: repoRoot } });
  assert.equal((await until(() => byId('snapshot'))).result.repoRoot, repoRoot);
  const ship = (id, confirmToken) => cdp.call({ id, op: 'ship', navGen: 1, params: {
    repo: repoRoot, mode: 'commit_push', autoBranchFromProtected: false, confirmToken,
  } });
  ship('confirm');
  const firstConfirm = await until(() => byId('confirm'));
  assert.equal(firstConfirm.code, 'CONFIRM_REQUIRED');
  assert.equal(firstConfirm.reason, 'Push targets a protected branch');
  assert.equal(typeof firstConfirm.confirmToken, 'string');
  confirmTime = 60_000;
  ship('expired', firstConfirm.confirmToken);
  const expired = await until(() => byId('expired'));
  assert.equal(expired.code, 'CONFIRM_REQUIRED');
  assert.equal(expired.reason, '确认已过期或内容已变更，请重新确认。 Push targets a protected branch');
  assert.equal(typeof expired.confirmToken, 'string');
  assert.notEqual(expired.confirmToken, firstConfirm.confirmToken);
  assert.equal(shipChanges.mock.callCount(), 0);
  ship('confirmed', expired.confirmToken);
  assert.equal((await until(() => byId('confirmed'))).ok, true);
  assert.equal(shipChanges.mock.callCount(), 1);

  const errors = t.mock.method(console, 'error', () => {});
  cdp.call({ id: 'bridge-error', op: 'diff', navGen: 1, params: { repo: repoRoot, filePath: 'bridge-error.txt' } });
  const failure = await until(() => byId('bridge-error'));
  assert.equal(failure.code, 'ACTION_FAILED');
  assert.equal(failure.operationId, 'operation-id');
  assert.equal(failure.error, 'Git refused https://***@example.com/repo.git {"csrfToken":"***"}');
  assert.deepEqual(errors.mock.calls.map(({ arguments: args }) => args), [
    ['[git-cockpit] native action failed:', 'diff', failure.error],
  ]);
  assert.equal(byId('slow'), undefined);
  await bridge.close();
  await until(() => !cdp.connected);
  assert.equal(cdp.disposed, 1);
  assert.equal(released, 2);
  assert.equal(watcher.listenerCount('change'), 0);
  assert.ok(cdp.calls.some(({ method }) => method === 'Page.removeScriptToEvaluateOnNewDocument'));
  assert.ok(cdp.calls.some(({ method }) => method === 'Runtime.removeBinding'));
  assert.deepEqual(bridge.health(), { running: false, connected: false, targets: 0, boundTargets: 0 });
});

test('a focused snapshot switches watcher pushes to the linked worktree and back', async (t) => {
  const { dir, repoRoot, otherRoot } = await fixture(t);
  seedRepo(repoRoot);
  const worktreeRoot = join(dir, '.worktrees', 'repo', 'topic');
  git(repoRoot, 'worktree', 'add', '-b', 'topic', worktreeRoot);
  const cdp = await mockCdp(t, dir);
  useCdpPort(t, cdp);
  const overlayScriptPath = await writeOverlay(dir, `
    ${NATIVE_BINDING_NAME}(JSON.stringify({ id: 'bind', op: 'bind', navGen: 1 }));
  `);
  const snapshot = (repoRoot) => ({ repoRoot, etag: repoRoot, status: { head: 'topic' } });
  const dispatcher = mockDispatcher(repoRoot, {
    workspaceResolver: async () => ({ kind: 'bound', workspaceUris: [repoRoot, worktreeRoot] }),
    core: {
      discoverRepositories: async () => [repoInfo(repoRoot), repoInfo(worktreeRoot)],
      getRepoSnapshot: async (root) => snapshot(root),
    },
  });
  const watcher = new EventEmitter();
  const subscriptions = new Set();
  watcher.subscribe = async (root) => {
    subscriptions.add(root);
    return { release: () => subscriptions.delete(root) };
  };
  const bridge = createNativeCdpBridge({ overlayScriptPath, dispatcher, watcher });
  t.after(() => bridge.close());
  await bridge.start();
  const byId = (id) => until(() => cdp.messages.find((message) => message.id === id));
  const { result: lease } = await byId('bind');
  assert.equal(lease.activeRepo, repoRoot);
  assert.deepEqual([...subscriptions], [repoRoot]);
  const read = async (id, repo, focus) => {
    cdp.call({ id, op: 'snapshot', navGen: 1, params: { repo, focus } });
    return byId(id);
  };
  assert.equal((await read('unauthorized', otherRoot, true)).code, 'REPO_NOT_ALLOWED');
  assert.equal((await read('background', worktreeRoot, false)).result.repoRoot, worktreeRoot);
  assert.deepEqual([...subscriptions], [repoRoot]);

  const pushes = () => cdp.messages.filter(({ event }) => event === 'pushSummary');
  for (const [id, active, inactive] of [['focus', worktreeRoot, repoRoot], ['return', repoRoot, worktreeRoot]]) {
    assert.equal((await read(id, active, true)).result.repoRoot, active);
    assert.deepEqual([...subscriptions], [active]);
    const count = pushes().length;
    watcher.emit('change', { repoRoot: inactive });
    watcher.emit('change', { repoRoot: active });
    const push = await until(() => pushes()[count]);
    assert.equal(push.data.repoRoot, active);
  }
  await bridge.close();
  assert.equal(subscriptions.size, 0);
});

test('CDP reconnect replaces the live overlay and heartbeat retries an unbound attach', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const { dir, repoRoot } = await fixture(t);
  const cdp = await mockCdp(t, dir);
  useCdpPort(t, cdp);
  const interval = globalThis.setInterval;
  let probe;
  let heartbeat;
  t.mock.method(globalThis, 'setInterval', (callback, ms, ...args) => {
    if (ms === HEARTBEAT_INTERVAL_MS) heartbeat = callback;
    else probe = callback;
    return interval(callback, ms, ...args);
  });
  const overlayScriptPath = await writeOverlay(dir, `
    ${NATIVE_BINDING_NAME}(JSON.stringify({ id: 'bind', op: 'bind', navGen: 1 }));
  `);
  let pauseBind = false;
  let finishBind;
  const workspace = { kind: 'bound', workspaceUris: [repoRoot] };
  const dispatcher = mockDispatcher(repoRoot, {
    workspaceResolver: async () => pauseBind ? new Promise((resolve) => {
      finishBind = () => resolve(workspace);
    }) : workspace,
  });
  const bridge = createNativeCdpBridge({ overlayScriptPath, dispatcher });
  t.after(() => bridge.close());
  const reconnect = async () => {
    cdp.disconnect();
    await until(() => !bridge.health().connected);
    await probe();
  };
  const bindings = () => cdp.messages.filter(({ id, ok }) => id === 'bind' && ok);
  await bridge.start();
  const first = await until(() => bindings()[0]);
  assert.equal(cdp.disposed, 0);

  await reconnect();
  const second = await until(() => bindings()[1]);
  assert.notEqual(first.result.capabilityId, second.result.capabilityId);
  assert.equal(cdp.disposed, 1);
  assert.equal(bridge.health().boundTargets, 1);
  assert.equal(Date.now(), 1000);
  heartbeat();
  await until(() => cdp.messages.some(({ event }) => event === 'heartbeat'));

  cdp.dropBind();
  pauseBind = true;
  await reconnect();
  await until(() => cdp.disposed === 2);
  assert.equal(bridge.health().boundTargets, 0);
  heartbeat();
  heartbeat();
  t.mock.timers.tick(HEARTBEAT_INTERVAL_MS);
  heartbeat();
  heartbeat();
  await until(() => finishBind);
  t.mock.timers.tick(HEARTBEAT_INTERVAL_MS);
  heartbeat();
  finishBind();
  const third = await until(() => bindings()[2]);
  assert.notEqual(second.result.capabilityId, third.result.capabilityId);
  assert.equal(cdp.disposed, 3);
  assert.equal(bridge.health().boundTargets, 1);
});
