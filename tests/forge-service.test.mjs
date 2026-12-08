import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { buildCreatePrUrl, createPullRequest, getForgeOverview, getRepoRemotes, parseRemoteUrl } from '../core/forge-service.mjs';
import { execFileRaw } from '../core/git-runner.mjs';

async function initRepo(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cockpit-forge-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileRaw('git', args, { cwd: dir });
  await git('init', '-q', '-b', 'main');
  return { dir, git };
}

test('parseRemoteUrl parses GitHub SSH, HTTPS, and custom SSH aliases', () => {
  const aliases = new Map([['gh-work', 'github.com']]);
  const r1 = parseRemoteUrl('git@github.com:org/repo.git', { sshAliases: aliases });
  assert.equal(r1.type, 'github');
  assert.equal(r1.fullSlug, 'org/repo');
  assert.equal(r1.webBase, 'https://github.com/org/repo');

  const r2 = parseRemoteUrl('git@gh-work:acme/app.git', { sshAliases: aliases });
  assert.equal(r2.host, 'github.com');
  assert.equal(r2.type, 'github');

  const url = buildCreatePrUrl(r1, { head: 'feat/fast', base: 'main', title: 'Fast PR' });
  assert.match(url, /^https:\/\/github\.com\/org\/repo\/compare\/main\.\.\.feat%2Ffast\?/);
});

test('parseRemoteUrl parses GitLab nested subgroups, Gitee, Bitbucket, Azure DevOps, Gitea, and custom corporate hosts', () => {
  const gl = parseRemoteUrl('https://gitlab.com/team/sub1/sub2/service.git', { sshAliases: new Map() });
  assert.equal(gl.type, 'gitlab');
  assert.equal(gl.owner, 'team/sub1/sub2');
  assert.equal(gl.repo, 'service');
  assert.match(buildCreatePrUrl(gl, { head: 'feat/x', base: 'main' }), /\/-\/merge_requests\/new\?/);

  const gitee = parseRemoteUrl('git@gitee.com:myorg/demo.git', { sshAliases: new Map() });
  assert.equal(gitee.type, 'gitee');
  assert.match(buildCreatePrUrl(gitee, { head: 'feat/x', base: 'master' }), /\/pulls\/new\?/);

  const bb = parseRemoteUrl('https://bitbucket.org/team/proj.git', { sshAliases: new Map() });
  assert.equal(bb.type, 'bitbucket');
  assert.match(buildCreatePrUrl(bb, { head: 'feat/x', base: 'main' }), /\/pull-requests\/new\?/);

  const az = parseRemoteUrl('https://dev.azure.com/myorg/myproj/_git/myrepo', { sshAliases: new Map() });
  assert.equal(az.type, 'azure');
  assert.match(buildCreatePrUrl(az, { head: 'feat/x', base: 'main' }), /\/pullrequestcreate\?/);

  const corp = parseRemoteUrl('ssh://git@git.corp.internal:2222/platform/core.git', {
    sshAliases: new Map(),
    customForges: [{ host: 'git.corp.internal', type: 'gitlab' }],
  });
  assert.equal(corp.type, 'gitlab');
  assert.equal(corp.host, 'git.corp.internal');
  assert.equal(corp.fullSlug, 'platform/core');
  assert.equal(corp.webBase, 'https://git.corp.internal/platform/core');
});

test('HTTP forge URLs preserve the protocol and explicit port', () => {
  const remote = parseRemoteUrl('http://gitea.example.test:3000/team/tools.git', { sshAliases: new Map() });
  assert.equal(remote.protocol, 'http');
  assert.equal(remote.host, 'gitea.example.test');
  assert.equal(remote.webBase, 'http://gitea.example.test:3000/team/tools');
  assert.equal(buildCreatePrUrl(remote, { head: 'topic' }), 'http://gitea.example.test:3000/team/tools/compare/main...topic');
  assert.equal(parseRemoteUrl('https://gitea.example.test:443/team/tools.git').webBase,
    'https://gitea.example.test:443/team/tools');
});

test('remote discovery preserves spaces in both fetch and push paths', async (t) => {
  const { dir, git } = await initRepo(t);
  const fetchUrl = join(dir, 'example repo.git');
  const pushUrl = join(dir, 'push repo.git');
  await git('remote', 'add', 'origin', fetchUrl);
  await git('remote', 'set-url', '--push', 'origin', pushUrl);
  const { remotes, primary } = await getRepoRemotes(dir);
  const expected = { name: 'origin', fetchUrl, pushUrl, parsed: null };
  assert.deepEqual(remotes, [expected]);
  assert.deepEqual(primary, expected);
});

test('GitHub PR creation uses the primary remote base and reuses only open same-repo PRs', { skip: process.platform === 'win32' }, async (t) => {
  const { dir, git } = await initRepo(t);
  await git('remote', 'add', 'upstream', 'https://github.com/example/example.git');
  await git('symbolic-ref', 'refs/remotes/upstream/HEAD', 'refs/remotes/upstream/stable');
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const state = join(dir, 'pr-list.json');
  const creates = join(dir, 'creates');
  const log = join(dir, 'list-args');
  writeFileSync(join(bin, 'gh'), [
    '#!/bin/sh',
    'case "$1:$2" in',
    '  --version:) echo "gh version 2.72.0" ;;',
    '  pr:view) echo \'{"number":1,"title":"Merged","state":"MERGED"}\' ;;',
    '  pr:list) printf "%s\\n" "$@" > "' + log + '"; cat "' + state + '" ;;',
    '  pr:create) echo create >> "' + creates + '"; echo "https://github.com/example/example/pull/42" ;;',
    '  *) exit 2 ;;',
    'esac',
    '',
  ].join('\n'), { mode: 0o700 });
  const originalPath = process.env.PATH;
  process.env.PATH = bin + delimiter + originalPath;
  t.after(() => { process.env.PATH = originalPath; });

  writeFileSync(state, JSON.stringify([
    { number: 1, state: 'MERGED', isCrossRepository: false },
    { number: 2, state: 'CLOSED', isCrossRepository: false },
    { number: 3, state: 'OPEN', isCrossRepository: true },
  ]));
  const options = { head: 'topic', title: 'New PR' };
  const created = await createPullRequest(dir, options);
  assert.equal(created.created, true);
  assert.equal(created.number, 42);
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), [
    'pr', 'list', '--head', 'topic', '--base', 'stable', '--state', 'open',
    '--json', 'number,title,url,state,isCrossRepository',
  ]);
  assert.equal((await getForgeOverview(dir, { force: true })).defaultBranch, 'stable');
  writeFileSync(state, JSON.stringify([{ number: 42, state: 'OPEN', isCrossRepository: false }]));
  const existing = await createPullRequest(dir, options);
  assert.equal(existing.alreadyExists, true);
  assert.equal(existing.number, 42);
  assert.equal(readFileSync(creates, 'utf8'), 'create\n');
});
