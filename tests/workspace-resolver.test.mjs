import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { execFileRaw } from '../core/git-runner.mjs';
import {
  checkCheckoutActivity,
  parseWorkspaceUri,
  queryConversationService,
  readConversationWorkspaceFromDb,
  resolveConversationWorkspace,
} from '../core/workspace-resolver.mjs';

const { DatabaseSync } = await import('node:sqlite').catch(() => ({}));
const sqlite = { skip: !DatabaseSync && 'node:sqlite is unavailable' };

function tempDir(t) {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'git-cockpit-workspace-')));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

async function initRepo(dir) {
  await execFileRaw('git', ['init', '-q', dir]);
  return pathToFileURL(dir).href;
}

function field(number, payload) {
  const bytes = Buffer.from(payload);
  const length = [];
  for (let n = bytes.length; ; n >>>= 7) {
    length.push(n > 127 ? (n & 127) | 128 : n);
    if (n <= 127) break;
  }
  return Buffer.concat([Buffer.from([(number << 3) | 2, ...length]), bytes]);
}

function conversationDb(appDataDir, id, blob) {
  const dir = join(appDataDir, 'conversations');
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, `${id}.db`));
  if (blob !== undefined) {
    db.exec('CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB)');
    const insert = db.prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)');
    insert.run('other', Buffer.from([0xff]));
    insert.run('main', blob);
  }
  return db;
}

test('parses supported local and remote workspace URIs', () => {
  for (const [uri, path, name, isRemote] of [
    ['file:///home/a%20b', '/home/a b', 'a b', false],
    ['file:///C:/repo', 'C:/repo', 'repo', false],
    ['vscode-remote://ssh-remote+host/workspace/repo', '/workspace/repo', 'repo', true],
  ]) {
    assert.deepEqual(parseWorkspaceUri(uri), { path, name, uri, isRemote });
  }
  for (const uri of ['file://other-host/repo', 'file:///a%00b', 'file:///a%2fb', 'file:///a%ZZ', 'https://example.test']) {
    assert.equal(parseWorkspaceUri(uri), null);
  }
});

test('decodes all workspace entries from the main SQLite metadata row, including live WAL writes', sqlite, async (t) => {
  const tmp = tempDir(t);
  const first = join(tmp, 'repo one');
  const second = join(tmp, 'repo two');
  const workspaceUris = [await initRepo(first), await initRepo(second)];
  const db = conversationDb(tmp, 'conversation_1');
  try {
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB)');
    const insert = db.prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)');
    insert.run('other', field(1, field(1, 'file:///other')));
    insert.run('main', Buffer.concat([
      Buffer.from([0x38, 0x96, 0x01]), // unknown varint field
      field(1, field(1, workspaceUris[0])),
      field(1, field(2, workspaceUris[1])),
      field(1, field(1, workspaceUris[0])),
    ]));
    const workspaces = workspaceUris.map(parseWorkspaceUri);
    assert.deepEqual(readConversationWorkspaceFromDb(tmp, 'conversation_1'), {
      workspaceUris, workspaces, source: 'sqlite', isRemote: false,
    });
    const resolved = await resolveConversationWorkspace('conversation_1', { appDataDir: tmp });
    assert.equal(resolved.kind, 'multi-root');
    assert.deepEqual(resolved.allowedRoots, [first, second]);
  } finally {
    db.close();
  }
});

test('fails closed for malformed or oversized metadata, missing SQLite schema, and invalid IDs', sqlite, async (t) => {
  const tmp = tempDir(t);
  const cases = {
    truncated: Buffer.concat([field(1, field(1, 'file:///valid')), Buffer.from([0x0a, 0x05, 0x0a])]),
    overflow: Buffer.from([0x0a, ...Array(9).fill(0xff), 0x02]),
    group: Buffer.from(Array(100).fill(0x0b)),
    invalid_utf8: field(1, field(1, [0xff])),
    oversized: Buffer.alloc(4 * 1024 * 1024 + 1),
    missing_schema: undefined,
  };
  for (const [id, blob] of Object.entries(cases)) {
    conversationDb(tmp, id, blob).close();
    assert.equal(readConversationWorkspaceFromDb(tmp, id), null, id);
  }
  assert.equal(readConversationWorkspaceFromDb(tmp, '../escape'), null);
  const resolved = await resolveConversationWorkspace('truncated', { appDataDir: tmp });
  assert.equal(resolved.kind, 'unknown');
  assert.deepEqual(resolved.allowedRoots, []);
});

test('falls back to SQLite when GetConversation fails and honors explicit empty bindings', sqlite, async (t) => {
  const tmp = tempDir(t);
  const uri = 'vscode-remote://ssh-remote+host/repo';
  conversationDb(tmp, 'session', field(1, field(1, uri))).close();
  conversationDb(tmp, 'empty', Buffer.alloc(0)).close();
  const fetcher = async () => { throw new Error('offline'); };

  assert.deepEqual(readConversationWorkspaceFromDb(tmp, 'session'), {
    workspaceUris: [uri], workspaces: [parseWorkspaceUri(uri)], source: 'sqlite', isRemote: true,
  });
  const remote = await resolveConversationWorkspace('session', { appDataDir: tmp, fetcher });
  assert.equal(remote.kind, 'remote');
  assert.deepEqual(remote.allowedRoots, []);
  for (const [id, workspaceUris] of [['session', []], ['empty', undefined]]) {
    const empty = await resolveConversationWorkspace(id, { appDataDir: tmp, fetcher, workspaceUris });
    assert.equal(empty.kind, 'empty');
    assert.deepEqual(empty.allowedRoots, []);
  }
});

test('keeps empty, outside-of-project, unknown and remote sessions from inheriting checkout permissions', async (t) => {
  const root = join(tempDir(t), 'repo');
  const uri = await initRepo(root);
  const remote = 'vscode-remote://ssh-remote+host/workspace/repo';
  const fetcher = async (method, body) => {
    assert.equal(method, 'GetConversation');
    assert.deepEqual(body, { conversationId: 'session' });
    return { conversation: { id: 'session', projectId: 'project', runState: 'RUN_STATE_RUNNING', workspaceUris: [uri] } };
  };
  assert.deepEqual(await resolveConversationWorkspace('session', { fetcher }), {
    kind: 'bound', conversationId: 'session', projectId: 'project', runState: 'RUN_STATE_RUNNING', title: '',
    workspaces: [parseWorkspaceUri(uri)], allowedRoots: [root],
  });

  for (const [kind, opts] of [
    ['empty', { fetcher, workspaceUris: [] }],
    ['empty', { projectId: 'outside-of-project', workspaceUris: [uri] }],
    ['unknown', {}],
    ['unknown', { workspaceUris: [uri, 'invalid'] }],
    ['remote', { workspaceUris: [uri, remote] }],
  ]) {
    const result = await resolveConversationWorkspace('session', opts);
    assert.equal(result.kind, kind);
    assert.deepEqual(result.allowedRoots, []);
  }
});

test('uses the Connect endpoint and sends credentials only to the configured server', async (t) => {
  const body = { conversationId: 'session' };
  const timeout = t.mock.method(AbortSignal, 'timeout');
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, 'http://127.0.0.1:12345/product.v1.ConversationService/GetConversation');
    assert.equal(init.method, 'POST');
    assert.equal(init.headers['Connect-Protocol-Version'], '1');
    assert.equal(init.headers['x-antigravity-csrf-token'], 'test-token');
    assert.deepEqual(JSON.parse(init.body), body);
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal instanceof AbortSignal);
    return new Response(JSON.stringify({ conversation: body }));
  });
  assert.deepEqual(await queryConversationService('GetConversation', body, {
    lsAddress: '127.0.0.1:12345', csrfToken: 'test-token',
  }), { conversation: body });
  assert.deepEqual(timeout.mock.calls[0].arguments, [6000]);
  await assert.rejects(queryConversationService('GetConversation', body, { lsAddress: 'localhost@other' }));
  assert.equal(fetch.mock.callCount(), 1);
});

test('detects running and cancelling sessions across linked checkouts and list pages', async (t) => {
  const tmp = tempDir(t);
  const repo = join(tmp, 'repo');
  const linked = join(tmp, 'linked');
  const uri = await initRepo(repo);
  const unrelated = await initRepo(join(tmp, 'unrelated'));
  await execFileRaw('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'init', '--allow-empty']);
  await execFileRaw('git', ['-C', repo, 'worktree', 'add', '-qb', 'linked', linked]);
  const running = { id: 'running', title: 'Running', runState: 'RUN_STATE_RUNNING' };
  const cancelling = { id: 'cancel', title: 'Cancelling', runState: 'RUN_STATE_CANCELLING' };
  const activity = await checkCheckoutActivity(linked, {
    fetcher: async (method, body) => {
      assert.equal(method, 'ListConversations');
      if (body.pageToken === 'next') {
        return { conversations: [{ ...cancelling, workspaceUris: [pathToFileURL(linked).href] }] };
      }
      assert.deepEqual(body, {});
      return { nextPageToken: 'next', conversations: [
        { ...running, workspaceUris: [uri] },
        { ...running, id: 'unrelated', workspaceUris: [unrelated] },
        { ...running, id: 'idle', runState: 'RUN_STATE_IDLE', workspaceUris: [uri] },
      ] };
    },
  });
  assert.equal(activity.safe, false);
  assert.equal(activity.indeterminate, false);
  assert.deepEqual(activity.runningConversations, [running, cancelling]);
});

test('reports indeterminate activity when the conversation service fails', async (t) => {
  const repo = tempDir(t);
  await initRepo(repo);
  const activity = await checkCheckoutActivity(repo, { fetcher: async () => { throw new Error('offline'); } });
  assert.equal(activity.safe, false);
  assert.equal(activity.indeterminate, true);
  assert.deepEqual(activity.runningConversations, []);
  assert.match(activity.reason, /unavailable/);
});

function connectConversation(id, projectId, runState, title) {
  return { id, metadata: { projectId }, annotations: { title }, state: { runState, summary: `Summary for ${id}` } };
}

test('GetConversation resolves nested Connect metadata and honors outside-of-project bindings', sqlite, async (t) => {
  const appDataDir = tempDir(t);
  const repo = join(appDataDir, 'repo');
  const uri = await initRepo(repo);
  for (const [id, projectId, runState, kind] of [
    ['idle', 'project', 'RUN_STATE_IDLE', 'bound'],
    ['outside', 'outside-of-project', 'RUN_STATE_RUNNING', 'empty'],
  ]) {
    conversationDb(appDataDir, id, field(1, field(1, uri))).close();
    const conversation = connectConversation(id, projectId, runState, 'Conversation title');
    const fetcher = t.mock.fn(async () => ({ conversation }));
    const resolved = await resolveConversationWorkspace(id, { appDataDir, fetcher });
    assert.equal(fetcher.mock.callCount(), 1);
    assert.deepEqual(fetcher.mock.calls[0].arguments.slice(0, 2), ['GetConversation', { conversationId: id }]);
    assert.equal(resolved.projectId, projectId);
    assert.equal(resolved.runState, runState);
    assert.equal(resolved.title, 'Conversation title');
    assert.equal(resolved.kind, kind);
    assert.deepEqual(resolved.allowedRoots, kind === 'bound' ? [repo] : []);
  }
});

test('ListConversations skips nested idle and outside-of-project entries without workspace metadata', async (t) => {
  const repo = tempDir(t);
  await initRepo(repo);
  const conversations = [
    connectConversation('idle', 'project', 'RUN_STATE_IDLE', 'Idle'),
    connectConversation('outside', 'outside-of-project', 'RUN_STATE_RUNNING', 'Outside'),
  ];
  const fetcher = t.mock.fn(async () => ({ conversations }));
  assert.deepEqual(await checkCheckoutActivity(repo, { fetcher }), {
    safe: true, indeterminate: false, runningConversations: [], reason: null,
  });
  assert.deepEqual(fetcher.mock.calls[0].arguments.slice(0, 2), ['ListConversations', {}]);
});

test('active Connect conversations with missing or non-checkout folders do not block Git writes', sqlite, async (t) => {
  const appDataDir = tempDir(t);
  const repo = join(appDataDir, 'repo');
  const plain = join(appDataDir, 'plain');
  const bare = join(appDataDir, 'bare');
  await initRepo(repo);
  mkdirSync(plain);
  await execFileRaw('git', ['init', '-q', '--bare', bare]);
  const file = join(repo, 'file');
  writeFileSync(file, '');
  const uris = [join(appDataDir, 'missing'), plain, bare, join(file, 'subdir'), file].map((path) => pathToFileURL(path).href);
  if (process.platform !== 'win32') uris.push('file:///C:/repo');

  for (const [index, uri] of uris.entries()) {
    const id = `running_${index}`;
    conversationDb(appDataDir, id, field(1, field(1, uri))).close();
    const conversations = [connectConversation(id, 'project', 'RUN_STATE_RUNNING', 'Running')];
    assert.deepEqual(await checkCheckoutActivity(repo, { appDataDir, fetcher: async () => ({ conversations }) }), {
      safe: true, indeterminate: false, runningConversations: [], reason: null,
    }, uri);
  }
});

test('active Connect conversations are detected with their annotation title or summary', sqlite, async (t) => {
  const appDataDir = tempDir(t);
  const repo = join(appDataDir, 'repo');
  const uri = await initRepo(repo);
  const running = connectConversation('running', 'project', 'RUN_STATE_RUNNING', 'Annotation title');
  const cancelling = connectConversation('cancelling', 'project', 'RUN_STATE_CANCELLING');
  for (const entry of [running, cancelling]) {
    conversationDb(appDataDir, entry.id, field(1, field(1, uri))).close();
  }
  assert.deepEqual(await checkCheckoutActivity(repo, {
    appDataDir, fetcher: async () => ({ conversations: [running, cancelling] }),
  }), {
    safe: false, indeterminate: false, reason: 'An active conversation is using this checkout.',
    runningConversations: [
      { id: 'running', title: 'Annotation title', runState: 'RUN_STATE_RUNNING' },
      { id: 'cancelling', title: 'Summary for cancelling', runState: 'RUN_STATE_CANCELLING' },
    ],
  });
});

test('unclear Connect activity still blocks Git for invalid metadata or unknown state on the target', sqlite, async (t) => {
  const appDataDir = tempDir(t);
  const repo = join(appDataDir, 'repo');
  const uri = await initRepo(repo);
  conversationDb(appDataDir, 'invalid', Buffer.from([0x0a, 0x05, 0x0a])).close();
  conversationDb(appDataDir, 'unknown', field(1, field(1, uri))).close();
  for (const entry of [
    connectConversation('invalid', 'project', 'RUN_STATE_RUNNING', 'Active'),
    connectConversation('unknown', 'project', 'RUN_STATE_NEW', 'Unknown'),
  ]) {
    assert.deepEqual(await checkCheckoutActivity(repo, {
      appDataDir, fetcher: async () => ({ conversations: [entry] }),
    }), {
      safe: false, indeterminate: true, runningConversations: [], reason: 'Unable to verify conversation workspace or run state.',
    });
  }
});

test('ListConversations rejects a 51st page and repeated pagination tokens', async (t) => {
  const repo = tempDir(t);
  await initRepo(repo);
  for (const [lastPage, repeatToken, expectedPages, safe] of [
    [50, false, 50, true], [51, false, 50, false], [51, true, 2, false],
  ]) {
    let pages = 0;
    const activity = await checkCheckoutActivity(repo, {
      fetcher: async () => {
        pages++;
        return { conversations: [], nextPageToken: pages === lastPage ? undefined : String(repeatToken ? 1 : pages) };
      },
    });
    assert.equal(activity.safe, safe);
    assert.equal(activity.indeterminate, !safe);
    assert.equal(pages, expectedPages);
  }
});
