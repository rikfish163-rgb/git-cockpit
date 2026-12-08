import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { copyRegularFileWithinRoot, readBoundedFileWithinRoot } from '../core/fs-safe.mjs';
import { execFileRaw } from '../core/git-runner.mjs';
import { applyHunkAction, getRepoDiff } from '../core/repo-service.mjs';
import {
  DiffLruCache,
  buildHunkPatch,
  buildUntrackedFileDiff,
  isCollapsedByDefault,
  parseUnifiedDiff,
} from '../core/diff-engine.mjs';

const SAMPLE_DIFF = `diff --git a/src/demo.ts b/src/demo.ts
index 1111111..2222222 100644
--- a/src/demo.ts
+++ b/src/demo.ts
@@ -1,4 +1,5 @@
 const a = 1;
-const b = 2;
+const b = 20;
+const c = 30;
 export { a, b };
@@ -10,3 +11,3 @@ function tail() {
-  return false;
+  return true;
 }
`;

test('parseUnifiedDiff parses multiple hunks with accurate line numbers and counts', () => {
  const parsed = parseUnifiedDiff(SAMPLE_DIFF);
  assert.equal(parsed.files.length, 1);
  assert.equal(parsed.totalAdditions, 3);
  assert.equal(parsed.totalDeletions, 2);
  assert.equal(parsed.files[0].hunks.length, 2);
  assert.equal(parsed.files[0].hunks[0].oldStart, 1);
  assert.equal(parsed.files[0].hunks[1].newStart, 11);
});

test('buildHunkPatch isolates a single hunk as valid patch text', () => {
  const parsed = parseUnifiedDiff(SAMPLE_DIFF);
  const patch0 = buildHunkPatch(parsed.files[0], 0);
  const patch1 = buildHunkPatch(parsed.files[0], 1);

  assert.match(patch0, /@@ -1,4 \+1,5 @@/);
  assert.doesNotMatch(patch0, /@@ -10,3 \+11,3 @@/);
  assert.match(patch1, /@@ -10,3 \+11,3 @@/);
  assert.doesNotMatch(patch1, /const b = 20/);
});

test('repo diffs retain patch prefixes and support hunk staging with diff.noprefix enabled', async (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'cockpit-diff-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = async (...args) => (await execFileRaw('git', args, { cwd: repo })).stdout.trim();
  await git('init', '-q', '-b', 'main');
  await git('config', 'user.name', 'Test Bot');
  await git('config', 'user.email', 'bot@example.com');
  await git('config', 'diff.noprefix', 'true');
  writeFileSync(join(repo, 'file.txt'), 'original\n');
  await git('add', 'file.txt');
  await git('commit', '-qm', 'initial');
  const baseRef = await git('rev-parse', 'HEAD');
  writeFileSync(join(repo, 'file.txt'), 'committed\n');
  await git('commit', '-qam', 'edit');
  const commitHash = await git('rev-parse', 'HEAD');
  writeFileSync(join(repo, 'file.txt'), 'working\n');

  const assertPrefixes = async (options) => {
    const { files } = await getRepoDiff(repo, { filePath: 'file.txt', ...options });
    assert.match(buildHunkPatch(files[0], 0), /--- a\/file\.txt\n\+\+\+ b\/file\.txt\n/);
  };
  await assertPrefixes({ mode: 'working' });
  await applyHunkAction(repo, { filePath: 'file.txt', action: 'stage' });
  assert.equal(await git('show', ':file.txt'), 'working');
  await assertPrefixes({ mode: 'staged' });
  await applyHunkAction(repo, { filePath: 'file.txt', mode: 'staged', action: 'unstage' });
  assert.equal(await git('show', ':file.txt'), 'committed');
  await assertPrefixes({ mode: 'branch', baseRef });
  await assertPrefixes({ mode: 'commit', commitHash });
});

test('buildUntrackedFileDiff handles text and binary buffers safely', () => {
  const txt = buildUntrackedFileDiff('new.txt', Buffer.from('line1\nline2\n', 'utf8'));
  assert.equal(txt.files[0].binary, false);
  assert.equal(txt.totalAdditions, 2);

  const bin = buildUntrackedFileDiff('img.bin', Buffer.from([0x89, 0x50, 0x4e, 0x00, 0x01]));
  assert.equal(bin.files[0].binary, true);
  assert.equal(bin.files[0].hunks.length, 0);
});

test('isCollapsedByDefault collapses lockfiles and generated bundles', () => {
  assert.equal(isCollapsedByDefault('pnpm-lock.yaml', 1000), true);
  assert.equal(isCollapsedByDefault('web/dist/app.min.js', 500), true);
  assert.equal(isCollapsedByDefault('src/index.ts', 5000), false);
});

test('DiffLruCache evicts least recently used entries cleanly', () => {
  const cache = new DiffLruCache(2);
  cache.set('a', { v: 1 });
  cache.set('b', { v: 2 });
  assert.deepEqual(cache.get('a'), { v: 1 }); // refresh a
  cache.set('c', { v: 3 }); // evicts b
  assert.equal(cache.get('b'), null);
  assert.deepEqual(cache.get('a'), { v: 1 });
  assert.deepEqual(cache.get('c'), { v: 3 });
});

test('hunk IDs use raw lines and fingerprints change with path or content', () => {
  const first = parseUnifiedDiff(SAMPLE_DIFF);
  const file = first.files[0];
  for (const hunk of file.hunks) {
    const raw = hunk.lines.map((line) => line.raw).join('\n');
    const expected = createHash('sha256').update(`${file.path}\0${hunk.header}\0${raw}`).digest('hex').slice(0, 16);
    assert.equal(hunk.hunkId, expected);
  }
  assert.equal(parseUnifiedDiff(SAMPLE_DIFF, { full: true }).diffFingerprint, first.diffFingerprint);
  assert.notEqual(parseUnifiedDiff(SAMPLE_DIFF.replaceAll('demo.ts', 'other.ts')).diffFingerprint, first.diffFingerprint);
  assert.notEqual(parseUnifiedDiff(SAMPLE_DIFF.replace('b = 20', 'b = 40')).diffFingerprint, first.diffFingerprint);
  const added = buildUntrackedFileDiff('demo.ts', Buffer.from('hello\n'));
  assert.match(added.files[0].hunks[0].hunkId, /^[0-9a-f]{16}$/);
  assert.notEqual(added.diffFingerprint, buildUntrackedFileDiff('demo.ts', Buffer.from('world\n')).diffFingerprint);
});

test('untracked diff rejects symbolic links and bounds sparse files even in full mode', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'cockpit-diff-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, 'repo');
  mkdirSync(repo);
  await execFileRaw('git', ['init', '-q'], { cwd: repo });
  writeFileSync(join(base, 'secret'), 'outside');
  symlinkSync(join(base, 'secret'), join(repo, 'link'));
  symlinkSync(base, join(repo, 'escape'), 'dir');
  await assert.rejects(getRepoDiff(repo, { mode: 'untracked', filePath: 'link' }), /symbolic link/i);
  await assert.rejects(getRepoDiff(repo, { mode: 'untracked', filePath: 'escape/secret' }), /symbolic link/i);
  for (const invalid of ['../secret', join(base, 'secret'), 'nul\0path']) {
    assert.throws(() => readBoundedFileWithinRoot(repo, invalid, 16), /invalid/i);
  }

  const huge = join(repo, 'huge');
  const size = 1024 ** 3;
  writeFileSync(huge, 'hello\n'.repeat(2000));
  truncateSync(huge, size);
  const bounded = readBoundedFileWithinRoot(repo, 'huge', 32);
  assert.equal(bounded.buffer.length, 32);
  assert.equal(bounded.size, size);
  assert.equal(bounded.truncated, true);
  const diff = await getRepoDiff(repo, { mode: 'untracked', filePath: 'huge', full: true });
  assert.equal(diff.truncated, true);
  assert.equal(diff.files[0].rawBytes, size);
  assert.ok(diff.files[0].hunks[0].lines.reduce((bytes, line) => bytes + Buffer.byteLength(line.text), 0) <= 2 * 1024 ** 2);
});

test('Git runner streams to a byte limit and aborts running commands', async () => {
  const output = await execFileRaw(process.execPath, [
    '-e', 'require("node:fs").writeSync(1, "x".repeat(65536)); setInterval(() => {}, 1000)',
  ], { maxStdoutBytes: 64, timeout: 3000 });
  assert.equal(output.truncated, true);
  assert.equal(output.stdout, 'x'.repeat(64));
  const controller = new AbortController();
  const command = execFileRaw(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { signal: controller.signal });
  controller.abort();
  await assert.rejects(command, { name: 'AbortError' });
});

test('regular file copy refuses destination symlinks and existing files', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'cockpit-copy-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const source = join(base, 'source');
  const target = join(base, 'target');
  const outside = join(base, 'outside');
  mkdirSync(join(source, 'config'), { recursive: true });
  mkdirSync(target);
  mkdirSync(outside);
  writeFileSync(join(source, 'config', '.env'), 'NEW=1\n');
  symlinkSync(outside, join(target, 'config'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => copyRegularFileWithinRoot(source, target, 'config/.env'), { code: 'ENOTDIR' });
  assert.throws(() => readFileSync(join(outside, '.env')), { code: 'ENOENT' });
  rmSync(join(target, 'config'));
  mkdirSync(join(target, 'config'));
  writeFileSync(join(target, 'config', '.env'), 'PRESERVED=1\n');
  assert.throws(() => copyRegularFileWithinRoot(source, target, 'config/.env'), { code: 'EEXIST' });
  assert.equal(readFileSync(join(target, 'config', '.env'), 'utf8'), 'PRESERVED=1\n');
  rmSync(join(target, 'config'), { recursive: true });
  copyRegularFileWithinRoot(source, target, 'config/.env');
  assert.equal(readFileSync(join(target, 'config', '.env'), 'utf8'), 'NEW=1\n');
  const { buffer, truncated } = readBoundedFileWithinRoot(target, 'config/.env', 3);
  assert.equal(buffer.toString('utf8'), 'NEW');
  assert.equal(truncated, true);
});
