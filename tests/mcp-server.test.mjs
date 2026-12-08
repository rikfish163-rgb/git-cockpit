import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

function createJsonRpcClient(serverScript, dataDir) {
  const child = spawn(process.execPath, [serverScript, `--data-dir=${dataDir}`], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let nextId = 1;
  let buffer = '';
  const pending = new Map();

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id !== undefined && pending.has(msg.id)) {
          const { res, rej } = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) rej(new Error(msg.error.message || JSON.stringify(msg.error)));
          else res(msg.result);
        }
      } catch {}
    }
  });

  const request = (method, params = {}) =>
    new Promise((res, rej) => {
      const id = nextId++;
      pending.set(id, { res, rej });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          rej(new Error(`Timeout waiting for ${method}`));
        }
      }, 10_000).unref();
    });

  const notify = (method, params = {}) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  };

  return {
    request,
    notify,
    close: () => {
      try { child.kill('SIGTERM'); } catch {}
    },
  };
}

test('MCP Server exposes valid MCP App ui:// resource, global entrypoint, agent tools, and app-only action dispatcher', async () => {
  const base = mkdtempSync(join(tmpdir(), 'git-cockpit-mcp-'));
  const repo = join(base, 'repo');
  const dataDir = join(base, 'data');
  execFileSync('git', ['init', '-b', 'main', repo]);
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
  writeFileSync(join(repo, 'README.md'), '# Demo\n');
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['commit', '-m', 'feat: demo'], { cwd: repo });

  const bundlePath = join(ROOT, 'mcp', 'server.bundle.mjs');
  const entry = existsSync(bundlePath) ? bundlePath : join(ROOT, 'mcp', 'server.mjs');
  const client = createJsonRpcClient(entry, dataDir);

  try {
    const initRes = await client.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    });
    assert.equal(initRes.serverInfo.name, 'git-cockpit');
    client.notify('notifications/initialized', {});

    const toolsRes = await client.request('tools/list', {});
    const toolByName = new Map(toolsRes.tools.map((t) => [t.name, t]));

    const openTool = toolByName.get('git_cockpit_open');
    assert.ok(openTool, 'git_cockpit_open registered');
    assert.equal(openTool._meta?.ui?.resourceUri, 'ui://git-cockpit/app.html');
    assert.equal(openTool._meta?.['com.google.antigravity/ui']?.entrypoints?.[0]?.type, 'global');

    const appTool = toolByName.get('git_cockpit_app_action');
    assert.deepEqual(appTool._meta?.ui?.visibility, ['app']);

    const resourceRes = await client.request('resources/read', { uri: 'ui://git-cockpit/app.html' });
    assert.equal(resourceRes.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.ok(resourceRes.contents[0].text.includes('<!doctype html>') || resourceRes.contents[0].text.includes('<!DOCTYPE html>'));

    const snapCall = await client.request('tools/call', {
      name: 'git_cockpit_snapshot',
      arguments: { repoPath: repo },
    });
    assert.match(snapCall.content[0].text, /Branch: main/);
    assert.equal(snapCall.structuredContent.snapshot.status.head, 'main');

    const appHealth = await client.request('tools/call', {
      name: 'git_cockpit_app_action',
      arguments: { action: 'health', payload: {} },
    });
    assert.equal(appHealth.structuredContent.ok, true);
  } finally {
    client.close();
    rmSync(base, { recursive: true, force: true });
  }
});
