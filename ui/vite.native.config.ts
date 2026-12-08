import { resolve } from 'node:path';
import ts from 'typescript';
import { defineConfig, type Plugin } from 'vite';

const rawHtmlProperty = 'innerHTML';
const forbiddenDomApis = /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b|\beval\s*\(/;

// Preact ships optional raw-HTML support in the same renderer. Remove its DOM
// access in this bundle so even a future accidental unsafe prop fails closed.
function jsxOnlyRenderer(): Plugin {
  return {
    name: 'git-cockpit-jsx-only',
    enforce: 'pre',
    transform(source, id) {
      if (!/\/preact\/dist\/preact\.(?:module\.js|mjs)$/.test(id) || !source.includes(rawHtmlProperty)) return;
      const file = ts.createSourceFile(id, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
      const spans: Array<[number, number]> = [];
      function visit(node: ts.Node) {
        if (ts.isPropertyAccessExpression(node) && node.name.text === rawHtmlProperty) {
          const parent = node.parent;
          const use = ts.isBinaryExpression(parent) && parent.left === node &&
            parent.operatorToken.kind === ts.SyntaxKind.EqualsToken ? parent : node;
          spans.push([use.getStart(file), use.end]);
          return;
        }
        node.forEachChild(visit);
      }
      visit(file);
      for (const [start, end] of spans.reverse()) {
        source = source.slice(0, start) + 'rejectRawMarkup()' + source.slice(end);
      }
      return 'function rejectRawMarkup() { throw new Error("Raw markup is disabled in the native overlay") }\n' + source;
    },
    generateBundle(_options, bundle) {
      for (const file of Object.values(bundle)) {
        if (file.type === 'chunk' && forbiddenDomApis.test(file.code)) {
          this.error('Native overlay contains a forbidden DOM API');
        }
      }
    },
  };
}

export default defineConfig({
  root: resolve(__dirname),
  plugins: [jsxOnlyRenderer()],
  esbuild: { jsx: 'automatic', jsxImportSource: 'preact' },
  build: {
    outDir: resolve(__dirname, '../sidecars/git_cockpit/dist'),
    emptyOutDir: false,
    target: 'es2022',
    rollupOptions: {
      input: resolve(__dirname, 'src/native/entry.tsx'),
      output: {
        format: 'iife',
        inlineDynamicImports: true,
        entryFileNames: 'native-overlay.iife.js',
      },
    },
  },
});
