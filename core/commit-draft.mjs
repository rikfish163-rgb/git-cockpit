import { basename, dirname } from 'node:path';

const CONVENTIONAL_RE = /^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(?:\([^)]+\))?!?:\s/;
const CJK_RE = /[\u4e00-\u9fff]/;

/**
 * Sub-5ms heuristic Conventional Commit & PR title/body drafter.
 * Automatically adapts to the repository's recent commit convention & language.
 */
export function generateCommitAndPrDraft({
  files = [],
  recentCommits = [],
  branch = '',
  stats = { additions: 0, deletions: 0 },
  preferredLang = 'auto',
} = {}) {
  const style = detectRepoStyle(recentCommits, preferredLang);
  const targetFiles = files.filter((f) => f && f.path);

  if (targetFiles.length === 0) {
    return {
      title: style.lang === 'zh' ? 'chore: 更新工作区改动' : 'chore: update workspace changes',
      body: '',
      prTitle: branch ? humanizeBranch(branch) : (style.lang === 'zh' ? '更新变更' : 'Update changes'),
      prBody: '',
      detectedStyle: style,
    };
  }

  const type = inferCommitType(targetFiles, branch);
  const scope = inferScope(targetFiles);
  const summary = buildSummary(targetFiles, type, scope, style.lang);

  const prefix = style.conventional
    ? scope
      ? `${type}(${scope}): `
      : `${type}: `
    : '';
  const commitTitle = `${prefix}${summary}`;

  const grouped = groupFilesByArea(targetFiles);
  const bodyLines = [];
  if (targetFiles.length > 1) {
    for (const [area, areaFiles] of grouped.slice(0, 6)) {
      const names = areaFiles.slice(0, 4).map((f) => `\`${basename(f.path)}\``).join(', ');
      const extra = areaFiles.length > 4 ? ` (+${areaFiles.length - 4})` : '';
      bodyLines.push(`- ${area}: ${names}${extra}`);
    }
  }

  const prTitle = commitTitle;
  const prSections = [];
  if (style.lang === 'zh') {
    prSections.push('## 变更摘要');
    prSections.push(summary);
    prSections.push('');
    prSections.push('## 改动明细');
    for (const [area, areaFiles] of grouped.slice(0, 10)) {
      prSections.push(`- **${area}** (${areaFiles.length} 个文件): ${areaFiles.slice(0, 5).map((f) => `\`${f.path}\``).join(', ')}${areaFiles.length > 5 ? ` 等` : ''}`);
    }
    if (stats.additions || stats.deletions) {
      prSections.push('');
      prSections.push(`> 变更统计：+${stats.additions} / -${stats.deletions}（共 ${targetFiles.length} 个文件）`);
    }
  } else {
    prSections.push('## Summary');
    prSections.push(summary);
    prSections.push('');
    prSections.push('## Changes');
    for (const [area, areaFiles] of grouped.slice(0, 10)) {
      prSections.push(`- **${area}** (${areaFiles.length} file${areaFiles.length > 1 ? 's' : ''}): ${areaFiles.slice(0, 5).map((f) => `\`${f.path}\``).join(', ')}${areaFiles.length > 5 ? ' ...' : ''}`);
    }
    if (stats.additions || stats.deletions) {
      prSections.push('');
      prSections.push(`> Diff stats: +${stats.additions} / -${stats.deletions} across ${targetFiles.length} file${targetFiles.length > 1 ? 's' : ''}`);
    }
  }

  return {
    title: commitTitle,
    body: bodyLines.join('\n'),
    prTitle,
    prBody: prSections.join('\n'),
    detectedStyle: style,
  };
}

function detectRepoStyle(recentCommits, preferredLang) {
  const sample = recentCommits.slice(0, 20).map((c) => c.subject || '').filter(Boolean);
  let convHits = 0;
  let zhHits = 0;
  for (const s of sample) {
    if (CONVENTIONAL_RE.test(s)) convHits += 1;
    if (CJK_RE.test(s)) zhHits += 1;
  }
  const conventional = sample.length === 0 ? true : convHits / sample.length >= 0.35;
  const lang = preferredLang !== 'auto'
    ? preferredLang
    : sample.length > 0 && zhHits / sample.length >= 0.35
      ? 'zh'
      : 'en';
  return { conventional, lang };
}

function inferCommitType(files, branch) {
  const lowerBranch = (branch || '').toLowerCase();
  const paths = files.map((f) => f.path.toLowerCase());

  if (paths.every((p) => p.endsWith('.md') || p.startsWith('docs/') || p.includes('/docs/'))) {
    return 'docs';
  }
  if (paths.every((p) => /(?:test|spec|__tests__)/i.test(p))) {
    return 'test';
  }
  if (paths.every((p) => p.startsWith('.github/') || p.includes('workflow') || p.endsWith('.yml') || p.endsWith('.yaml'))) {
    return 'ci';
  }
  if (paths.every((p) => /(?:package\.json|pnpm-lock|package-lock|tsconfig|vite\.config|dockerfile|makefile)/i.test(p))) {
    return 'build';
  }
  if (lowerBranch.startsWith('fix/') || lowerBranch.startsWith('bugfix/') || lowerBranch.startsWith('hotfix/')) {
    return 'fix';
  }
  if (lowerBranch.startsWith('refactor/')) return 'refactor';
  if (lowerBranch.startsWith('perf/')) return 'perf';
  if (lowerBranch.startsWith('docs/')) return 'docs';
  if (lowerBranch.startsWith('chore/')) return 'chore';

  const addedCount = files.filter((f) => f.status === 'A' || f.status === '?' || f.indexStatus === 'A').length;
  if (addedCount > 0 && addedCount >= files.length / 2) return 'feat';
  if (lowerBranch.startsWith('feat/') || lowerBranch.startsWith('feature/')) return 'feat';
  return 'chore';
}

function inferScope(files) {
  const dirs = new Set();
  for (const f of files) {
    const parts = f.path.split('/').filter(Boolean);
    if (parts.length > 1) {
      const top = parts[0] === 'src' || parts[0] === 'packages' || parts[0] === 'apps'
        ? parts[1] || parts[0]
        : parts[0];
      dirs.add(top.replace(/^\./, ''));
    } else {
      dirs.add('root');
    }
  }
  if (dirs.size === 1) {
    const only = [...dirs][0];
    if (only && only !== 'root' && only.length <= 20) return only;
  }
  return '';
}

function buildSummary(files, type, scope, lang) {
  if (files.length === 1) {
    const f = files[0];
    const name = basename(f.path);
    const st = f.status || f.indexStatus || f.worktreeStatus || 'M';
    if (lang === 'zh') {
      if (st === 'A' || st === '?') return `新增 ${name}`;
      if (st === 'D') return `删除 ${name}`;
      if (st === 'R') return `重命名 ${name}`;
      return `更新 ${name}`;
    }
    if (st === 'A' || st === '?') return `add ${name}`;
    if (st === 'D') return `remove ${name}`;
    if (st === 'R') return `rename ${name}`;
    return `update ${name}`;
  }

  const added = files.filter((f) => f.status === 'A' || f.status === '?' || f.indexStatus === 'A').length;
  const deleted = files.filter((f) => f.status === 'D' || f.indexStatus === 'D').length;
  const target = scope || (lang === 'zh' ? `${files.length} 个文件` : `${files.length} files`);

  if (lang === 'zh') {
    if (added === files.length) return `新增 ${target}（${files.length} 个文件）`;
    if (deleted === files.length) return `清理 ${target}（${files.length} 个文件）`;
    if (type === 'fix') return `修复 ${target} 相关问题`;
    if (type === 'docs') return `更新 ${target} 文档`;
    if (type === 'test') return `补充 ${target} 测试用例`;
    return `更新 ${target}（${files.length} 个文件）`;
  }

  if (added === files.length) return `add ${target} (${files.length} files)`;
  if (deleted === files.length) return `remove ${target} (${files.length} files)`;
  if (type === 'fix') return `fix issues in ${target}`;
  if (type === 'docs') return `update documentation for ${target}`;
  if (type === 'test') return `add and update tests for ${target}`;
  return `update ${target} (${files.length} files)`;
}

function groupFilesByArea(files) {
  const map = new Map();
  for (const f of files) {
    const d = dirname(f.path);
    const area = d === '.' ? 'root' : d.split('/').slice(0, 2).join('/');
    if (!map.has(area)) map.set(area, []);
    map.get(area).push(f);
  }
  return [...map.entries()].sort((a, b) => b[1].length - a[1].length);
}

function humanizeBranch(branch) {
  return branch
    .replace(/^(?:feat|fix|chore|docs|refactor|perf|ci|test)\//i, '')
    .replace(/[-_]+/g, ' ')
    .trim();
}

export function slugifyBranchName(input, prefix = 'feat') {
  const cleaned = String(input || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9/_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-/]+|[-/]+$/g, '');
  if (!cleaned) {
    const ts = new Date().toISOString().slice(5, 16).replace(/[-:T]/g, '');
    return `${prefix}/work-${ts}`;
  }
  if (cleaned.includes('/')) return cleaned;
  return prefix ? `${prefix}/${cleaned}` : cleaned;
}
