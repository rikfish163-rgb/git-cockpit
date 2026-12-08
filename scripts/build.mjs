import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const bin = (name) => join(ROOT, 'node_modules', '.bin', process.platform === 'win32' ? `${name}.cmd` : name);

const started = Date.now();

console.log('[build] 1/5 Type-checking UI with tsc...');
execFileSync(bin('tsc'), ['-p', join(ROOT, 'ui', 'tsconfig.json'), '--noEmit'], {
  cwd: ROOT,
  stdio: 'inherit',
});

console.log('[build] 2/5 Building Sidecar Web UI bundle...');
execFileSync(bin('vite'), ['build', '--config', join(ROOT, 'ui', 'vite.sidecar.config.ts')], {
  cwd: ROOT,
  stdio: 'inherit',
});

console.log('[build] 3/5 Building Native Embedded Overlay IIFE...');
execFileSync(bin('vite'), ['build', '--config', join(ROOT, 'ui', 'vite.native.config.ts')], {
  cwd: ROOT,
  stdio: 'inherit',
});

console.log('[build] 4/5 Building MCP App single-file HTML bundle...');
execFileSync(bin('vite'), ['build', '--config', join(ROOT, 'ui', 'vite.mcp.config.ts')], {
  cwd: ROOT,
  stdio: 'inherit',
});

console.log('[build] 5/5 Bundling zero-dependency MCP Server (esbuild)...');
await esbuild.build({
  entryPoints: [join(ROOT, 'mcp', 'server.mjs')],
  outfile: join(ROOT, 'mcp', 'server.bundle.mjs'),
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  minify: false,
  banner: {
    js: `import { createRequire as __gcCreateRequire } from 'node:module'; const require = __gcCreateRequire(import.meta.url);`,
  },
});

const sidecarHtml = join(ROOT, 'sidecars', 'git_cockpit', 'dist', 'index.sidecar.html');
const nativeOverlay = join(ROOT, 'sidecars', 'git_cockpit', 'dist', 'native-overlay.iife.js');
const mcpHtml = join(ROOT, 'mcp', 'dist', 'index.mcp.html');
const mcpServer = join(ROOT, 'mcp', 'server.bundle.mjs');

for (const f of [sidecarHtml, nativeOverlay, mcpHtml, mcpServer]) {
  if (!existsSync(f)) throw new Error(`Expected build artifact missing: ${f}`);
}

// Security audit: ensure native overlay contains zero forbidden DOM/eval APIs
const nativeCode = readFileSync(nativeOverlay, 'utf8');
for (const forbidden of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'eval(']) {
  if (nativeCode.includes(forbidden)) {
    throw new Error(`Security check failed: forbidden API "${forbidden}" found in native-overlay.iife.js`);
  }
}

const kb = (p) => `${(statSync(p).size / 1024).toFixed(1)} KB`;
const mcpBytes = statSync(mcpHtml).size;
if (mcpBytes > 10 * 1024 * 1024) {
  throw new Error(`MCP App HTML exceeds 10 MiB limit (${mcpBytes} bytes)`);
}

console.log(`[build] Done in ${Date.now() - started}ms:`);
console.log(`  - Sidecar UI     : ${kb(sidecarHtml)}`);
console.log(`  - Native Overlay : ${kb(nativeOverlay)} (0 forbidden DOM/eval APIs)`);
console.log(`  - MCP App UI     : ${kb(mcpHtml)}`);
console.log(`  - MCP Server     : ${kb(mcpServer)}`);
