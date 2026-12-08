import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { stripTypeScriptTypes } from 'node:module';

async function loadTypeScript(name) {
  const url = new URL(`../ui/src/native/${name}.ts`, import.meta.url);
  const source = await readFile(url, 'utf8');
  return import('data:text/javascript;base64,' +
    Buffer.from(stripTypeScriptTypes(source, { mode: 'transform' })).toString('base64'));
}

const { findOverviewAnchor, findMainComposerAnchor, conversationFromPath, hasVisibleNativeMenu } = await loadTypeScript('anchors');
const { createProtocol, CHUNK_TIMEOUT_MS, LEASE_MS, MAX_CHUNK_BYTES } = await loadTypeScript('protocol-client');
const { resolveDefaultDiffMode } = await loadTypeScript('diff-mode');

const diffModeCases = [
  ['honors an explicit scope', { explicitMode: 'branch', workingCount: 1, stagedCount: 41, hasBranchDiff: true }, 'branch'],
  ['prefers working changes', { workingCount: 1, stagedCount: 41, hasBranchDiff: true }, 'working'],
  ['shows 41 staged files after the working tree empties', { workingCount: 0, stagedCount: 41, hasBranchDiff: true }, 'staged'],
  ['falls back to the branch diff when both file lists are empty', { workingCount: 0, stagedCount: 0, hasBranchDiff: true }, 'branch'],
  ['falls back to the working tree when clean', { workingCount: 0, stagedCount: 0, hasBranchDiff: false }, 'working'],
];

for (const [description, input, expected] of diffModeCases) {
  test(`default diff mode ${description}`, () => {
    assert.equal(resolveDefaultDiffMode(input), expected);
  });
}

class MockNode {
  constructor(doc, attrs = {}, css = {}, tag = 'div') {
    this.ownerDocument = doc;
    this.attrs = attrs;
    this.css = { display: 'block', ...css };
    this.tag = tag;
    this.children = [];
    this.parentElement = null;
  }

  add(attrs, css, tag) {
    const child = new MockNode(this.ownerDocument, attrs, css, tag);
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  get firstElementChild() { return this.children[0] ?? null; }
  get nextElementSibling() {
    const siblings = this.parentElement?.children ?? [];
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }

  getAttribute(name) { return this.attrs[name] ?? null; }
  hasAttribute(name) { return Object.hasOwn(this.attrs, name); }
  getBoundingClientRect() {
    const { width, height } = this.size ?? { width: 100, height: 20 };
    return { top: 1, left: 1, width, height, right: 1 + width, bottom: 1 + height };
  }

  matches(selector) {
    return selector.split(',').some(part => {
      const rule = part.trim();
      if (rule.startsWith('.')) return (this.attrs.class ?? '').split(' ').includes(rule.slice(1));
      const match = /^\[([\w-]+)(?:([*^]?=)"([^"]*)")?\]$/.exec(rule);
      if (!match) return rule === this.tag;
      const [, key, op, value] = match;
      const actual = this.getAttribute(key);
      if (op === '=') return value === actual;
      if (op === '^=') return actual?.startsWith(value);
      if (op === '*=') return actual?.includes(value);
      return this.hasAttribute(key);
    });
  }

  contains(node) { return this === node || this.children.some(child => child.contains(node)); }
  closest(selector) {
    if (this.matches(selector)) return this;
    return this.parentElement?.closest(selector) ?? null;
  }
  querySelectorAll(selector) {
    return this.children.flatMap(child =>
      [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
}

function mockDocument() {
  const doc = {
    defaultView: { getComputedStyle: node => node.css, innerWidth: 800, innerHeight: 600 },
    querySelectorAll: selector => root.querySelectorAll(selector),
  };
  const root = new MockNode(doc);
  return { doc, root };
}

function overview(root, variant, attrs = {}) {
  const host = root.add({ 'data-testid': `overview-panel-host${variant}`, ...attrs });
  const panel = host.add({ 'data-testid': 'overview-panel' });
  panel.size = { width: 160, height: 80 };
  const scroll = panel.add({}, { overflowY: 'auto' });
  scroll.add({ 'data-testid': 'overview-panel-row-first' });
  scroll.add({ 'data-testid': 'overview-panel-row-last' });
  const footer = scroll.add({ 'data-testid': 'overview-panel-customize-trigger' }, {}, 'button');
  return { host, panel, scroll, footer };
}

test('drawer reserves top clearance for the native window controls', async () => {
  const css = await readFile(new URL('../ui/src/native/native.css', import.meta.url), 'utf8');
  const drawer = /^\.drawer\s*\{([^}]+)\}/m.exec(css)?.[1];
  assert.ok(drawer, 'expected a standalone .drawer rule');
  assert.match(drawer, /(?:^|;)\s*inset:\s*40px 0 0 auto\s*;/);
  assert.match(drawer, /(?:^|;)\s*height:\s*calc\(100% - 40px\)\s*;/);
});

test('Ship uses one inline title and generate row on compact and full surfaces', async () => {
  const source = await readFile(new URL('../ui/src/native/ComposerPill.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /填写提交信息|生成 文案/);
  assert.match(source, /<div class="commit-input-row">\s*<input[^>]+aria-label=\{fullDraft \? 'Commit 标题' : '提交信息'\}[^>]+value=\{draft\.title\}/);
  assert.match(source, /<button type="button" class="commit-gen"[^>]+onClick=\{\(\) => props\.run\('draft'\)\}>\s*\{fullDraft \? '生成文案' : '生成'\}/);
  assert.match(source, /Boolean\(draft\.body \|\| draft\.prTitle \|\| draft\.prBody\)/);
  assert.match(source, /const showDetails = expandedDetails \?\? hasExtraDraft;/);

  const css = await readFile(new URL('../ui/src/native/native.css', import.meta.url), 'utf8');
  assert.match(css, /\.commit-input-row\s*\{[^}]+display:\s*flex;[^}]+min-width:\s*0;/);
  assert.match(css, /\.commit-input-row input\s*\{[^}]+flex:\s*1;[^}]+min-width:\s*0;/);
  assert.match(css, /\.commit-input-row button\s*\{[^}]+flex:\s*none;[^}]+border-color:\s*var\(--edge\);/);
});

test('composer popover can flip below the pill and reset to above it', async () => {
  const source = await readFile(new URL('../ui/src/native/ComposerPill.tsx', import.meta.url), 'utf8');
  assert.match(source, /if \(spaceAbove < 220 && spaceBelow > spaceAbove\) \{\s*panel!?\.dataset\.placement = 'bottom';/);
  assert.match(source, /setProperty\('--pop-top', \(bounds\.bottom \+ 7\) \+ 'px'\)/);
  assert.match(source, /\} else \{\s*delete panel!?\.dataset\.placement;/);
  assert.match(source, /setProperty\('--pop-height', spaceBelow \+ 'px'\)/);
  assert.match(source, /setProperty\('--pop-height', spaceAbove \+ 'px'\)/);

  const css = await readFile(new URL('../ui/src/native/native.css', import.meta.url), 'utf8');
  assert.match(css, /\.popover\[data-placement="bottom"\]\s*\{[^}]+inset:\s*var\(--pop-top, 8px\) auto auto var\(--pop-left, 8px\);/);
});

test('Worktree focus sends the focus flag and Ship resume sends the operation ID', async () => {
  const source = await readFile(new URL('../ui/src/native/entry.tsx', import.meta.url), 'utf8');
  const changeRepo = /async function changeRepo\b[\s\S]+?^  \}/m.exec(source)?.[0] ?? '';
  assert.match(changeRepo, /protocol\.request\('snapshot', \{ repo, force: true, focus: true \}\)/);
  assert.match(source, /op: 'ship',\s*surface: 'drawer',\s*params: \{ resumeOperationId: resumeOpId \}/);

  const drawer = await readFile(new URL('../ui/src/native/NativeDrawer.tsx', import.meta.url), 'utf8');
  assert.match(drawer, /<button[^>]+disabled=\{busy\} onClick=\{props\.resumeShip\}>继续上次 Ship<\/button>/);
});

test('untracked directory entries show terminal guidance in place of file diff and actions', async () => {
  const source = await readFile(new URL('../ui/src/native/NativeDrawer.tsx', import.meta.url), 'utf8');
  assert.match(source, /const untrackedDirectory = untracked && path\.endsWith\('\/'\);/);
  assert.match(source, /if \([^\n]+!untrackedDirectory[^\n]*\) \{\s*void read<DiffResult>\('diff'/);
  assert.match(source, /\{!untrackedDirectory && [^\n]+class="actions file-actions"/);
  assert.match(source, /untrackedDirectory \? <p class="muted">嵌套目录或子仓库请在终端处理<\/p>/);
});

test('overview mounts after native rows, prefers the floating panel, and falls back when hidden', () => {
  const { doc, root } = mockDocument();
  const fixed = overview(root, '');
  const floating = overview(root, '-overlay', { 'aria-hidden': 'true' });
  assert.deepEqual(findOverviewAnchor(doc), { parent: fixed.scroll, before: fixed.footer });
  delete floating.host.attrs['aria-hidden'];
  assert.deepEqual(findOverviewAnchor(doc), { parent: floating.scroll, before: floating.footer });
  floating.host.css.visibility = 'hidden';
  assert.equal(findOverviewAnchor(doc).parent, fixed.scroll);
  fixed.host.attrs.inert = '';
  assert.equal(findOverviewAnchor(doc), null);
});

test('overview stays unmounted when only a visible empty host remains', () => {
  const { doc, root } = mockDocument();
  const host = root.add({ 'data-testid': 'overview-panel-host' });
  host.size = { width: 320, height: 120 };
  const customize = host.add({ 'data-testid': 'overview-panel-customize-trigger' }, {}, 'button');
  customize.add({}, { overflowY: 'auto' });
  const scroll = host.add({}, { overflowY: 'auto' });
  scroll.add({});
  const overlay = root.add({ 'data-testid': 'overview-panel-host-overlay' });
  overlay.size = { width: 320, height: 120 };
  assert.equal(findOverviewAnchor(doc), null);
});

test('overview ignores undersized panels, including a floating transition', () => {
  const { doc, root } = mockDocument();
  const fixed = overview(root, '');
  const floating = overview(root, '-overlay');
  floating.panel.size.height = 79;
  assert.equal(findOverviewAnchor(doc).parent, fixed.scroll);
  fixed.panel.size.width = 159;
  assert.equal(findOverviewAnchor(doc), null);
});

test('built overlay contains zero forbidden DOM and eval APIs', async () => {
  const bundle = await readFile(new URL('../sidecars/git_cockpit/dist/native-overlay.iife.js', import.meta.url), 'utf8');
  assert.ok(bundle.length > 0);
  const banned = /\b(?:innerHTML|outerHTML|insertAdjacentHTML|eval)\b/g;
  assert.deepEqual(bundle.match(banned) ?? [], []);
});

test('a native menu takes precedence without treating the floating overview as a menu', () => {
  const { doc, root } = mockDocument();
  const floating = overview(root, '-overlay');
  floating.host.attrs['data-state'] = 'open';
  const external = root.add({ 'data-agy-powertools-root': '' });
  external.add({ role: 'menu' });
  assert.equal(hasVisibleNativeMenu(doc), false);
  const menu = floating.host.add({ role: 'menu' });
  assert.equal(hasVisibleNativeMenu(doc), true);
  menu.attrs.hidden = '';
  assert.equal(hasVisibleNativeMenu(doc), false);
});

function composer(root, attrs = {}, { model = true } = {}) {
  const card = root.add({ class: 'surface-composer-card', ...attrs });
  const row = card.add({}, { flexDirection: 'row', display: 'flex' });
  const modelWrapper = row.add({});
  if (model) modelWrapper.add({ 'data-testid': 'model-selector-trigger' });
  const next = row.add({});
  return { card, row, next };
}

test('composer selects a visible top-level model row and ignores nested, side and third-party cards', () => {
  const { doc, root } = mockDocument();
  composer(root, {}, { model: false });
  composer(root.add({ 'data-agy-powertools-root': '' }));
  composer(root.add({}, {}, 'aside'));
  composer(root.add({ 'aria-hidden': 'true' }));
  const withoutModel = composer(root, {}, { model: false });
  composer(withoutModel.card);
  assert.equal(findMainComposerAnchor(doc), null);
  const main = root.add({}, {}, 'main');
  const expected = composer(main);
  composer(expected.card);
  assert.deepEqual(findMainComposerAnchor(doc), { parent: expected.row, before: expected.next });
});

test('composer skips model selectors that belong to an embedded third-party subtree', () => {
  const { doc, root } = mockDocument();
  const { row } = composer(root, {}, { model: false });
  row.add({ 'data-agy-powertools-root': '' }).add({ 'data-testid': 'model-selector-trigger' });
  assert.equal(findMainComposerAnchor(doc), null);
  assert.equal(conversationFromPath('/c/xyz/more'), 'xyz');
  assert.equal(conversationFromPath('/other/c/xyz'), null);
});

function fakeClock() {
  let now = 0;
  let id = 0;
  const timers = new Map();
  return {
    setTimeout(fn, ms) { timers.set(++id, { fn, deadline: now + ms }); return id; },
    clearTimeout(key) { timers.delete(key); },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = [...timers].sort((a, b) => a[1].deadline - b[1].deadline)[0];
        if (!next || next[1].deadline > end) break;
        const [key, { fn, deadline }] = next;
        timers.delete(key);
        now = deadline;
        fn();
      }
      now = end;
    },
    get pending() { return timers.size; },
  };
}

function harness() {
  const clock = fakeClock();
  const sent = [];
  const pushed = [];
  let disposal = 0;
  const protocol = createProtocol({
    clock, send: wire => sent.push(JSON.parse(wire)), onPush: event => pushed.push(event),
    onDispose: () => disposal++,
  });
  return { protocol, clock, sent, pushed, get disposals() { return disposal; } };
}

function chunksFor(request, result) {
  const { id, navGen } = request;
  const response = JSON.stringify({ id, navGen, ok: true, result });
  const split = Math.ceil(response.length / 2);
  return [response.slice(0, split), response.slice(split)].map((data, index) => ({ id, navGen, data, index, total: 2 }));
}

test('reassembles out-of-order chunks, deduplicates identical fragments, and decodes JSON strings', async () => {
  const { protocol, sent, clock } = harness();
  protocol.navigate('conversation');
  const pending = protocol.request('diff', { file: '路径.md' });
  assert.deepEqual(sent[0], { id: '1', navGen: 1, conversationId: 'conversation', op: 'diff', params: { file: '路径.md' } });
  const [first, second] = chunksFor(sent[0], { path: '路径.md' });
  protocol.bridge.receiveChunk(JSON.stringify(second));
  protocol.bridge.receiveChunk(second);
  protocol.bridge.receiveChunk(first);
  assert.deepEqual(await pending, { path: '路径.md' });
  assert.equal(clock.pending, 1);
  protocol.bridge.dispose();
  assert.equal(clock.pending, 0);
});

test('navigation releases assemblies and rejects obsolete replies, chunks and pushes', async () => {
  const { protocol, sent, pushed } = harness();
  protocol.navigate('one');
  const old = protocol.request('diff');
  const [first, second] = chunksFor(sent[0], 'obsolete');
  protocol.bridge.receiveChunk(first);
  const stale = assert.rejects(old, { code: 'STALE_NAV' });
  protocol.navigate('two');
  await stale;
  const current = protocol.request('diff');
  protocol.bridge.receiveChunk({ ...second, id: sent[1].id });
  protocol.bridge.receiveReply({ ...sent[1], navGen: 1, ok: true, result: 'obsolete' });
  protocol.bridge.receivePush({ navGen: 1, event: 'pushSummary' });
  assert.deepEqual(pushed, []);
  const event = { navGen: 2, event: 'pushSummary', data: { branch: 'new' } };
  protocol.bridge.receivePush(event);
  assert.deepEqual(pushed, [event]);
  chunksFor(sent[1], 'current').forEach(protocol.bridge.receiveChunk);
  assert.equal(await current, 'current');
});

test('rejects assembly timeouts, aggregate UTF-8 overflow, and response identity mismatch', async () => {
  const { protocol, clock, sent } = harness();
  const timed = assert.rejects(protocol.request('diff'), { code: 'CHUNK_TIMEOUT' });
  protocol.bridge.receiveChunk(chunksFor(sent.at(-1), 'partial')[0]);
  clock.advance(CHUNK_TIMEOUT_MS);
  await timed;
  const firstRequest = protocol.request('diff');
  const secondRequest = assert.rejects(protocol.request('diff'), { code: 'CHUNK_LIMIT' });
  const data = '界'.repeat(Math.floor(MAX_CHUNK_BYTES / 6) + 1);
  protocol.bridge.receiveChunk({ ...sent.at(-2), index: 0, total: 2, data });
  protocol.bridge.receiveChunk({ ...sent.at(-1), index: 0, total: 2, data });
  await secondRequest;
  const mismatched = assert.rejects(firstRequest, { code: 'BAD_CHUNK' });
  protocol.bridge.receiveChunk({ ...sent.at(-2), index: 1, total: 2, data: 'not a serialized reply' });
  await mismatched;
});

test('errors preserve a confirmation token for explicit replay', async () => {
  const { protocol, sent } = harness();
  const rejected = assert.rejects(protocol.request('ship'), error =>
    error.code === 'CONFIRM_REQUIRED' && error.details.confirmToken === 'opaque');
  protocol.bridge.receiveReply({
    ...sent[0], ok: false, error: { code: 'CONFIRM_REQUIRED', message: 'Confirm', details: { confirmToken: 'opaque' } },
  });
  await rejected;
});

test('partial Ship errors pass the native operation ID through to the UI', async () => {
  const { protocol, sent } = harness();
  const rejected = assert.rejects(protocol.request('ship'), error =>
    error.code === 'ACTION_FAILED' && error.details.operationId === 'partial-ship');
  protocol.bridge.receiveReply({
    ...sent[0], ok: false, code: 'ACTION_FAILED', error: 'Push failed', operationId: 'partial-ship',
  });
  await rejected;
  protocol.bridge.dispose();
});

test('current heartbeat renews the 35-second lease and disposal cancels outstanding work once', async () => {
  const env = harness();
  const { protocol, clock } = env;
  protocol.navigate('conversation');
  const closed = assert.rejects(protocol.request('snapshot'), { code: 'DISPOSED' });
  clock.advance(LEASE_MS - 1);
  protocol.bridge.receivePush({ navGen: 1, event: 'heartbeat' });
  clock.advance(LEASE_MS - 1);
  protocol.bridge.receivePush({ navGen: 0, event: 'heartbeat' });
  assert.equal(env.disposals, 0);
  clock.advance(1);
  await closed;
  protocol.bridge.dispose();
  assert.equal(env.disposals, 1);
  assert.equal(clock.pending, 0);
});

test('binding capability is attached to actions and heartbeat replies renew the native lease', async () => {
  const { protocol, sent, clock } = harness();
  protocol.navigate('first');
  const binding = protocol.request('bind');
  assert.equal(sent.at(-1).capabilityId, undefined);
  protocol.bridge.receiveReply({ ...sent.at(-1), ok: true, result: { capabilityId: 'lease-first', navGen: 71 } });
  await binding;
  protocol.bridge.receivePush({ navGen: 1, event: 'heartbeat' });
  assert.equal(sent.at(-1).op, 'heartbeat');
  assert.equal(sent.at(-1).capabilityId, 'lease-first');
  const heartbeat = sent.at(-1);
  clock.advance(LEASE_MS - 1);
  protocol.bridge.receiveReply({ ...heartbeat, ok: true, result: { ok: true } });
  clock.advance(LEASE_MS - 1);
  const snapshot = protocol.request('snapshot', { repo: '/repo' });
  assert.equal(sent.at(-1).capabilityId, 'lease-first');
  const stale = assert.rejects(snapshot, { code: 'STALE_NAV' });
  protocol.navigate('second');
  await stale;
  const nextBinding = protocol.request('bind');
  assert.equal(sent.at(-1).capabilityId, undefined);
  protocol.bridge.receiveReply({ ...sent.at(-1), ok: true, result: { capabilityId: 'lease-second' } });
  assert.deepEqual(await nextBinding, { capabilityId: 'lease-second' });
  protocol.bridge.dispose();
});

test('reads the native dispatcher confirmation reason when no token has been issued yet', async () => {
  const { protocol, sent } = harness();
  const waiting = assert.rejects(protocol.request('hunk'), { code: 'CONFIRM_REQUIRED', message: 'Operation can discard changes' });
  protocol.bridge.receiveReply({ ...sent.at(-1), ok: false, code: 'CONFIRM_REQUIRED', reason: 'Operation can discard changes' });
  await waiting;
  protocol.bridge.dispose();
});
