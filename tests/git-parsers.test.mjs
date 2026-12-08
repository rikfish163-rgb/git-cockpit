import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FIELD_SEP,
  RECORD_SEP,
  parseCommitGraph,
  parseRefs,
  parseStashes,
  parseStatusV2Z,
  parseWorktrees,
} from '../core/git-parsers.mjs';

test('parseStatusV2Z handles branch info, Unicode paths, dual MM, renames, conflicts, untracked', () => {
  const raw = [
    '# branch.oid 1234567890abcdef1234567890abcdef12345678',
    '# branch.head feat/中文-branch',
    '# branch.upstream origin/feat/中文-branch',
    '# branch.ab +3 -1',
    '1 MM N... 100644 100644 100644 aaa bbb src/app with spaces.ts',
    '2 R. N... 100644 100644 100644 aaa bbb R100 docs/新名称.md',
    'docs/旧名称.md',
    'u UU N... 100644 100644 100644 100644 h1 h2 h3 conflict.ts',
    '? untracked/中文文件.txt',
    '',
  ].join('\0');

  const st = parseStatusV2Z(raw);
  assert.equal(st.head, 'feat/中文-branch');
  assert.equal(st.upstream, 'origin/feat/中文-branch');
  assert.equal(st.ahead, 3);
  assert.equal(st.behind, 1);
  assert.equal(st.detached, false);
  assert.equal(st.unborn, false);
  assert.equal(st.staged.length, 2);
  assert.equal(st.unstaged.length, 1);
  assert.equal(st.conflicted.length, 1);
  assert.equal(st.untracked.length, 1);
  assert.equal(st.staged[1].path, 'docs/新名称.md');
  assert.equal(st.staged[1].origPath, 'docs/旧名称.md');
  assert.equal(st.untracked[0].path, 'untracked/中文文件.txt');
  assert.equal(st.counts.total, 4);
});

test('parseStatusV2Z detects unborn and detached HEAD cleanly', () => {
  const unborn = parseStatusV2Z('# branch.oid (initial)\0# branch.head main\0');
  assert.equal(unborn.unborn, true);
  assert.equal(unborn.head, 'main');

  const detached = parseStatusV2Z('# branch.oid abcdef1234\0# branch.head (detached)\0');
  assert.equal(detached.detached, true);
  assert.equal(detached.head, '');
  assert.equal(detached.oid, 'abcdef1234');
});

test('parseRefs separates local, remote, tags, checkpoints and parses track info', () => {
  const rec = (...f) => f.join(FIELD_SEP) + RECORD_SEP;
  const raw =
    rec('refs/heads/main', 'main', '111aaaa', 'origin/main', '[ahead 2, behind 1]', '*', '1700000000', 'Alice', 'feat: init', '/repo') +
    rec('refs/heads/stale', 'stale', '222bbbb', 'origin/stale', '[gone]', ' ', '1700000000', 'Bob', 'fix: old', '') +
    rec('refs/remotes/origin/HEAD', 'origin/HEAD', '111aaaa', '', '', ' ', '1700000000', 'Alice', 'init', '') +
    rec('refs/remotes/origin/feat/ui', 'origin/feat/ui', '333cccc', '', '', ' ', '1700000010', 'Carol', 'feat: ui', '') +
    rec('refs/tags/v1.0.0', 'v1.0.0', '111aaaa', '', '', ' ', '1700000000', 'Alice', 'release', '') +
    rec('refs/cockpit/checkpoints/1700-wip', 'cockpit/checkpoints/1700-wip', '444dddd', '', '', ' ', '1700000020', 'Alice', 'checkpoint: wip', '');

  const refs = parseRefs(raw);
  assert.equal(refs.local.length, 2);
  assert.equal(refs.local[0].isCurrent, true);
  assert.equal(refs.local[0].ahead, 2);
  assert.equal(refs.local[0].behind, 1);
  assert.equal(refs.local[1].gone, true);
  assert.equal(refs.remote.length, 1);
  assert.equal(refs.remote[0].branch, 'feat/ui');
  assert.equal(refs.tags.length, 1);
  assert.equal(refs.checkpoints.length, 1);
  assert.equal(refs.checkpoints[0].id, '1700-wip');
});

test('parseWorktrees supports both standard porcelain and NUL-delimited modes', () => {
  const std = [
    'worktree /tmp/repo',
    'HEAD 1111111',
    'branch refs/heads/main',
    '',
    'worktree /tmp/.worktrees/repo/feat-a',
    'HEAD 2222222',
    'branch refs/heads/feat/a',
    'locked reason here',
    '',
  ].join('\n');

  const wts = parseWorktrees(std, false);
  assert.equal(wts.length, 2);
  assert.equal(wts[0].isMain, true);
  assert.equal(wts[0].branch, 'main');
  assert.equal(wts[1].isMain, false);
  assert.equal(wts[1].locked, true);
  assert.equal(wts[1].branch, 'feat/a');

  const nul = std.replace(/\n/g, '\0');
  const wtsNul = parseWorktrees(nul, true);
  assert.equal(wtsNul.length, 2);
  assert.equal(wtsNul[1].path, '/tmp/.worktrees/repo/feat-a');
});

test('parseCommitGraph routes merge commit lanes deterministically', () => {
  const rec = (...f) => f.join(FIELD_SEP) + RECORD_SEP;
  const raw =
    rec('c4', 'c4', 'c3 c2', '1700000400', 'A', 'a@x', 'Merge feat', 'HEAD -> main') +
    rec('c3', 'c3', 'c1', '1700000300', 'A', 'a@x', 'Main work', '') +
    rec('c2', 'c2', 'c1', '1700000200', 'B', 'b@x', 'Feat work', 'feat') +
    rec('c1', 'c1', '', '1700000100', 'A', 'a@x', 'Initial', 'tag: v0.1');

  const commits = parseCommitGraph(raw);
  assert.equal(commits.length, 4);
  assert.equal(commits[0].lane, 0);
  assert.equal(commits[0].edges.filter((e) => e.kind === 'out').length, 2);
  assert.equal(commits[2].lane, 1);
  assert.equal(commits[3].refs[0].kind, 'tag');
});

test('parseStashes marks auto-stash entries', () => {
  const raw = ['stash@{0}', 'abc1234', '1700000000', 'On main: git-cockpit:auto:main@10:00:00'].join(FIELD_SEP) + RECORD_SEP;
  const stashes = parseStashes(raw);
  assert.equal(stashes.length, 1);
  assert.equal(stashes[0].isAutoStash, true);
});
