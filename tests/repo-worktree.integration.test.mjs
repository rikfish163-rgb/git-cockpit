import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  applyHunkAction,
  commitChanges,
  controlGitOperation,
  createBranch,
  createCheckpoint,
  getDraftMessage,
  getRepoDiff,
  getRepoSnapshot,
  getRepoSummary,
  mergeBranch,
  resolveConflictFile,
  restoreCheckpoint,
  shipChanges,
  stageFiles,
  switchBranch,
} from '../core/repo-service.mjs';
import { createWorktree, listWorktrees, removeWorktree } from '../core/worktree-service.mjs';

import { commandBus, execFileRaw } from '../core/git-runner.mjs';
import { RepoWatcherManager } from '../core/watcher.mjs';
import { setTimeout as delay } from 'node:timers/promises';

async function git(cwd, ...args) {
  return (await execFileRaw('git', args, { cwd })).stdout.trim();
}

async function makeTempWorkspace() {
  const base = mkdtempSync(join(tmpdir(), 'git-cockpit-e2e-'));
  const remote = join(base, 'remote.git');
  const repo = join(base, 'repo');
  try {
    await git(base, 'init', '-q', '--bare', remote);
    await git(base, 'init', '-q', '-b', 'main', repo);
    await git(repo, 'config', 'user.name', 'Test Bot');
    await git(repo, 'config', 'user.email', 'bot@example.com');
    await git(repo, 'remote', 'add', 'origin', remote);
  } catch (err) {
    rmSync(base, { recursive: true, force: true });
    throw err;
  }
  return { base, remote, repo };
}

test('full E2E repo lifecycle: unborn -> commit -> hunk stage -> auto-stash switch -> worktree -> checkpoint -> conflict -> ship', async () => {
  const { base, repo } = await makeTempWorkspace();
  try {
    // 1. Unborn repo snapshot works cleanly
    const unbornSnap = await getRepoSnapshot(repo, { force: true });
    assert.equal(unbornSnap.status.unborn, true);
    assert.equal(unbornSnap.status.head, 'main');
    assert.deepEqual(unbornSnap.diffStats, { additions: 0, deletions: 0, compareRef: '' });

    // 2. Initial commit with Unicode file + multi-hunk source file
    const multiLines = Array.from({ length: 24 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
    writeFileSync(join(repo, 'app.js'), multiLines);
    writeFileSync(join(repo, '说明文档.md'), '# 测试\n');
    writeFileSync(join(repo, '.env'), 'SECRET=local-dev\n');
    writeFileSync(join(repo, '.gitignore'), '.env\n');

    await stageFiles(repo, []);
    await commitChanges(repo, {
      message: 'feat: initial commit\n\nCo-Authored-By: Robot <robot@example.com>',
      stripCoAuthor: true,
    });
    const lastMsg = await git(repo, 'log', '-1', '--pretty=%B');
    assert.doesNotMatch(lastMsg, /Co-Authored-By/i);

    // 3. Per-hunk staging (2 hunks in app.js -> stage only hunk 0)
    const edited = multiLines
      .replace('line 2\n', 'line 2 UPDATED\n')
      .replace('line 22\n', 'line 22 UPDATED\n');
    writeFileSync(join(repo, 'app.js'), edited);

    const workingDiff = await getRepoDiff(repo, { mode: 'working', filePath: 'app.js' });
    assert.equal(workingDiff.files[0].hunks.length, 2);

    await applyHunkAction(repo, { filePath: 'app.js', mode: 'working', hunkIndex: 0, action: 'stage' });
    const afterHunkSnap = await getRepoSnapshot(repo, { force: true });
    assert.equal(afterHunkSnap.status.staged.length, 1);
    assert.equal(afterHunkSnap.status.unstaged.length, 1);

    // Unstage hunk 0 back
    await applyHunkAction(repo, { filePath: 'app.js', mode: 'staged', hunkIndex: 0, action: 'unstage' });
    const afterUnstage = await getRepoSnapshot(repo, { force: true });
    assert.equal(afterUnstage.status.staged.length, 0);
    assert.equal(afterUnstage.status.unstaged.length, 1);

    // 4. Heuristic draft generation
    const draft = await getDraftMessage(repo);
    assert.ok(draft.title.length > 0);
    assert.ok(draft.prBody.includes('app.js'));

    // 5. Non-destructive checkpoint create & restore
    const cp = await createCheckpoint(repo, { label: 'before-experiment' });
    assert.ok(cp.id.includes('before-experiment'));
    writeFileSync(join(repo, 'app.js'), multiLines); // revert file manually
    assert.equal(readFileSync(join(repo, 'app.js'), 'utf8'), multiLines);
    await restoreCheckpoint(repo, { id: cp.id });
    assert.match(readFileSync(join(repo, 'app.js'), 'utf8'), /line 2 UPDATED/);

    // 6. Dirty-tree auto-stash branch switch
    await createBranch(repo, { name: 'other', checkout: false });
    const sw = await switchBranch(repo, { branch: 'other', autoStash: true });
    assert.equal(sw.stashed, true);
    const snapOther = await getRepoSnapshot(repo, { force: true });
    assert.equal(snapOther.status.head, 'other');
    assert.equal(snapOther.status.counts.total, 0);
    assert.equal(snapOther.stashes[0].isAutoStash, true);

    // 7. Orca-style Worktree creation with shared .env copying & safe cleanup
    const wtRes = await createWorktree(repo, {
      branch: 'feat/parallel-task',
      baseRef: 'main',
      locationMode: 'sibling',
      sharedAssets: ['.env'],
    });
    assert.equal(existsSync(wtRes.path), true);
    assert.equal(existsSync(join(wtRes.path, '.env')), true);
    assert.equal(wtRes.linkedAssets.length, 1);

    const wts = await listWorktrees(repo);
    assert.equal(wts.length, 2);

    const rmRes = await removeWorktree(repo, { worktreePath: wtRes.path, deleteBranch: true });
    assert.equal(rmRes.branchDeleted, true);
    assert.equal(existsSync(wtRes.path), false);

    // 8. Merge conflict detection + Ours resolution + Continue
    await switchBranch(repo, { branch: 'main' });
    writeFileSync(join(repo, 'conflict.txt'), 'main version\n');
    await stageFiles(repo, ['conflict.txt']);
    await commitChanges(repo, { message: 'chore: main conflict file' });

    await switchBranch(repo, { branch: 'other' });
    writeFileSync(join(repo, 'conflict.txt'), 'other version\n');
    await stageFiles(repo, ['conflict.txt']);
    await commitChanges(repo, { message: 'chore: other conflict file' });

    let mergeFailed = false;
    try {
      await mergeBranch(repo, { branch: 'main' });
    } catch {
      mergeFailed = true;
    }
    assert.equal(mergeFailed, true);

    const conflictSnap = await getRepoSnapshot(repo, { force: true });
    assert.equal(conflictSnap.operation.active, 'merge');
    assert.equal(conflictSnap.status.conflicted.length, 1);
    assert.equal(conflictSnap.status.conflicted[0].markerCount, 1);

    await resolveConflictFile(repo, { filePath: 'conflict.txt', side: 'ours' });
    await controlGitOperation(repo, { action: 'continue' });
    const resolvedSnap = await getRepoSnapshot(repo, { force: true });
    assert.equal(resolvedSnap.operation.active, null);
    assert.equal(resolvedSnap.status.conflicted.length, 0);

    // 9. Ship from protected branch -> auto-branches & pushes to bare remote
    await switchBranch(repo, { branch: 'main' });
    writeFileSync(join(repo, 'shipped.txt'), 'hello ship\n');
    const shipped = await shipChanges(repo, {
      mode: 'commit_push',
      dataDir: base,
      commitTitle: 'feat: ship pipeline test',
      newBranchName: 'feat/ship-test',
      autoStageAll: true,
    });
    assert.equal(shipped.ok, true);
    assert.equal(shipped.branch, 'feat/ship-test');
    assert.equal(shipped.snapshot.status.counts.total, 0);

    // 10. Concurrent write mutex stress test (5 parallel branch creations -> 0 lock races)
    const concurrent = await Promise.all(
      [1, 2, 3, 4, 5].map((n) => createBranch(repo, { name: `concurrent/b-${n}`, checkout: false }))
    );
    assert.equal(concurrent.length, 5);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

async function seedWorkspace(t) {
  const workspace = await makeTempWorkspace();
  t.after(() => rmSync(workspace.base, { recursive: true, force: true }));
  const { repo } = workspace;
  writeFileSync(join(repo, 'file.txt'), 'original\n');
  await git(repo, 'add', '.');
  await git(repo, 'commit', '-qm', 'initial');
  return workspace;
}

test('checkpoint v2 restores untracked files and the exact index without changing HEAD or stashes', async (t) => {
  const { repo } = await seedWorkspace(t);
  writeFileSync(join(repo, '.gitignore'), 'ignored/\n');
  writeFileSync(join(repo, 'deleted.txt'), 'tracked\n');
  await git(repo, 'add', '.');
  await git(repo, 'commit', '-qm', 'track ignore rules and a deletable file');
  const head = await git(repo, 'rev-parse', 'HEAD');
  const stashes = await git(repo, 'stash', 'list');
  writeFileSync(join(repo, 'file.txt'), 'staged\n');
  await git(repo, 'add', 'file.txt');
  writeFileSync(join(repo, 'file.txt'), 'staged\nunstaged\n');
  rmSync(join(repo, 'deleted.txt'));
  mkdirSync(join(repo, 'new'));
  writeFileSync(join(repo, 'new', 'a.txt'), 'untracked\n');
  mkdirSync(join(repo, 'ignored'));
  writeFileSync(join(repo, 'ignored', 'asset'), 'before checkpoint\n');
  const indexPath = join(repo, '.git', 'index');
  const status = await git(repo, 'status', '--porcelain', '-uall');
  const index = readFileSync(indexPath);
  const checkpoint = await createCheckpoint(repo, { label: 'mixed state' });
  assert.deepEqual(readFileSync(indexPath), index);
  assert.equal(await git(repo, 'status', '--porcelain', '-uall'), status);
  assert.equal(await git(repo, 'show', '-s', '--format=%s', checkpoint.fullRef), 'git-cockpit-checkpoint:v2 mixed state');
  assert.equal(await git(repo, 'show', '-s', '--format=%s', checkpoint.fullRef + '^2'), 'git-cockpit-checkpoint-index:v2');
  assert.equal(await git(repo, 'ls-tree', '-r', '--name-only', checkpoint.fullRef, 'ignored'), '');

  await git(repo, 'reset', '--hard', '-q', 'HEAD');
  rmSync(join(repo, 'new'), { recursive: true });
  writeFileSync(join(repo, 'ignored', 'asset'), 'after checkpoint\n');
  await restoreCheckpoint(repo, { id: checkpoint.id });
  assert.equal(readFileSync(join(repo, 'new', 'a.txt'), 'utf8'), 'untracked\n');
  assert.equal(await git(repo, 'show', ':file.txt'), 'staged');
  assert.equal(readFileSync(join(repo, 'file.txt'), 'utf8'), 'staged\nunstaged\n');
  assert.equal(readFileSync(join(repo, 'ignored', 'asset'), 'utf8'), 'after checkpoint\n');
  assert.equal(await git(repo, 'status', '--porcelain', '-uall'), status);
  assert.equal(await git(repo, 'rev-parse', 'HEAD'), head);
  assert.equal(await git(repo, 'stash', 'list'), stashes);
});

test('a plain merge commit checkpoint restores files using checkout', async (t) => {
  const { repo } = await seedWorkspace(t);
  await git(repo, 'checkout', '-qb', 'topic');
  writeFileSync(join(repo, 'file.txt'), 'merged\n');
  await git(repo, 'commit', '-qam', 'topic edit');
  await git(repo, 'checkout', '-q', 'main');
  await git(repo, 'merge', '--no-ff', '-qm', 'Merge topic', 'topic');
  await git(repo, 'update-ref', 'refs/cockpit/checkpoints/merge', 'HEAD');
  writeFileSync(join(repo, 'file.txt'), 'later edit\n');
  await restoreCheckpoint(repo, { id: 'merge' });
  assert.equal(readFileSync(join(repo, 'file.txt'), 'utf8'), 'merged\n');
  assert.equal(await git(repo, 'status', '--porcelain'), '');
});

test('a legacy stash checkpoint restores the staged and unstaged changes', async (t) => {
  const { repo } = await seedWorkspace(t);
  writeFileSync(join(repo, 'file.txt'), 'staged\n');
  await git(repo, 'add', 'file.txt');
  writeFileSync(join(repo, 'file.txt'), 'staged\nunstaged\n');
  const legacy = await git(repo, 'stash', 'create', 'checkpoint: legacy');
  await git(repo, 'update-ref', 'refs/cockpit/checkpoints/legacy', legacy);
  await git(repo, 'reset', '--hard', '-q', 'HEAD');
  await restoreCheckpoint(repo, { id: 'legacy' });
  assert.equal(await git(repo, 'show', ':file.txt'), 'staged');
  assert.equal(readFileSync(join(repo, 'file.txt'), 'utf8'), 'staged\nunstaged\n');
  assert.equal(await git(repo, 'stash', 'list'), '');
});

test('a checkpoint with all tracked files deleted restores to an already empty worktree', async (t) => {
  const { repo } = await seedWorkspace(t);
  await git(repo, 'rm', 'file.txt');
  const checkpoint = await createCheckpoint(repo);
  await restoreCheckpoint(repo, checkpoint);
  assert.equal(await git(repo, 'status', '--porcelain'), 'D  file.txt');
  assert.equal(existsSync(join(repo, 'file.txt')), false);
});

test('untracked files in a new directory appear individually in summary, snapshot and draft', async (t) => {
  const { repo } = await seedWorkspace(t);
  writeFileSync(join(repo, '.gitignore'), 'node_modules/\n');
  await git(repo, 'add', '.gitignore');
  await git(repo, 'commit', '-qm', 'ignore dependencies');
  mkdirSync(join(repo, 'new'));
  mkdirSync(join(repo, 'node_modules'));
  for (const path of ['new/a.txt', 'new/b.txt', 'node_modules/ignored.txt']) {
    writeFileSync(join(repo, path), 'one line\n');
  }
  for (const read of [getRepoSummary, getRepoSnapshot]) {
    const result = await read(repo, { force: true });
    assert.deepEqual(result.status.untracked.map(({ path }) => path), ['new/a.txt', 'new/b.txt']);
    assert.equal(result.status.counts.untracked, 2);
    assert.equal(result.diffStats.additions, 2);
  }
  const draft = await getDraftMessage(repo);
  assert.match(draft.prBody, /new\/a\.txt.*new\/b\.txt/);
  assert.doesNotMatch(draft.prBody, /node_modules/);
});

test('summary and snapshot prefer the primary remote HEAD over local main', async (t) => {
  const { repo } = await seedWorkspace(t);
  await git(repo, 'update-ref', 'refs/remotes/origin/stable', 'HEAD');
  await git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/stable');
  writeFileSync(join(repo, 'file.txt'), 'different from stable\n');
  for (const remote of ['origin', 'upstream']) {
    if (remote !== 'origin') {
      await git(repo, 'remote', 'rename', 'origin', remote);
      await git(repo, 'symbolic-ref', 'refs/remotes/upstream/HEAD', 'refs/remotes/upstream/stable');
    }
    for (const read of [getRepoSummary, getRepoSnapshot]) {
      const result = await read(repo, { force: true });
      assert.equal(result.defaultBranch, 'stable');
      assert.equal(result.diffStats.compareRef, remote + '/stable');
    }
    assert.equal((await getRepoDiff(repo, { mode: 'branch', baseRef: 'stable' })).totalAdditions, 1);
    assert.equal((await getRepoDiff(repo, { mode: 'branch' })).totalAdditions, 0);
  }
});

test('remote switching rejects a local branch tracking a different remote', async (t) => {
  const { repo, remote } = await seedWorkspace(t);
  await git(repo, 'remote', 'add', 'upstream', remote);
  for (const name of ['origin', 'upstream']) {
    await git(repo, 'update-ref', 'refs/remotes/' + name + '/topic', 'HEAD');
  }
  await git(repo, 'branch', '--track', 'topic', 'origin/topic');
  writeFileSync(join(repo, 'file.txt'), 'local edit\n');
  await assert.rejects(switchBranch(repo, { branch: 'upstream/topic', isRemote: true, autoStash: true }), {
    message: 'Local branch "topic" already exists and tracks "origin/topic" instead of "upstream/topic". Create a separate branch or worktree instead.',
  });
  assert.equal(await git(repo, 'branch', '--show-current'), 'main');
  assert.equal(readFileSync(join(repo, 'file.txt'), 'utf8'), 'local edit\n');
  assert.equal(await git(repo, 'stash', 'list'), '');
  await switchBranch(repo, { branch: 'origin/topic', isRemote: true });
  assert.equal(await git(repo, 'branch', '--show-current'), 'topic');
});

test('a worktree for a non-origin remote branch checks out the short local branch', async (t) => {
  const { repo, remote } = await seedWorkspace(t);
  await git(repo, 'remote', 'add', 'team/upstream', remote);
  await git(repo, 'update-ref', 'refs/remotes/team/upstream/feature/topic', 'HEAD');
  const result = await createWorktree(repo, { branch: 'team/upstream/feature/topic', existingBranch: true });
  assert.equal(result.branch, 'feature/topic');
  assert.equal(await git(result.path, 'branch', '--show-current'), 'feature/topic');
  assert.equal(await git(result.path, 'rev-parse', '--abbrev-ref', '@{upstream}'), 'team/upstream/feature/topic');
});

test('summary preserves counts and ETag within the byte budget on a large dirty tree', async (t) => {
  const { repo } = await seedWorkspace(t);
  for (let i = 0; i < 600; i++) {
    writeFileSync(join(repo, `untracked-${i}-${'文件'.repeat(20)}`), '\n');
  }
  const summary = await getRepoSummary(repo);
  assert.equal(summary.defaultBranch, 'main');
  assert.equal(summary.status.counts.untracked, 600);
  assert.deepEqual(summary.diffStats, { additions: 50, deletions: 0, compareRef: 'HEAD' });
  assert.equal(summary.status.truncated, true);
  assert.equal(summary.worktrees.length, 1);
  assert.ok(Buffer.byteLength(JSON.stringify(summary)) < 32 * 1024);
  assert.equal((await getRepoSummary(repo, { force: true })).etag, summary.etag);
  writeFileSync(join(repo, 'one-more'), '');
  assert.notEqual((await getRepoSummary(repo, { force: true })).etag, summary.etag);
});

test('summary and snapshot count tracked and small untracked changes against the preferred ref', async (t) => {
  const { repo } = await seedWorkspace(t);
  const capture = () => Promise.all([
    getRepoSummary(repo, { force: true }),
    getRepoSnapshot(repo, { force: true }),
  ]);
  const expectStats = async (compareRef, additions, deletions) => {
    const results = await capture();
    for (const result of results) {
      assert.deepEqual(result.diffStats, { additions, deletions, compareRef });
    }
    return results;
  };

  await git(repo, 'push', '-q', 'origin', 'main');
  await git(repo, 'push', '-q', 'origin', 'main:refs/heads/topic');
  writeFileSync(join(repo, 'committed.txt'), 'already committed\n');
  await git(repo, 'add', 'committed.txt');
  await git(repo, 'commit', '-qm', 'ahead of upstream');
  await git(repo, 'push', '-q', 'origin', 'main');
  await git(repo, 'pack-refs', '--all');
  writeFileSync(join(repo, 'file.txt'), 'staged\n');
  await git(repo, 'add', 'file.txt');
  writeFileSync(join(repo, 'file.txt'), 'staged\nunstaged\n');
  writeFileSync(join(repo, 'new.txt'), 'first\nsecond');
  writeFileSync(join(repo, 'binary'), Buffer.from([0, 10]));
  writeFileSync(join(repo, 'staged-binary'), Buffer.from([0, 10]));
  await git(repo, 'add', 'staged-binary');
  writeFileSync(join(repo, 'oversized'), '\n'.repeat(64 * 1024 + 1));

  await expectStats('origin/main', 4, 1);
  await git(repo, 'branch', '--set-upstream-to=origin/topic');
  const before = await expectStats('origin/topic', 5, 1);
  const branchDiff = await getRepoDiff(repo, { mode: 'branch', baseRef: 'origin/topic' });
  assert.equal(branchDiff.totalAdditions, 3);
  assert.equal(branchDiff.totalDeletions, 1);
  assert.equal((await getRepoDiff(repo, { mode: 'branch' })).totalAdditions, 0);
  writeFileSync(join(repo, 'new.txt'), 'first\nsecond\nthird\n');
  const after = await expectStats('origin/topic', 6, 1);
  for (const [index, result] of after.entries()) {
    assert.deepEqual(result.status, before[index].status);
    assert.notEqual(result.etag, before[index].etag);
  }
});

test('hunk actions reject stale or missing IDs and select a valid ID independently of its index', async (t) => {
  const { repo } = await seedWorkspace(t);
  writeFileSync(join(repo, 'file.txt'), 'edited-a\n');
  const before = await getRepoDiff(repo, { filePath: 'file.txt' });
  writeFileSync(join(repo, 'file.txt'), 'edited-b\n');
  const action = { filePath: 'file.txt', requireHunkId: true };
  await assert.rejects(applyHunkAction(repo, { ...action, expectedHunkId: before.files[0].hunks[0].hunkId }), { code: 'STALE_DIFF' });
  await assert.rejects(applyHunkAction(repo, action), { code: 'STALE_DIFF' });
  assert.equal(await git(repo, 'diff', '--cached', '--name-only'), '');
  const latest = await getRepoDiff(repo, { filePath: 'file.txt' });
  await applyHunkAction(repo, { ...action, hunkIndex: 99, expectedHunkId: latest.files[0].hunks[0].hunkId });
  assert.equal(await git(repo, 'show', ':file.txt'), 'edited-b');
});

test('failed auto-stash switch restores only its nonce-matched stash with a newer entry above it', async (t) => {
  const { repo } = await seedWorkspace(t);
  writeFileSync(join(repo, 'file.txt'), 'unrelated\n');
  await git(repo, 'stash', 'push', '-m', 'unrelated original');
  const unrelatedOid = await git(repo, 'rev-parse', 'stash@{0}');
  writeFileSync(join(repo, 'file.txt'), 'keep staged\n');
  await git(repo, 'add', 'file.txt');
  writeFileSync(join(repo, 'untracked'), 'keep untracked\n');
  let injected = false;
  const injectNewerStash = (entry) => {
    if (entry.repoRoot !== repo || !entry.cmd.startsWith('git stash push')) return;
    const result = spawnSync('git', ['stash', 'store', '-m', 'newer unrelated entry', unrelatedOid], {
      cwd: repo, stdio: 'inherit',
    });
    injected = result.status === 0;
  };
  commandBus.on('log', injectNewerStash);
  try {
    await assert.rejects(switchBranch(repo, { branch: 'does-not-exist', autoStash: true }), (err) => {
      assert.match(err.stashLabel, /^git-cockpit:auto:main:[0-9a-f-]{36}$/);
      assert.match(err.stashOid, /^[0-9a-f]{40}$/);
      assert.equal(err.stashRestoreError, undefined);
      return true;
    });
    assert.ok(injected);
  } finally {
    commandBus.off('log', injectNewerStash);
  }
  const remaining = await git(repo, 'stash', 'list', '--format=%H %gs');
  assert.match(remaining, /^.*newer unrelated entry\n.*unrelated original$/);
  assert.doesNotMatch(remaining, /git-cockpit:auto/);
  assert.equal(await git(repo, 'show', ':file.txt'), 'keep staged');
  assert.equal(readFileSync(join(repo, 'untracked'), 'utf8'), 'keep untracked\n');
});

test('commit_push protects main before committing or pushing', async (t) => {
  const { repo, remote, base } = await seedWorkspace(t);
  const before = await git(repo, 'rev-parse', 'HEAD');
  writeFileSync(join(repo, 'file.txt'), 'dirty\n');
  await assert.rejects(shipChanges(repo, { mode: 'commit_push', autoBranchFromProtected: false, dataDir: base }), /protected branch "main"/);
  assert.equal(await git(repo, 'rev-parse', 'HEAD'), before);
  assert.equal(await git(remote, 'for-each-ref', '--format=%(refname)'), '');
  assert.equal(existsSync(join(base, 'ship-ops.json')), false);
  const result = await shipChanges(repo, { mode: 'commit_push', autoBranchFromProtected: false, allowProtectedPush: true, dataDir: base });
  assert.equal(result.branch, 'main');
  assert.equal(await git(remote, 'rev-parse', 'refs/heads/main'), await git(repo, 'rev-parse', 'HEAD'));
});

test('ship resumes after commit and failed push, and verifies a completed remote ref', async (t) => {
  const { repo, remote, base } = await seedWorkspace(t);
  const hook = join(remote, 'hooks', 'pre-receive');
  writeFileSync(hook, '#!/bin/sh\nexit 1\n');
  chmodSync(hook, 0o700);
  writeFileSync(join(repo, 'file.txt'), 'ship this\n');
  let operationId;
  await assert.rejects(shipChanges(repo, {
    mode: 'commit_push', newBranchName: 'feat/resume', commitTitle: 'feat: resume', dataDir: base,
  }), (err) => {
    operationId = err.operationId;
    return Boolean(operationId);
  });

  const journalPath = join(base, 'ship-ops.json');
  const operations = JSON.parse(readFileSync(journalPath, 'utf8'));
  const record = operations[operationId];
  const committed = await git(repo, 'rev-parse', 'HEAD');
  assert.equal(record.commitOid, committed);
  assert.equal(record.pushed, false);
  assert.equal(record.stage, 'pushing');

  // Reproduce a process stop after Git committed and before the next journal write.
  Object.assign(record, { stage: 'committing', commitOid: '' });
  writeFileSync(journalPath, JSON.stringify(operations));
  rmSync(hook);
  writeFileSync(join(repo, 'file.txt'), 'later edit\n');
  await git(repo, 'add', 'file.txt');
  const resumed = await shipChanges(repo, { resumeOperationId: operationId, dataDir: base });
  assert.equal(resumed.operationId, operationId);
  assert.deepEqual(resumed.steps.map((step) => step.step), ['push']);
  assert.equal(await git(repo, 'rev-parse', 'HEAD'), committed);
  assert.equal(await git(remote, 'rev-parse', 'refs/heads/feat/resume'), committed);
  assert.equal(await git(repo, 'show', ':file.txt'), 'later edit');
  assert.equal(JSON.parse(readFileSync(journalPath, 'utf8'))[operationId].stage, 'complete');
  const repeated = await shipChanges(repo, { resumeOperationId: operationId, dataDir: base });
  assert.deepEqual(repeated.steps, []);
});

test('shared worktree assets must be ignored regular files', async (t) => {
  const { repo, base } = await seedWorkspace(t);
  writeFileSync(join(repo, '.gitignore'), '.env\nsecret-link\nlinked-dir/\nfile.txt\nconfig/*.env\n');
  writeFileSync(join(repo, '.env'), 'SAFE=1\n');
  writeFileSync(join(repo, 'unignored.txt'), 'must not copy\n');
  writeFileSync(join(base, 'secret'), 'outside the worktree\n');
  symlinkSync(join(base, 'secret'), join(repo, 'secret-link'));
  symlinkSync(base, join(repo, 'linked-dir'), 'dir');
  mkdirSync(join(repo, 'config'));
  writeFileSync(join(repo, 'config', 'nested.env'), 'NESTED=1\n');
  const result = await createWorktree(repo, {
    branch: 'feat/assets',
    sharedAssets: ['.env', 'config/nested.env', 'unignored.txt', 'file.txt', 'secret-link', 'linked-dir/secret'],
  });
  assert.deepEqual(result.linkedAssets, [{ path: '.env', mode: 'copy' }, { path: 'config/nested.env', mode: 'copy' }]);
  assert.equal(readFileSync(join(result.path, '.env'), 'utf8'), 'SAFE=1\n');
  assert.equal(readFileSync(join(result.path, 'config', 'nested.env'), 'utf8'), 'NESTED=1\n');
  assert.equal(existsSync(join(result.path, 'unignored.txt')), false);
  assert.equal(existsSync(join(result.path, 'secret-link')), false);
});

test('a worktree remains usable when copying an optional asset encounters an I/O error', async (t) => {
  const { repo } = await seedWorkspace(t);
  writeFileSync(join(repo, '.gitignore'), '*.env\n');
  const longAsset = 'a'.repeat(256) + '.env';
  const result = await createWorktree(repo, { branch: 'feat/asset-warning', sharedAssets: [longAsset] });
  assert.equal(result.ok, true);
  assert.equal(await git(result.path, 'branch', '--show-current'), 'feat/asset-warning');
  assert.deepEqual(result.linkedAssets, []);
  assert.equal(result.assetWarnings.length, 1);
  assert.equal(result.assetWarnings[0].path, longAsset);
});

test('watcher coordinates canonical worktrees, deep changes and shared recursive refs', async (t) => {
  const { repo, base } = await seedWorkspace(t);
  const deep = join(repo, 'src', 'nested', 'deep');
  mkdirSync(deep, { recursive: true });
  const linked = await createWorktree(repo, { branch: 'feat/watch' });
  const alias = join(base, 'alias');
  symlinkSync(repo, alias, 'dir');
  const watcher = new RepoWatcherManager();
  t.after(() => watcher.closeAll());
  await watcher.subscribe(repo);
  assert.equal((await watcher.subscribe(alias)).repoRoot, repo);
  await watcher.subscribe(linked.path);
  assert.equal(watcher.entries.size, 2);
  assert.equal(watcher.commonEntries.size, 1);

  const changes = [];
  let active = 0;
  let maximum = 0;
  watcher.on('change', async (change) => {
    if (change.repoRoot !== repo) return;
    changes.push(change);
    maximum = Math.max(maximum, ++active);
    await delay(170);
    active--;
  });
  const waitFor = async (predicate) => {
    for (let i = 0; i < 100; i++) {
      if (predicate()) return;
      await delay(15);
    }
    assert.ok(predicate(), JSON.stringify(changes));
  };
  writeFileSync(join(deep, 'first.txt'), 'deep edit');
  await waitFor(() => changes.some((change) => change.reason.endsWith('src/nested/deep/first.txt')));

  const writer = setInterval(() => writeFileSync(join(deep, 'first.txt'), String(Date.now())), 40);
  try {
    await waitFor(() => changes.filter((change) => change.reason.startsWith('worktree:')).length >= 2);
  } finally {
    clearInterval(writer);
  }
  assert.equal(maximum, 1);
  let linkedRef = false;
  watcher.on('change', ({ repoRoot, reason }) => {
    if (repoRoot === linked.path && reason.includes('refs/heads/feat')) linkedRef = true;
  });
  await git(repo, 'branch', 'feat/nested/ref');
  await waitFor(() => linkedRef);
});

test('watcher reports Cargo.lock edits and ignores Git metadata lock files', async (t) => {
  const { repo } = await seedWorkspace(t);
  const lock = join(repo, 'Cargo.lock');
  writeFileSync(lock, 'original\n');
  const watcher = new RepoWatcherManager();
  t.after(() => watcher.closeAll());
  await watcher.subscribe(repo);
  const reasons = [];
  watcher.on('change', ({ reason }) => reasons.push(reason));
  writeFileSync(join(repo, '.git', 'index.lock'), 'transient\n');
  await delay(200);
  assert.deepEqual(reasons, []);
  writeFileSync(lock, 'updated\n');
  for (let i = 0; i < 50 && !reasons.length; i++) await delay(20);
  assert.ok(reasons.includes('worktree:Cargo.lock'));
  assert.ok(reasons.every((reason) => reason === 'worktree:Cargo.lock'));
});

test('ship uses the remote HEAD as the PR base and ignores closed and merged requests', { skip: process.platform === 'win32' }, async (t) => {
  const mockDir = mkdtempSync(join(tmpdir(), 'cockpit-ship-forge-'));
  t.after(() => rmSync(mockDir, { recursive: true, force: true }));
  const creates = join(mockDir, 'creates');
  const cases = [
    {
      bin: 'gh', command: 'pr', host: 'github.com', newPath: 'pull/42',
      old: [{ state: 'CLOSED', number: 1 }, { state: 'MERGED', number: 2 }],
    },
    {
      bin: 'glab', command: 'mr', host: 'gitlab.com', newPath: '-/merge_requests/42',
      old: ['closed', 'merged'].map((state) => ({ state, iid: 1, source_project_id: 1, target_project_id: 1 })),
    },
  ];
  for (const { bin, command, host, newPath, old } of cases) {
    writeFileSync(join(mockDir, bin), [
      '#!/bin/sh',
      'case "$1:$2" in',
      '  --version:) echo mock ;;',
      '  ' + command + ':list) echo \'' + JSON.stringify(old) + '\' ;;',
      '  ' + command + ':create) printf "%s\\n" "$@" > "' + creates + '"; echo "https://' + host + '/example/example/' + newPath + '" ;;',
      '  pr:view) exit 1 ;;',
      '  *) exit 2 ;;',
      'esac',
      '',
    ].join('\n'), { mode: 0o700 });
  }
  const originalPath = process.env.PATH;
  process.env.PATH = mockDir + delimiter + originalPath;
  t.after(() => { process.env.PATH = originalPath; });

  for (const { bin, host, newPath } of cases) {
    await t.test(bin, async (subtest) => {
      const { repo, remote, base } = await seedWorkspace(subtest);
      await git(remote, 'config', 'receive.advertisePushOptions', 'true');
      await git(repo, 'update-ref', 'refs/remotes/origin/stable', 'HEAD');
      await git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/stable');
      await git(repo, 'remote', 'set-url', 'origin', 'https://' + host + '/example/example.git');
      await git(repo, 'remote', 'set-url', '--push', 'origin', remote);
      writeFileSync(join(repo, 'file.txt'), 'publish\n');
      const result = await shipChanges(repo, { newBranchName: 'feat/publish', commitTitle: 'ship', dataDir: base });
      assert.equal(result.pr.created, true);
      assert.equal(result.pr.url, 'https://' + host + '/example/example/' + newPath);
      const args = readFileSync(creates, 'utf8').trim().split('\n');
      const baseFlag = bin === 'gh' ? '--base' : '--target-branch';
      assert.ok(args.includes(baseFlag));
      assert.equal(args[args.indexOf(baseFlag) + 1], 'stable');
    });
  }
});

test('ship resumes an interrupted PR creation by verifying the existing PR', async (t) => {
  const { repo, remote, base } = await seedWorkspace(t);
  await git(repo, 'remote', 'set-url', 'origin', 'https://github.com/example/example.git');
  await git(repo, 'remote', 'set-url', '--push', 'origin', remote);
  const bin = join(base, 'bin');
  mkdirSync(bin);
  const gh = join(bin, 'gh');
  const prState = join(base, 'pr.json');
  const creates = join(base, 'pr-creates');
  writeFileSync(gh, `#!/bin/sh
case "$1:$2" in
  --version:) echo "gh version 2.72.0" ;;
  pr:list) if [ -f "${prState}" ]; then cat "${prState}"; else echo '[]'; fi ;;
  pr:view) exit 1 ;;
  pr:create)
    echo create >> "${creates}"
    echo '[{"url":"https://github.com/example/example/pull/42","number":42,"title":"ship","state":"OPEN"}]' > "${prState}"
    exit 1 ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 });
  const originalPath = process.env.PATH;
  process.env.PATH = `${bin}:${originalPath}`;
  try {
    writeFileSync(join(repo, 'file.txt'), 'publish\n');
    let operationId;
    await assert.rejects(shipChanges(repo, {
      mode: 'commit_push_pr', newBranchName: 'feat/resume-pr', commitTitle: 'ship', dataDir: base,
    }), (err) => {
      operationId = err.operationId;
      return Boolean(operationId);
    });
    const journal = JSON.parse(readFileSync(join(base, 'ship-ops.json'), 'utf8'));
    assert.equal(journal[operationId].stage, 'creating_pr');
    const result = await shipChanges(repo, { resumeOperationId: operationId, dataDir: base });
    assert.equal(result.pr.alreadyExists, true);
    assert.equal(result.pr.number, 42);
    assert.equal(readFileSync(creates, 'utf8'), 'create\n');
    assert.deepEqual(result.steps, []);
  } finally {
    process.env.PATH = originalPath;
  }
});
