import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { execFileRaw } from '../core/git-runner.mjs';
import { checkSafeForGitMutation, prepareWorktreeLaunch } from '../sidecars/git_cockpit/session-launch.mjs';

async function makeRepo(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'git-cockpit-launch-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repoRoot = join(dir, 'repo');
  await execFileRaw('git', ['init', '-q', repoRoot]);
  await execFileRaw('git', ['-C', repoRoot, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'init', '--allow-empty']);
  return { dir, repoRoot };
}

test('returns a manual launch command for a canonical worktree path', async (t) => {
  const { dir, repoRoot } = await makeRepo(t);
  const worktree = join(dir, "worker's checkout");
  const alias = join(dir, 'alias');
  await execFileRaw('git', ['-C', repoRoot, 'worktree', 'add', '-qb', 'feature', worktree]);
  symlinkSync(worktree, alias, process.platform === 'win32' ? 'junction' : 'dir');

  const result = await prepareWorktreeLaunch({ repoRoot, worktreePath: alias, branch: 'feature' });
  const quotedPath = process.platform === 'win32'
    ? worktree.replace("'", "''")
    : worktree.replace("'", "'\\''");
  assert.deepEqual(result, {
    ok: true,
    mode: 'open_required',
    worktreePath: worktree,
    branch: 'feature',
    repoName: 'repo',
    openCommand: `agy --add-dir '${quotedPath}'`,
    hint: result.hint,
  });
  assert.match(result.hint, /^Open .* in the worktree directory and run the command/);
});

test('requires an existing checkout root of the requested repository', async (t) => {
  const { dir, repoRoot } = await makeRepo(t);
  const plain = join(dir, 'plain');
  const subdir = join(repoRoot, 'subdir');
  const bare = join(dir, 'bare.git');
  const other = join(dir, 'other');
  mkdirSync(plain);
  mkdirSync(subdir);
  await execFileRaw('git', ['init', '-q', '--bare', bare]);
  await execFileRaw('git', ['init', '-q', other]);
  for (const worktreePath of [join(dir, 'missing'), plain, subdir, bare, other, join(repoRoot, '.git')]) {
    await assert.rejects(prepareWorktreeLaunch({ repoRoot, worktreePath, branch: 'feature' }));
  }
});

test('blocks active Git mutations regardless of strict mode and blocks uncertainty by default', async (t) => {
  const { repoRoot } = await makeRepo(t);
  const running = { id: 'active', title: 'Active session', runState: 'RUN_STATE_RUNNING' };
  const active = async () => ({ conversations: [{ ...running, workspaceUris: [pathToFileURL(repoRoot).href] }] });
  const unavailable = async () => { throw new Error('unavailable'); };
  const empty = async () => ({ conversations: [] });

  const activeResult = await checkSafeForGitMutation(repoRoot, { strictActiveGuard: false, fetcher: active });
  assert.equal(activeResult.allowed, false);
  assert.equal(activeResult.code, 'ACTIVE_SESSION_RUNNING');
  assert.deepEqual(activeResult.runningConversations, [running]);

  const unavailableResult = await checkSafeForGitMutation(repoRoot, { fetcher: unavailable });
  assert.equal(unavailableResult.allowed, false);
  assert.equal(unavailableResult.code, 'SESSION_STATE_UNKNOWN');
  assert.deepEqual(unavailableResult.runningConversations, []);
  assert.match(unavailableResult.reason, /unavailable/);

  assert.deepEqual(await checkSafeForGitMutation(repoRoot, { strictActiveGuard: false, fetcher: unavailable }), { allowed: true });
  assert.deepEqual(await checkSafeForGitMutation(repoRoot, { fetcher: empty }), { allowed: true });
});
