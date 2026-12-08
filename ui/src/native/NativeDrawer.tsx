import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { CommitGraphItem, DiffFile, DiffHunk, DiffResult, GitStatusSummary } from '../types';
import { BranchActions, Feedback, ShipActions, WorktreePath } from './ComposerPill';
import { resolveDefaultDiffMode } from './diff-mode';
import type { DiffMode } from './diff-mode';
import type { DrawerSelection, SurfaceProps } from './entry';
import { DiffCounts } from './OverviewCard';
import { CloseIcon, PullRequestIcon, RefreshIcon, SnapshotIcon } from './icons';

export const drawerTabs = {
  changes: '改动与 Diff',
  branches: '分支与 Worktree',
  pr: 'PR 与 CI',
  history: '提交图谱与快照',
};
export type DrawerTab = keyof typeof drawerTabs;
type Hunk = DiffHunk & { expectedHunkId?: string; id?: string };
const diffModes = ['working', 'staged', 'branch'] as const;

function Changes({ props, selection }: { props: SurfaceProps; selection: DrawerSelection }) {
  const { snapshot, busy, run, read, diffRevision } = props;
  const [selected, setSelected] = useState(selection.file ?? '');
  const [response, setResponse] = useState<{ key: string; diff?: DiffResult; error?: string }>();
  const [comparison, setComparison] = useState<{ key: string; diff?: DiffResult; error?: string }>();
  const status = snapshot?.status;
  const baseRef = props.forge?.currentPr?.baseBranch || snapshot?.defaultBranch;
  const remoteBase = snapshot?.branches.remote.find(branch =>
    branch.branch === baseRef && branch.remote === snapshot.remoteName)?.name;
  const base = remoteBase || baseRef;
  const comparisonKey = JSON.stringify([snapshot?.repoRoot, snapshot?.etag, snapshot?.capturedAt, base, diffRevision]);
  const compared = comparison?.key === comparisonKey ? comparison : undefined;
  const workingFiles = status?.files.filter(file =>
    file.conflicted || file.xy === '??' || !/[. ]/.test(file.worktreeStatus));
  const stagedFiles = status?.files.filter(file => !file.conflicted && !/[.? ]/.test(file.indexStatus));
  const workingCount = workingFiles?.length ?? 0;
  const stagedCount = stagedFiles?.length ?? 0;
  const hasBranchDiff = Boolean((snapshot?.diffStats?.additions ?? 0) + (snapshot?.diffStats?.deletions ?? 0));
  const defaultMode = resolveDefaultDiffMode({ explicitMode: selection.mode, workingCount, stagedCount, hasBranchDiff });
  const [selectedMode, setMode] = useState(defaultMode);
  const [manualMode, setManualMode] = useState(Boolean(selection.mode));
  const mode = manualMode ? selectedMode : defaultMode;
  const files = mode === 'branch' ? compared?.diff?.files : mode === 'working' ? workingFiles : stagedFiles;
  const file = files?.find(item => item.path === selected) ?? files?.[0];
  const path = file?.path ?? '';
  const fileStatus = status?.files.find(item => item.path === path);
  const untracked = mode === 'working' && fileStatus?.xy === '??';
  const untrackedDirectory = untracked && path.endsWith('/');
  const diffMode = untracked ? 'untracked' : mode;
  const key = JSON.stringify([snapshot?.repoRoot, snapshot?.etag, snapshot?.capturedAt, path, diffMode, diffRevision]);
  const diff = response?.key === key ? response.diff : undefined;
  const displayedFiles = mode === 'branch' ? compared?.diff?.files.filter(item => item.path === path) : diff?.files;
  const truncated = Boolean(mode === 'branch' ? compared?.diff?.truncated : diff?.truncated);
  const error = response?.key === key ? response.error : undefined;

  useEffect(() => {
    if (mode !== 'branch' || !snapshot || compared) return;
    let current = true;
    void read<DiffResult>('diff', { mode: 'branch', baseRef: base, full: true }).then(data => {
      if (current) setComparison({ key: comparisonKey, diff: data });
    }).catch(reason => {
      if (current) setComparison({ key: comparisonKey, error: reason instanceof Error ? reason.message : String(reason) });
    });
    return () => { current = false; };
  }, [mode, comparisonKey]);

  useEffect(() => {
    let current = true;
    if (path && snapshot && mode !== 'branch' && !untrackedDirectory) {
      void read<DiffResult>('diff', { filePath: path, mode: diffMode, full: true }).then(data => {
        if (current) setResponse({ key, diff: data });
      }).catch(reason => {
        if (current) setResponse({ key, error: reason instanceof Error ? reason.message : String(reason) });
      });
    }
    return () => { current = false; };
  }, [key]);

  const operation = snapshot?.operation;
  const canControl = operation?.isMerge || operation?.isRebase || operation?.isCherryPick || operation?.isRevert;
  const stageable = fileStatus && workingFiles?.includes(fileStatus);
  const unstageable = fileStatus && stagedFiles?.includes(fileStatus);
  const modeLabels = {
    working: workingCount ? `工作区 (${workingCount})` : '工作区',
    staged: stagedCount ? `已暂存 (${stagedCount})` : '已暂存',
    branch: '对比 Base',
  };
  let emptyMessage = '没有文件改动';
  if (mode === 'working' && stagedCount > 0) {
    emptyMessage = `工作区无未暂存改动（已暂存 ${stagedCount} 个文件）`;
  } else if (mode === 'staged' && workingCount > 0) {
    emptyMessage = `暂存区为空（工作区有 ${workingCount} 个改动）`;
  }

  return <>
    {!!status?.conflicted.length && <Conflicts status={status} props={props} />}
    {canControl && <div class="actions">
      <span class="muted">{operation.active}</span>
      <button disabled={busy || Boolean(status?.conflicted.length)}
        onClick={() => run('controlOp', { action: 'continue' })}>继续</button>
      <button disabled={busy} onClick={() => run('controlOp', { action: 'abort' })}>中止</button>
    </div>}
    <div class="actions diff-modes" aria-label="Diff 范围">
      {diffModes.map(value => <button key={value} aria-pressed={mode === value} onClick={() => {
        setManualMode(true);
        setMode(value);
      }}>{modeLabels[value]}</button>)}
      {mode === 'branch' && base && <span class="muted ellipsis" title={base}>{base}</span>}
    </div>
    {mode === 'branch' && compared?.diff?.truncated && <p class="muted">对比文件列表已截断。</p>}
    <div class="diff-layout">
      <ul class="diff-files">
        {files?.map(item => <li key={item.path}>
          <button class="path ellipsis" title={item.path} aria-pressed={item.path === path}
            onClick={() => setSelected(item.path)}>{'xy' in item && <span class="file-code">{item.xy} </span>}{item.path}</button>
        </li>)}
        {files && !files.length && <li class="muted">{emptyMessage}</li>}
      </ul>
      <div class="diff-content" aria-live="polite">
        {!untrackedDirectory && mode !== 'branch' && fileStatus && !fileStatus.conflicted && <div class="actions file-actions" aria-label="整个文件">
          {stageable && <button disabled={busy} onClick={() => run('stage', {
            paths: fileStatus.worktreeStatus === 'R' && fileStatus.origPath ? [fileStatus.origPath, path] : [path],
          })}>Stage 文件</button>}
          {unstageable && <button disabled={busy} onClick={() => run('unstage', {
            paths: fileStatus.indexStatus === 'R' && fileStatus.origPath ? [fileStatus.origPath, path] : [path],
          })}>Unstage 文件</button>}
          {stageable && <button disabled={busy} onClick={() => run('discard', {
            paths: fileStatus.worktreeStatus === 'R' && fileStatus.origPath ? [fileStatus.origPath, path] : [path],
            includeUntracked: fileStatus.xy === '??',
          })}>Discard 工作区改动</button>}
        </div>}
        {untrackedDirectory ? <p class="muted">嵌套目录或子仓库请在终端处理</p> :
          error || (mode === 'branch' && compared?.error) ? <p role="alert">{error || compared?.error}</p> :
          (mode === 'branch' ? !compared : path && !diff) ? <p>正在加载 Diff…</p> :
          displayedFiles?.length ? displayedFiles.map(item =>
            <FileDiff key={item.path} file={item} hunkPath={path} mode={mode} untracked={untracked} props={props}
              truncated={truncated} conflicted={Boolean(fileStatus?.conflicted)} />) :
            path && <p>没有可显示的 Diff</p>}
      </div>
    </div>
  </>;
}

function FileDiff({ file, hunkPath, mode, untracked, props, conflicted, truncated }: {
  file: DiffFile; hunkPath: string; mode: DiffMode; untracked: boolean; props: SurfaceProps; conflicted: boolean; truncated: boolean;
}) {
  return <article class="diff-file">
    <header><code>{file.path}</code><DiffCounts additions={file.additions} deletions={file.deletions} /></header>
    {file.binary && <p>二进制文件</p>}
    {(file.truncated || truncated) && <p>Diff 已截断</p>}
    {file.hunks.map((hunk: Hunk) => {
      const expectedHunkId = hunk.expectedHunkId ?? hunk.hunkId ?? hunk.id;
      const action = mode === 'working' ? 'stage' : 'unstage';
      const editable = mode !== 'branch' && !conflicted && !untracked;
      const disabled = props.busy || !expectedHunkId || file.truncated || truncated;
      const apply = (kind: string) => props.run('hunk', {
        filePath: hunkPath, mode, hunkIndex: hunk.index, expectedHunkId, action: kind,
      });
      return <section key={expectedHunkId ?? hunk.index} class="hunk">
        <div class="hunk-heading">
          <code>{hunk.header}</code>
          {editable && <div class="actions">
            <button disabled={disabled} onClick={() => apply(action)}>
              {mode === 'working' ? 'Stage' : 'Unstage'}</button>
            {mode === 'working' && <button disabled={disabled}
              onClick={() => apply('discard')}>Discard</button>}
          </div>}
        </div>
        <div class="diff-lines" tabIndex={0} aria-label="变更行">
          {hunk.lines.map((line, index) => <div key={index} class={`line line-${line.type}`}>
            <span>{line.oldNum ?? ''}</span><span>{line.newNum ?? ''}</span><code>{line.raw}</code>
          </div>)}
        </div>
        {!expectedHunkId && editable && <p class="muted">后端未提供 Hunk ID，无法应用此片段。</p>}
      </section>;
    })}
  </article>;
}

function Conflicts({ status, props }: { status: GitStatusSummary; props: SurfaceProps }) {
  return <section class="conflicts" aria-label="解决冲突">
    <h3>冲突待解决</h3>
    {status.conflicted.map(file => <div class="file-row" key={file.path}>
      <code class="ellipsis" title={file.path}>{file.path}</code>
      {(['ours', 'theirs'] as const).map(side => <button key={side} disabled={props.busy}
        onClick={() => props.run('resolveConflict', { filePath: file.path, side })}>
        {side === 'ours' ? '保留 Ours' : '保留 Theirs'}</button>)}
    </div>)}
  </section>;
}

function externalUrl(value: string) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : undefined;
  } catch {
    return undefined;
  }
}

function PullRequests({ props }: { props: SurfaceProps }) {
  const { forge, busy, snapshot, refreshForge, ship } = props;
  const createUrl = externalUrl(props.createPrUrl ?? forge?.createPrUrl ?? '');
  const current = forge?.currentPr;
  const listed = forge?.openPrs.filter(pr => pr.number !== current?.number) ?? [];
  const prs = current ? [current, ...listed] : listed;
  return <>
    <div class="actions">
      <button class="primary" disabled={!snapshot || busy} onClick={() => ship('commit_push_pr')}><PullRequestIcon />创建 PR</button>
      <button disabled={!snapshot} onClick={refreshForge}><RefreshIcon />刷新 PR 与 CI</button>
      {createUrl && <a href={createUrl} target="_blank" rel="noreferrer">在浏览器创建 PR</a>}
    </div>
    {forge?.error && <p class="notice" role="status">{forge.error}</p>}
    {!prs.length && <p class="muted">{forge ? '没有打开的 PR' : '尚未加载 PR 与 CI'}</p>}
    <ul class="pr-list">{prs.map(pr => {
      const url = externalUrl(pr.url);
      return <li key={pr.number}>
        <div class="file-row">
          <span class="badge">#{pr.number}</span>
          {url ? <a href={url} target="_blank" rel="noreferrer">{pr.title}</a> : <span>{pr.title}</span>}
          {pr.number === current?.number && <span class="muted">当前分支</span>}
        </div>
        <small>{pr.headBranch} → {pr.baseBranch} · {pr.checks.pass}/{pr.checks.total} 通过
          {pr.checks.fail ? ` · ${pr.checks.fail} 失败` : ''}
          {pr.checks.state === 'none' ? ' · 无检查' : ''}
          {pr.checks.pending ? ` · ${pr.checks.pending} 等待中` : ''}</small>
      </li>;
    })}</ul>
  </>;
}

const laneX = (lane: number) => 10 + lane * 12;
const laneColor = (color: number) => color % 2 ? 'var(--muted)' : 'var(--ink)';

function Graph({ commits }: { commits: CommitGraphItem[] }) {
  const width = Math.max(32, ...commits.map(commit => laneX(commit.maxLane) + 8));
  return <ol class="commit-graph">
    {commits.map(commit => <li key={commit.hash}>
      <svg width={width} height="30" viewBox={`0 0 ${width} 30`} aria-hidden="true">
        {commit.edges.map((edge, index) => {
          const startY = edge.kind === 'out' ? 15 : 0;
          const endY = edge.kind === 'in' ? 15 : 30;
          const from = laneX(edge.fromLane);
          const to = laneX(edge.toLane);
          const mid = (startY + endY) / 2;
          return <path key={index} d={`M ${from} ${startY} C ${from} ${mid}, ${to} ${mid}, ${to} ${endY}`}
            fill="none" stroke={laneColor(edge.color)} stroke-width="1.6" />;
        })}
        <circle cx={laneX(commit.lane)} cy="15" r="3.5" fill={laneColor(commit.color)} />
      </svg>
      <code>{commit.shortHash}</code>
      <span class="ellipsis" title={commit.subject}>{commit.subject}</span>
      {commit.refs.map(ref => <span key={`${ref.kind}:${ref.label}`} class="badge ellipsis" title={ref.label}>{ref.label}</span>)}
    </li>)}
  </ol>;
}

function History({ props }: { props: SurfaceProps }) {
  const { snapshot, busy, run } = props;
  if (!snapshot) return null;

  return <>
    <div class="actions">
      <button disabled={busy} onClick={() => run('fetch')}><RefreshIcon />获取远端 (Fetch)</button>
      <button disabled={busy} onClick={() => run('pull')}><RefreshIcon />拉取更新 (Pull)</button>
    </div>
    <section class="history-section" aria-label="快照">
      <div class="file-row"><h3>快照</h3>
        <button disabled={busy} onClick={() => run('createCheckpoint')}><SnapshotIcon />创建快照</button>
      </div>
      <ul class="checkpoint-list">{snapshot.checkpoints.map(checkpoint =>
        <li class="history-item" key={checkpoint.id}>
          <span><code>{checkpoint.shortHash}</code> {checkpoint.subject || checkpoint.id}</span>
          <div class="actions">
            <button disabled={busy} onClick={() => run('restoreCheckpoint', { id: checkpoint.id })}>恢复</button>
            <button disabled={busy} onClick={() => run('deleteCheckpoint', { id: checkpoint.id })}>删除快照</button>
          </div>
        </li>)}</ul>
    </section>
    <section class="history-section" aria-label="Stash">
      <div class="file-row"><h3>Stash</h3>
        <button disabled={busy || !snapshot.status.counts.total} onClick={() => run('stash', { action: 'push' })}>
          保存改动 (Push)
        </button>
      </div>
      <ul class="checkpoint-list">{snapshot.stashes?.map(stash => <li class="history-item" key={stash.ref}>
        <span><code>{stash.ref}</code> {stash.message}</span>
        <div class="actions">
          {(['pop', 'apply', 'drop'] as const).map(action => <button key={action} disabled={busy}
            onClick={() => run('stash', { action, ref: stash.ref })}>{action}</button>)}
        </div>
      </li>)}</ul>
    </section>
    <Graph commits={snapshot.commits} />
  </>;
}

export function NativeDrawer({ props, selection, close }: {
  props: SurfaceProps; selection: DrawerSelection; close: () => void;
}) {
  const { snapshot, busy, run, resume, focusWorktree } = props;
  const heading = useRef<HTMLHeadingElement>(null);
  const selectedWorktree = useRef<HTMLElement>(null);
  const hasSelectedWorktree = snapshot?.worktrees.some(tree => tree.path === props.selectedWorktree);
  useLayoutEffect(() => { heading.current?.focus(); }, []);
  useLayoutEffect(() => {
    if (selection.tab === 'branches') selectedWorktree.current?.focus();
  }, [selection.tab, props.selectedWorktree, hasSelectedWorktree]);

  return <aside class="drawer" role="dialog" aria-label="Git 工作台">
    <header class="drawer-header">
      <div class="drawer-title">
        <h2 ref={heading} tabIndex={-1}>Git 工作台</h2>
        {snapshot && <span class="ellipsis muted" title={snapshot.repoRoot}>{snapshot.repoName} / {snapshot.status.head}</span>}
      </div>
      <button class="icon" title="关闭工作台" aria-label="关闭工作台" onClick={close}><CloseIcon /></button>
    </header>
    <nav class="drawer-tabs" aria-label="工作台视图">
      {(Object.keys(drawerTabs) as DrawerTab[]).map(tab => <button key={tab} aria-current={selection.tab === tab ? 'page' : undefined}
        onClick={() => props.openDrawer(tab)}>{drawerTabs[tab]}</button>)}
    </nav>
    <section class="drawer-body">
      <Feedback props={props} surface="drawer" />
      {resume && <div class="notice" role="status">
        {resume}
        {props.resumeShip && <div class="actions">
          <button type="button" disabled={busy} onClick={props.resumeShip}>继续上次 Ship</button>
        </div>}
      </div>}
      {!snapshot && <p class="muted">等待绑定会话仓库…</p>}
      {selection.tab === 'changes' && snapshot && <>
        <ShipActions props={props} fullDraft />
        <Changes key={selection.version} props={props} selection={selection} />
      </>}
      {selection.tab === 'branches' && snapshot && <>
        <BranchActions key={snapshot.repoRoot} props={props} manage />
        <div class="file-row"><h3>Worktree</h3>
          <button disabled={busy} onClick={() => run('pruneWorktrees')}>清理失效 Worktree</button>
        </div>
        {snapshot.worktrees.map(worktree => <section class="worktree" key={worktree.path}
          tabIndex={-1} ref={props.selectedWorktree === worktree.path ? selectedWorktree : undefined}
          data-selected={props.selectedWorktree === worktree.path ? '' : undefined}>
          <strong>{worktree.branch || worktree.name} {snapshot.repoRoot === worktree.path ? '· 当前仓库' :
            props.selectedWorktree === worktree.path ? '· 已选中' : ''}</strong>
          <WorktreePath path={worktree.path}
            focus={props.canFocusWorktree(worktree.path) ? focusWorktree : undefined} />
          {!worktree.isMain && worktree.path !== snapshot.repoRoot && !worktree.prunable && <div class="actions">
            <button disabled={busy || worktree.locked} onClick={() => run('removeWorktree', { worktreePath: worktree.path })}>
              移除 Worktree
            </button>
          </div>}
        </section>)}
        {props.canReturnToBoundRepo && <button disabled={busy} onClick={props.returnToBoundRepo}>返回会话仓库</button>}
      </>}
      {selection.tab === 'pr' && <PullRequests props={props} />}
      {selection.tab === 'history' && <History props={props} />}
    </section>
  </aside>;
}
