export interface RepoEntry {
  path: string;
  name: string;
  commonGitDir?: string;
  isBare?: boolean;
  isWorktree?: boolean;
  inWorkspace?: boolean;
  pinned?: boolean;
}

export interface FileStatusItem {
  path: string;
  origPath?: string;
  score?: string;
  status: string;
  xy: string;
  isSubmodule?: boolean;
  markerCount?: number;
}

export interface GitStatusSummary {
  oid: string;
  head: string;
  detached: boolean;
  unborn: boolean;
  upstream: string;
  ahead: number;
  behind: number;
  staged: FileStatusItem[];
  unstaged: FileStatusItem[];
  untracked: FileStatusItem[];
  conflicted: FileStatusItem[];
  files: Array<{
    path: string;
    origPath?: string;
    indexStatus: string;
    worktreeStatus: string;
    xy: string;
    conflicted?: boolean;
  }>;
  counts: {
    staged: number;
    unstaged: number;
    untracked: number;
    conflicted: number;
    total: number;
  };
}

export interface LocalBranch {
  name: string;
  fullRef: string;
  shortHash: string;
  upstream: string;
  ahead: number;
  behind: number;
  gone: boolean;
  isCurrent: boolean;
  timestamp: number;
  author: string;
  subject: string;
  worktreePath: string;
}

export interface RemoteBranch {
  name: string;
  remote: string;
  branch: string;
  fullRef: string;
  shortHash: string;
  timestamp: number;
  author: string;
  subject: string;
}

export interface WorktreeItem {
  path: string;
  name: string;
  head: string;
  branch: string;
  branchRef: string;
  detached: boolean;
  bare: boolean;
  locked: boolean;
  lockReason: string;
  prunable: boolean;
  isMain: boolean;
  isCurrent: boolean;
}

export interface StashItem {
  ref: string;
  shortHash: string;
  timestamp: number;
  message: string;
  isAutoStash: boolean;
}

export interface CheckpointItem {
  id: string;
  fullRef: string;
  shortHash: string;
  timestamp: number;
  subject: string;
}

export interface CommitGraphItem {
  hash: string;
  shortHash: string;
  parents: string[];
  timestamp: number;
  author: string;
  email: string;
  subject: string;
  refs: Array<{ label: string; kind: string; isHead: boolean }>;
  lane: number;
  color: number;
  maxLane: number;
  edges: Array<{ kind: 'in' | 'pass' | 'out'; fromLane: number; toLane: number; color: number }>;
}

export interface RepoSnapshot {
  repoRoot: string;
  repoName: string;
  gitDir: string;
  commonGitDir: string;
  isBare: boolean;
  isShallow: boolean;
  isWorktree: boolean;
  gitVersion: string;
  defaultBranch: string;
  remote: RemoteInfo | null;
  remoteName: string;
  status: GitStatusSummary;
  diffStats?: { additions: number; deletions: number; compareRef: string };
  operation: {
    active: string | null;
    isMerge: boolean;
    isRebase: boolean;
    isCherryPick: boolean;
    isRevert: boolean;
    isBisect: boolean;
    hasIndexLock: boolean;
  };
  branches: {
    local: LocalBranch[];
    remote: RemoteBranch[];
  };
  tags: Array<{ name: string; shortHash: string; timestamp: number; subject: string }>;
  checkpoints: CheckpointItem[];
  worktrees: WorktreeItem[];
  stashes: StashItem[];
  commits: CommitGraphItem[];
  etag: string;
  snapshotMs: number;
  capturedAt: number;
  fromCache?: boolean;
}

export interface RemoteInfo {
  rawUrl: string;
  protocol: string;
  host: string;
  type: string;
  owner: string;
  repo: string;
  fullSlug: string;
  webBase: string;
}

export interface PullRequestItem {
  number: number;
  title: string;
  url: string;
  state: string;
  isDraft: boolean;
  headBranch: string;
  baseBranch: string;
  author: string;
  reviewDecision: string;
  mergeable: string;
  updatedAt: string;
  additions: number;
  deletions: number;
  checks: {
    total: number;
    pass: number;
    fail: number;
    pending: number;
    state: 'pass' | 'fail' | 'pending' | 'none';
  };
}

export interface ForgeOverview {
  repoRoot: string;
  remoteName: string;
  remote: RemoteInfo | null;
  defaultBranch: string;
  cli: { gh: boolean; glab: boolean };
  currentPr: PullRequestItem | null;
  openPrs: PullRequestItem[];
  createPrUrl: string;
  providerNote: string;
  error: string;
  fetchedAt: number;
}

export interface DiffLine {
  type: 'add' | 'del' | 'context' | 'meta';
  oldNum: number | null;
  newNum: number | null;
  text: string;
  raw: string;
}

export interface DiffHunk {
  index: number;
  hunkId?: string;
  header: string;
  context: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}

export interface DiffFile {
  path: string;
  oldPath: string;
  status: string;
  binary: boolean;
  truncated: boolean;
  additions: number;
  deletions: number;
  rawBytes: number;
  hunks: DiffHunk[];
  collapsedByDefault: boolean;
}

export interface DiffResult {
  files: DiffFile[];
  totalAdditions: number;
  totalDeletions: number;
  truncated: boolean;
  fromCache?: boolean;
}

export interface CockpitSettings {
  language: string;
  worktreeLocation: 'sibling' | 'inside' | 'global';
  worktreeSharedAssets: string[];
  worktreeAutoLinkNodeModules: boolean;
  protectedBranches: string[];
  shipDefaultMode: 'commit' | 'commit_push' | 'commit_push_pr';
  shipAutoStageAll: boolean;
  shipDraftPr: boolean;
  shipStripCoAuthor: boolean;
  shipAutoPullRebase: boolean;
  diffMode: 'unified' | 'split';
  autoFetchIntervalSec: number;
  pinnedRepos: string[];
  recentRepos: string[];
  customForges: Array<{ host: string; type: string; prUrlTemplate?: string }>;
}

export interface CommandLogEntry {
  id: number;
  ts: number;
  repoRoot?: string;
  cmd: string;
  ms: number;
  ok: boolean;
  exitCode: number;
  output: string;
}

export interface ShipResult {
  ok: boolean;
  mode: string;
  branch: string;
  steps: Array<Record<string, unknown>>;
  pr?: {
    created?: boolean;
    alreadyExists?: boolean;
    fallbackWebUrl?: boolean;
    url?: string;
    number?: number | null;
    title?: string;
    provider?: string;
    message?: string;
  } | null;
  snapshot?: RepoSnapshot | null;
}
