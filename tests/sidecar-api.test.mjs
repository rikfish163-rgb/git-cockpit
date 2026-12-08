import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { createSidecarServer } from '../sidecars/git_cockpit/main.mjs';

test('Sidecar server enforces token auth, serves ETag snapshots, and streams SSE updates on file change', async () => {
  const base = mkdtempSync(join(tmpdir(), 'git-cockpit-sidecar-'));
  const repo = join(base, 'repo');
  const dataDir = join(base, 'data');
  execFileSync('git', ['init', '-b', 'main', repo]);
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
  writeFileSync(join(repo, 'hello.txt'), 'v1\n');
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo });

  const token = 'secret-test-token-123';
  const sidecar = createSidecarServer({ port: 0, token, dataDir });
  const { port } = await sidecar.start();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Public routes
    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const preloadRes = await fetch(`${baseUrl}/preload.js`);
    assert.equal(preloadRes.status, 200);

    // Unauthorized blocked
    const unauth = await fetch(`${baseUrl}/api/health`);
    assert.equal(unauth.status, 401);

    // Authorized health + snapshot + ETag hit
    const headers = { 'X-Sidecar-Token': token, 'Content-Type': 'application/json' };
    const health = await fetch(`${baseUrl}/api/health`, { headers }).then((r) => r.json());
    assert.equal(health.ok, true);

    const snap1 = await fetch(`${baseUrl}/api/snapshot?repo=${encodeURIComponent(repo)}`, { headers }).then((r) => r.json());
    assert.equal(snap1.status.head, 'main');
    assert.ok(snap1.etag);

    const snap2 = await fetch(
      `${baseUrl}/api/snapshot?repo=${encodeURIComponent(repo)}&etag=${encodeURIComponent(snap1.etag)}`,
      { headers }
    ).then((r) => r.json());
    assert.equal(snap2.unchanged, true);

    // SSE live update when file changes on disk
    const controller = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/events?repo=${encodeURIComponent(repo)}`, {
      headers: { 'X-Sidecar-Token': token },
      signal: controller.signal,
    });
    assert.equal(sseRes.status, 200);

    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let receivedText = '';
    let gotSnapshotEvent = false;

    const readLoop = (async () => {
      while (!gotSnapshotEvent) {
        const { value, done } = await reader.read();
        if (done) break;
        receivedText += decoder.decode(value, { stream: true });
        if (receivedText.includes('event: ready') && !receivedText.includes('event: snapshot')) {
          writeFileSync(join(repo, 'live-change.txt'), 'triggered\n');
        }
        if (receivedText.includes('event: snapshot') && receivedText.includes('live-change.txt')) {
          gotSnapshotEvent = true;
          controller.abort();
          break;
        }
      }
    })();

    await Promise.race([
      readLoop,
      new Promise((_, reject) => setTimeout(() => reject(new Error('SSE snapshot event timed out')), 4000)),
    ]);

    assert.equal(gotSnapshotEvent, true);
  } finally {
    await sidecar.close();
    rmSync(base, { recursive: true, force: true });
  }
});
