import { useState } from 'preact/hooks';
import type { ShipMode, SurfaceProps } from './entry';
import { BranchActions, Feedback, ShipActions, WorktreePath } from './ComposerPill';
import { BranchIcon, ChevronDownIcon, CloudUploadIcon, FileDiffIcon, PullRequestIcon, RefreshIcon, SnapshotIcon } from './icons';

const numberFormat = new Intl.NumberFormat('en-US');

export function DiffCounts({ additions, deletions }: { additions: number; deletions: number }) {
  return <span class="diff-counts">
    <span class="additions">+{numberFormat.format(additions)}</span>
    <span class="deletions">-{numberFormat.format(deletions)}</span>
  </span>;
}

export function OverviewCard(props: SurfaceProps) {
  const { snapshot, forge, busy, openDrawer, run } = props;
  const [expanded, setExpanded] = useState<'branches' | 'ship'>();
  const [shipMode, setShipMode] = useState<ShipMode>('commit_push');
  if (!snapshot) return null;

  const { status, worktrees, diffStats } = snapshot;
  const branch = status.head || 'Detached HEAD';
  const compareRef = diffStats?.compareRef;
  const compareLabel = compareRef && compareRef !== 'HEAD' ? `对比 ${compareRef}` : '工作区';
  const pr = forge?.currentPr;
  const action = shipMode === 'commit_push_pr' ? '提交并创建 PR' : shipMode === 'commit' ? '提交' : '提交并推送';

  return <section class="overview" aria-label="Git 概览" onKeyDown={event => {
    if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229 || !expanded) return;
    event.preventDefault();
    event.currentTarget.querySelector<HTMLButtonElement>('[aria-expanded="true"].overview-row')?.focus();
    setExpanded(undefined);
  }}>
    <button class="overview-row" aria-expanded={expanded === 'branches'} aria-controls="overview-branches"
      onClick={() => setExpanded(expanded === 'branches' ? undefined : 'branches')}>
      <BranchIcon />
      <span class="ellipsis" title={branch}>{branch}</span>
      {worktrees.length > 1 && <span class="muted">· {worktrees.length} wt</span>}
      <span class="row-end"><ChevronDownIcon /></span>
    </button>
    <div id="overview-branches" hidden={expanded !== 'branches'}>
      {expanded === 'branches' && <div class="overview-menu">
        <BranchActions key={snapshot.repoRoot} props={props} />
        <ul class="overview-trees" aria-label="Worktree 列表">
          {worktrees.map(tree => <li key={tree.path}>
            <details>
              <summary title={tree.path}>{tree.branch || tree.name}{tree.path === snapshot.repoRoot ? ' · 当前' : ''}</summary>
              <WorktreePath path={tree.path} focus={props.canFocusWorktree(tree.path) ? props.focusWorktree : undefined} />
            </details>
          </li>)}
        </ul>
        {props.canReturnToBoundRepo && <button disabled={busy} onClick={props.returnToBoundRepo}>返回会话仓库</button>}
      </div>}
    </div>
    <button class="overview-row" aria-expanded={expanded === 'ship'} aria-controls="overview-ship"
      onClick={() => setExpanded(expanded === 'ship' ? undefined : 'ship')}>
      <CloudUploadIcon />
      <span class="ellipsis" title={action}>{action}</span>
      <span class="row-end">
        {pr && <span class="muted" title={pr.title}>#{pr.number}</span>}
        <ChevronDownIcon />
      </span>
    </button>
    <div id="overview-ship" hidden={expanded !== 'ship'}>
      {expanded === 'ship' && <div class="overview-menu">
        <ShipActions props={props} onMode={setShipMode} />
        <div class="actions">
          <button disabled={busy} onClick={() => run('pull')}><RefreshIcon />拉取更新 (Pull)</button>
          <button disabled={busy} onClick={() => run('fetch')}><RefreshIcon />获取远端 (Fetch)</button>
          <button disabled={busy} onClick={() => run('createCheckpoint')}><SnapshotIcon />保存快照</button>
          <button onClick={() => openDrawer('pr')}><PullRequestIcon />查看 PR 与 CI</button>
        </div>
      </div>}
    </div>
    <button class="overview-row" onClick={() => openDrawer('changes')}>
      <FileDiffIcon />
      <span>改动</span>
      <span class="ellipsis muted" title={compareLabel}>{compareLabel}</span>
      <span class="row-end">
        {status.counts.conflicted > 0 ? <span class="muted">{status.counts.conflicted} 个冲突</span> :
          diffStats && (diffStats.additions || diffStats.deletions || status.counts.total) ? <DiffCounts {...diffStats} /> :
          <span class="muted">{status.counts.total ? `${status.counts.total} 个文件` : '无改动'}</span>}
      </span>
    </button>
    <Feedback props={props} surface="overview" />
  </section>;
}
