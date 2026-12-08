import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { execFileRaw, runExternalTool, runGit, resolveRepoContext } from './git-runner.mjs';

const FORGE_CACHE_TTL_MS = 45_000;
export const DEFAULT_BRANCH_CANDIDATES = ['main', 'master', 'develop', 'trunk'];
const forgeCache = new Map();
let cliAvailabilityCache = null;
let cliAvailabilityCachePath = '';

/**
 * Parse ~/.ssh/config Host -> HostName mappings so custom SSH host aliases
 * like `git@github-work:org/repo.git` resolve accurately to `github.com`.
 */
export function readSshHostAliases(sshConfigPath = join(homedir(), '.ssh', 'config')) {
  const aliases = new Map();
  if (!existsSync(sshConfigPath)) return aliases;
  try {
    const content = readFileSync(sshConfigPath, 'utf8');
    let currentHosts = [];
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.replace(/#.*$/, '').trim();
      if (!line) continue;
      const mHost = line.match(/^Host\s+(.+)$/i);
      if (mHost) {
        currentHosts = mHost[1].split(/\s+/).filter((h) => h && !h.includes('*') && !h.includes('?'));
        continue;
      }
      const mHostName = line.match(/^HostName\s+(\S+)$/i);
      if (mHostName && currentHosts.length > 0) {
        for (const alias of currentHosts) {
          aliases.set(alias.toLowerCase(), mHostName[1].toLowerCase());
        }
      }
    }
  } catch {
    // ignore unreadable ssh config
  }
  return aliases;
}

/**
 * Parse any Git remote URL (SCP-style SSH, ssh://, https://, http://, nested GitLab groups,
 * Azure DevOps, Gitee, Bitbucket, Gitea/Forgejo, self-hosted) into normalized forge metadata.
 */
export function parseRemoteUrl(rawUrl, opts = {}) {
  const { customForges = [], sshAliases = null } = opts;
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || /^[a-z]:[\\/]/i.test(trimmed)) return null;

  let protocol = 'https';
  let host = '';
  let port = '';
  let pathPart = '';

  // SCP-style SSH: [user@]host:path/to/repo.git
  const scpMatch = trimmed.match(/^(?:[^@\s/]+@)?([^:/\s]+):(.+)$/);
  if (scpMatch && !trimmed.includes('://')) {
    protocol = 'ssh';
    host = scpMatch[1];
    pathPart = scpMatch[2];
  } else {
    try {
      const parsed = new URL(trimmed);
      protocol = parsed.protocol.replace(':', '');
      host = parsed.hostname;
      // URL.port omits explicit default ports such as :443.
      port = trimmed.match(/^https?:\/\/[^/?#]*:(\d+)(?=[/?#]|$)/i)?.[1] || '';
      pathPart = parsed.pathname.replace(/^\/+/, '');
    } catch {
      return null;
    }
  }

  if (!host) return null;
  const resolvedHost = (protocol === 'ssh'
    ? (sshAliases || readSshHostAliases()).get(host.toLowerCase()) || host
    : host).toLowerCase();
  const isHttp = protocol === 'http' || protocol === 'https';
  const webOrigin = `${isHttp ? protocol : 'https'}://${resolvedHost}${port ? ':' + port : ''}`;

  // Azure DevOps special format: https://dev.azure.com/{org}/{project}/_git/{repo}
  // or git@ssh.dev.azure.com:v3/{org}/{project}/{repo}
  if (resolvedHost === 'dev.azure.com' || resolvedHost === 'ssh.dev.azure.com' || resolvedHost.endsWith('.visualstudio.com')) {
    const clean = pathPart.replace(/\.git$/i, '').replace(/^\/+/, '');
    let org = '';
    let project = '';
    let repo = '';
    const v3 = clean.match(/^v3\/([^/]+)\/([^/]+)\/([^/]+)$/);
    const web = clean.match(/^([^/]+)\/([^/]+)\/_git\/([^/]+)$/);
    if (v3) {
      [, org, project, repo] = v3;
    } else if (web) {
      [, org, project, repo] = web;
    }
    const webBase = !isHttp && org && project && repo
      ? `https://dev.azure.com/${org}/${project}/_git/${repo}`
      : `${webOrigin}/${clean}`;
    return {
      rawUrl: trimmed,
      protocol,
      host: resolvedHost,
      type: 'azure',
      owner: org ? `${org}/${project}` : '',
      repo: repo || clean,
      fullSlug: org ? `${org}/${project}/${repo}` : clean,
      webBase,
      prUrlTemplate: '',
    };
  }

  const cleanPath = pathPart.replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '');
  const segments = cleanPath.split('/').filter(Boolean);
  if (segments.length < 2) return null;

  const repo = segments[segments.length - 1];
  const owner = segments.slice(0, -1).join('/');
  const fullSlug = `${owner}/${repo}`;
  const webBase = `${webOrigin}/${fullSlug}`;

  // Custom forge rules take precedence
  const custom = customForges.find((f) => f.host === resolvedHost || resolvedHost.endsWith(`.${f.host}`));
  let type = custom?.type || detectForgeType(resolvedHost);

  return {
    rawUrl: trimmed,
    protocol,
    host: resolvedHost,
    type,
    owner,
    repo,
    fullSlug,
    webBase,
    prUrlTemplate: custom?.prUrlTemplate || '',
  };
}

function detectForgeType(host) {
  if (host === 'github.com' || host.includes('github')) return 'github';
  if (host === 'gitlab.com' || host.includes('gitlab')) return 'gitlab';
  if (host === 'gitee.com' || host.includes('gitee')) return 'gitee';
  if (host === 'bitbucket.org' || host.includes('bitbucket')) return 'bitbucket';
  if (host === 'codeberg.org' || host.includes('gitea') || host.includes('forgejo')) return 'gitea';
  if (host.includes('codeup.aliyun.com')) return 'codeup';
  return 'generic';
}

/**
 * Generate a direct pre-filled web PR / MR creation URL for any forge.
 */
export function buildCreatePrUrl(remoteInfo, { head, base = 'main', title = '', body = '', draft = false } = {}) {
  if (!remoteInfo || !head) return '';
  const enc = encodeURIComponent;

  if (remoteInfo.prUrlTemplate) {
    return remoteInfo.prUrlTemplate
      .replaceAll('{webBase}', remoteInfo.webBase)
      .replaceAll('{owner}', remoteInfo.owner)
      .replaceAll('{repo}', remoteInfo.repo)
      .replaceAll('{base}', enc(base))
      .replaceAll('{head}', enc(head))
      .replaceAll('{title}', enc(title))
      .replaceAll('{body}', enc(body));
  }

  switch (remoteInfo.type) {
    case 'github': {
      const qs = new URLSearchParams({ expand: '1' });
      if (title) qs.set('title', title);
      if (body) qs.set('body', body);
      return `${remoteInfo.webBase}/compare/${enc(base)}...${enc(head)}?${qs.toString()}`;
    }
    case 'gitlab': {
      const qs = new URLSearchParams({
        'merge_request[source_branch]': head,
        'merge_request[target_branch]': base,
      });
      if (title) qs.set('merge_request[title]', draft ? `Draft: ${title}` : title);
      if (body) qs.set('merge_request[description]', body);
      return `${remoteInfo.webBase}/-/merge_requests/new?${qs.toString()}`;
    }
    case 'gitee': {
      const qs = new URLSearchParams({ head, base });
      if (title) qs.set('title', title);
      return `${remoteInfo.webBase}/pulls/new?${qs.toString()}`;
    }
    case 'bitbucket': {
      const qs = new URLSearchParams({ source: head, dest: base });
      if (title) qs.set('title', title);
      return `${remoteInfo.webBase}/pull-requests/new?${qs.toString()}`;
    }
    case 'azure': {
      const qs = new URLSearchParams({ sourceRef: head, targetRef: base });
      return `${remoteInfo.webBase}/pullrequestcreate?${qs.toString()}`;
    }
    case 'gitea': {
      return `${remoteInfo.webBase}/compare/${enc(base)}...${enc(head)}`;
    }
    default:
      return `${remoteInfo.webBase}/compare/${enc(base)}...${enc(head)}`;
  }
}

export async function probeForgeClis() {
  const currentPath = process.env.PATH || '';
  if (cliAvailabilityCache && cliAvailabilityCachePath === currentPath) return cliAvailabilityCache;
  const check = async (bin, args) => {
    try {
      const res = await execFileRaw(bin, args, { timeout: 3000 });
      return { available: true, version: res.stdout.trim().split('\n')[0] || '' };
    } catch {
      return { available: false, version: '' };
    }
  };
  const [gh, glab] = await Promise.all([
    check('gh', ['--version']),
    check('glab', ['--version']),
  ]);
  cliAvailabilityCache = { gh, glab };
  cliAvailabilityCachePath = currentPath;
  return cliAvailabilityCache;
}

export function invalidateForgeCache(repoRoot) {
  if (!repoRoot) {
    forgeCache.clear();
    return;
  }
  for (const key of forgeCache.keys()) {
    if (key.startsWith(`${repoRoot}::`)) forgeCache.delete(key);
  }
}

export async function getRepoRemoteNames(ctx) {
  const { stdout } = await runGit(ctx, ['remote']);
  return stdout.split(/\r?\n/).filter(Boolean);
}

export function primaryRemoteName(names) {
  return names.includes('origin') ? 'origin' : names[0] || '';
}

export async function getRemoteTrackingBranchName(ctx, target) {
  const names = await getRepoRemoteNames(ctx);
  const remote = names.reduce((match, name) =>
    target.startsWith(`${name}/`) && name.length > match.length ? name : match, '');
  return target.slice(remote ? remote.length + 1 : target.indexOf('/') + 1);
}

export async function getRepoRemotes(repoPath, customForges = []) {
  const ctx = await resolveRepoContext(repoPath);
  const names = await getRepoRemoteNames(ctx);
  const getUrl = async (name, flags = []) => {
    const { stdout } = await runGit(ctx, ['remote', 'get-url', ...flags, '--', name], {
      allowExitCodes: [0, 2],
    });
    return stdout.replace(/\r?\n$/, '');
  };
  const remotes = await Promise.all(names.map(async (name) => {
    const [fetchUrl, pushUrl] = await Promise.all([getUrl(name), getUrl(name, ['--push'])]);
    const parsed = parseRemoteUrl(fetchUrl, { customForges }) || parseRemoteUrl(pushUrl, { customForges });
    return { name, fetchUrl, pushUrl, parsed };
  }));
  const preferred = primaryRemoteName(names);
  const primary = remotes.find(({ name }) => name === preferred) || null;
  return { remotes, primary };
}

export async function readRemoteHeadBranch(ctx, remoteName = 'origin') {
  const prefix = `refs/remotes/${remoteName}/`;
  const { stdout } = await runGit(ctx, ['symbolic-ref', '--quiet', `${prefix}HEAD`], {
    allowExitCodes: [0, 1, 128],
  });
  const ref = stdout.trim();
  return ref.startsWith(prefix) ? ref.slice(prefix.length) : '';
}

/**
 * Detect default base branch (`main`, `master`, or remote HEAD symref).
 */
export async function detectDefaultBranch(repoOrCtx, remoteName = 'origin') {
  const ctx = typeof repoOrCtx === 'string' ? await resolveRepoContext(repoOrCtx) : repoOrCtx;
  const remoteHead = await readRemoteHeadBranch(ctx, remoteName);
  if (remoteHead) return remoteHead;

  const remotePrefix = `refs/remotes/${remoteName}`;
  const { stdout } = await runGit(ctx, ['for-each-ref', '--format=%(refname)', 'refs/heads', remotePrefix]);
  const refs = new Set(stdout.split(/\r?\n/));
  for (const candidate of DEFAULT_BRANCH_CANDIDATES) {
    if (refs.has(`refs/heads/${candidate}`) || refs.has(`${remotePrefix}/${candidate}`)) return candidate;
  }
  return 'main';
}

/**
 * Tier-2 Async Forge Snapshot (cached 45s SWR):
 * Fetches current branch PR, open PR list, CI check rollups, and compare fallback URL.
 */
export async function getForgeOverview(repoPath, { branch = '', force = false, customForges = [] } = {}) {
  const ctx = await resolveRepoContext(repoPath);
  const cacheKey = `${ctx.repoRoot}::${branch}`;
  const cached = forgeCache.get(cacheKey);
  if (!force && cached && Date.now() - cached.at < FORGE_CACHE_TTL_MS) {
    return { ...cached.data, fromCache: true };
  }

  const [{ remotes, primary }, clis] = await Promise.all([
    getRepoRemotes(ctx.repoRoot, customForges),
    probeForgeClis(),
  ]);
  const defaultBranch = await detectDefaultBranch(ctx, primary?.name || 'origin');

  const remoteInfo = primary?.parsed || null;
  const result = {
    repoRoot: ctx.repoRoot,
    remoteName: primary?.name || '',
    remote: remoteInfo,
    remotes: remotes.map((r) => ({ name: r.name, url: r.fetchUrl || r.pushUrl, type: r.parsed?.type || 'generic' })),
    defaultBranch,
    cli: {
      gh: clis.gh.available,
      glab: clis.glab.available,
    },
    currentPr: null,
    openPrs: [],
    createPrUrl: remoteInfo && branch && branch !== defaultBranch
      ? buildCreatePrUrl(remoteInfo, { head: branch, base: defaultBranch })
      : '',
    providerNote: '',
    error: '',
    fetchedAt: Date.now(),
    fromCache: false,
  };

  if (!remoteInfo) {
    result.providerNote = '未配置 Git Remote，本地仓库模式运行';
    forgeCache.set(cacheKey, { at: Date.now(), data: result });
    return result;
  }

  if (remoteInfo.type === 'github' && clis.gh.available) {
    try {
      const fields = 'number,title,url,state,isDraft,headRefName,baseRefName,author,reviewDecision,mergeable,statusCheckRollup,updatedAt,additions,deletions';
      const [listRes, currentRes] = await Promise.all([
        runExternalTool('gh', ['pr', 'list', '--limit', '20', '--state', 'open', '--json', fields], {
          cwd: ctx.repoRoot,
          repoRoot: ctx.repoRoot,
          timeout: 15_000,
          log: false,
          allowExitCodes: [0, 1],
        }),
        branch
          ? runExternalTool('gh', ['pr', 'view', branch, '--json', fields], {
              cwd: ctx.repoRoot,
              repoRoot: ctx.repoRoot,
              timeout: 15_000,
              log: false,
              allowExitCodes: [0, 1],
            })
          : Promise.resolve({ exitCode: 1, stdout: '' }),
      ]);

      if (listRes.exitCode === 0 && listRes.stdout.trim()) {
        result.openPrs = JSON.parse(listRes.stdout).map(normalizeGhPr);
      } else if (listRes.stderr) {
        result.error = listRes.stderr.trim().slice(0, 300);
      }

      if (currentRes.exitCode === 0 && currentRes.stdout.trim()) {
        result.currentPr = normalizeGhPr(JSON.parse(currentRes.stdout));
      } else if (branch) {
        result.currentPr = result.openPrs.find((p) => p.headBranch === branch) || null;
      }
    } catch (err) {
      result.error = err.message;
    }
  } else if (remoteInfo.type === 'gitlab' && clis.glab.available) {
    try {
      const listRes = await runExternalTool('glab', ['mr', 'list', '--output', 'json', '--per-page', '20'], {
        cwd: ctx.repoRoot,
        repoRoot: ctx.repoRoot,
        timeout: 15_000,
        log: false,
        allowExitCodes: [0, 1],
      });
      if (listRes.exitCode === 0 && listRes.stdout.trim()) {
        const parsed = JSON.parse(listRes.stdout);
        result.openPrs = Array.isArray(parsed) ? parsed.map(normalizeGlabMr) : [];
        if (branch) {
          result.currentPr = result.openPrs.find((p) => p.headBranch === branch) || null;
        }
      }
    } catch (err) {
      result.error = err.message;
    }
  } else {
    result.providerNote = remoteInfo.type === 'gitlab'
      ? '支持 GitLab Push Options 自动建 MR 或一键打开 Web MR 页面'
      : `已识别 ${remoteInfo.type.toUpperCase()} 平台，一键推送后提供预填 PR/Compare 链接`;
  }

  forgeCache.set(cacheKey, { at: Date.now(), data: result });
  return result;
}

function normalizeGhPr(raw) {
  const checks = Array.isArray(raw.statusCheckRollup) ? raw.statusCheckRollup : [];
  let pass = 0;
  let fail = 0;
  let pending = 0;
  for (const c of checks) {
    const conclusion = String(c.conclusion || c.state || '').toUpperCase();
    const status = String(c.status || '').toUpperCase();
    if (['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(conclusion)) pass += 1;
    else if (['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STALE'].includes(conclusion)) fail += 1;
    else if (status && status !== 'COMPLETED') pending += 1;
    else pending += 1;
  }
  const ciState = fail > 0 ? 'fail' : pending > 0 ? 'pending' : pass > 0 ? 'pass' : 'none';

  return {
    number: raw.number,
    title: raw.title || '',
    url: raw.url || '',
    state: raw.state || 'OPEN',
    isDraft: Boolean(raw.isDraft),
    headBranch: raw.headRefName || '',
    baseBranch: raw.baseRefName || '',
    author: raw.author?.login || raw.author?.name || '',
    reviewDecision: raw.reviewDecision || '',
    mergeable: raw.mergeable || '',
    updatedAt: raw.updatedAt || '',
    additions: raw.additions ?? 0,
    deletions: raw.deletions ?? 0,
    checks: { total: checks.length, pass, fail, pending, state: ciState },
  };
}

function normalizeGlabMr(raw) {
  return {
    number: raw.iid || raw.id,
    title: raw.title || '',
    url: raw.web_url || '',
    state: String(raw.state || 'opened').toUpperCase(),
    isDraft: Boolean(raw.draft || raw.work_in_progress),
    headBranch: raw.source_branch || '',
    baseBranch: raw.target_branch || '',
    author: raw.author?.username || raw.author?.name || '',
    reviewDecision: '',
    mergeable: raw.merge_status || '',
    updatedAt: raw.updated_at || '',
    additions: 0,
    deletions: 0,
    checks: { total: 0, pass: 0, fail: 0, pending: 0, state: 'none' },
  };
}

export async function findOpenGitHubPullRequest(ctx, { head, base }) {
  const { exitCode, stdout } = await runExternalTool('gh', [
    'pr', 'list', '--head', head, '--base', base, '--state', 'open',
    '--json', 'number,title,url,state,isCrossRepository',
  ], { cwd: ctx.repoRoot, timeout: 15_000, log: false, allowExitCodes: [0, 1] });
  if (exitCode !== 0 || !stdout.trim()) return null;
  return JSON.parse(stdout).find((pr) => !pr.isCrossRepository && pr.state === 'OPEN') || null;
}

/**
 * Create a PR / MR using the best available mechanism for the detected forge:
 * 1) `gh pr create` for GitHub
 * 2) `glab mr create` for GitLab
 * 3) Fallback pre-filled web compare/PR URL for any forge
 */
export async function createPullRequest(repoPath, {
  title,
  body = '',
  head,
  base,
  draft = false,
  customForges = [],
} = {}) {
  const ctx = await resolveRepoContext(repoPath);
  const [{ primary }, clis] = await Promise.all([
    getRepoRemotes(ctx.repoRoot, customForges),
    probeForgeClis(),
  ]);
  const remoteInfo = primary?.parsed || null;

  if (!remoteInfo) {
    throw new Error('No Git remote configured. Add a remote (e.g. origin) before creating a PR.');
  }
  const targetBase = base || await detectDefaultBranch(ctx, primary.name);

  if (remoteInfo.type === 'github' && clis.gh.available) {
    const pr = await findOpenGitHubPullRequest(ctx, { head, base: targetBase });
    if (pr) {
      invalidateForgeCache(ctx.repoRoot);
      return {
        created: false,
        alreadyExists: true,
        url: pr.url,
        number: pr.number,
        title: pr.title,
        provider: 'gh',
      };
    }

    const args = [
      'pr', 'create',
      '--title', title,
      '--body', body || '',
      '--base', targetBase,
      '--head', head,
    ];
    if (draft) args.push('--draft');

    const res = await runExternalTool('gh', args, {
      cwd: ctx.repoRoot,
      repoRoot: ctx.repoRoot,
      timeout: 30_000,
    });
    const urlMatch = res.stdout.match(/https?:\/\/\S+/);
    const url = urlMatch ? urlMatch[0] : '';
    const numMatch = url.match(/\/pull\/(\d+)/);
    invalidateForgeCache(ctx.repoRoot);
    return {
      created: true,
      alreadyExists: false,
      url,
      number: numMatch ? Number(numMatch[1]) : null,
      title,
      provider: 'gh',
      rawOutput: res.stdout.trim(),
    };
  }

  if (remoteInfo.type === 'gitlab' && clis.glab.available) {
    const args = [
      'mr', 'create',
      '--title', title,
      '--description', body || '',
      '--target-branch', targetBase,
      '--source-branch', head,
      '--yes',
    ];
    if (draft) args.push('--draft');
    const res = await runExternalTool('glab', args, {
      cwd: ctx.repoRoot,
      repoRoot: ctx.repoRoot,
      timeout: 30_000,
    });
    const urlMatch = res.stdout.match(/https?:\/\/\S+/);
    invalidateForgeCache(ctx.repoRoot);
    return {
      created: true,
      alreadyExists: false,
      url: urlMatch ? urlMatch[0] : buildCreatePrUrl(remoteInfo, { head, base: targetBase, title, body, draft }),
      number: null,
      title,
      provider: 'glab',
      rawOutput: res.stdout.trim(),
    };
  }

  // Universal fallback: return pre-filled web PR URL
  const url = buildCreatePrUrl(remoteInfo, { head, base: targetBase, title, body, draft });
  return {
    created: false,
    fallbackWebUrl: true,
    url,
    title,
    provider: remoteInfo.type,
    message: `Open ${url} to finish creating the pull request.`,
  };
}

export async function checkoutPullRequest(repoPath, prNumber, { customForges = [] } = {}) {
  const ctx = await resolveRepoContext(repoPath);
  const [{ primary }, clis] = await Promise.all([
    getRepoRemotes(ctx.repoRoot, customForges),
    probeForgeClis(),
  ]);
  const num = String(prNumber).replace(/[^0-9]/g, '');
  if (!num) throw new Error('Invalid PR number');

  if (primary?.parsed?.type === 'github' && clis.gh.available) {
    const res = await runExternalTool('gh', ['pr', 'checkout', num], {
      cwd: ctx.repoRoot,
      repoRoot: ctx.repoRoot,
      timeout: 30_000,
    });
    invalidateForgeCache(ctx.repoRoot);
    return { ok: true, output: (res.stdout || res.stderr).trim() };
  }

  if (primary?.parsed?.type === 'gitlab' && clis.glab.available) {
    const res = await runExternalTool('glab', ['mr', 'checkout', num], {
      cwd: ctx.repoRoot,
      repoRoot: ctx.repoRoot,
      timeout: 30_000,
    });
    invalidateForgeCache(ctx.repoRoot);
    return { ok: true, output: (res.stdout || res.stderr).trim() };
  }

  // Generic git refspec fallback (works on GitHub/Gitea/Forgejo/Gitee)
  const localBranch = `pr-${num}`;
  await runGit(ctx, ['fetch', primary?.name || 'origin', `pull/${num}/head:${localBranch}`], { write: true });
  await runGit(ctx, ['checkout', localBranch], { write: true });
  return { ok: true, branch: localBranch };
}
