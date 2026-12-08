import type {
  CockpitSettings,
  CommandLogEntry,
  DiffResult,
  ForgeOverview,
  RepoEntry,
  RepoSnapshot,
  ShipResult,
} from './types';

export interface HostCapabilitiesInfo {
  mode: 'sidecar' | 'mcp' | 'standalone';
  surface: 'aux_pane' | 'global' | 'inline';
  canMessageAgent: boolean;
  canStartConversation: boolean;
  canOpenFile: boolean;
  canAttachContext: boolean;
  canOpenLinks: boolean;
  supportsSse: boolean;
}

export interface CockpitTransport {
  capabilities: HostCapabilitiesInfo;
  init(onInitialData: (data: {
    repos?: RepoEntry[];
    activeRepo?: string;
    snapshot?: RepoSnapshot | null;
    settings?: CockpitSettings;
    surface?: 'aux_pane' | 'global' | 'inline';
  }) => void): Promise<void>;
  getWorkspaceUris(): Promise<string[]>;
  onWorkspaceChange(cb: (uris: string[]) => void): () => void;
  subscribeRepoEvents(
    repo: string,
    handlers: {
      onSnapshot: (snap: RepoSnapshot) => void;
      onLog: (log: CommandLogEntry) => void;
      onState?: (connected: boolean) => void;
    }
  ): () => void;
  setTabTitle(title: string | null): void;
  openFileInHost(absPath: string): Promise<boolean>;
  attachToChat(payload: { uri: string; comment: string; selection?: string; pageTitle?: string }): Promise<boolean>;
  sendAgentMessage(message: string): Promise<boolean>;
  startAgentConversation(message: string, title?: string): Promise<boolean>;
  openExternalUrl(url: string): Promise<void>;

  discoverRepos(workspaceUris: string[]): Promise<{ repos: RepoEntry[]; settings: CockpitSettings }>;
  addRepo(path: string): Promise<{ ok: boolean; repoRoot: string; settings: CockpitSettings }>;
  togglePinRepo(repo: string): Promise<{ ok: boolean; settings: CockpitSettings }>;
  updateSettings(patch: Partial<CockpitSettings>): Promise<CockpitSettings>;
  getSnapshot(repo: string, opts?: { etag?: string; force?: boolean }): Promise<RepoSnapshot | { unchanged: true; etag: string }>;
  getForge(repo: string, branch: string, force?: boolean): Promise<ForgeOverview>;
  getDiff(params: { repo: string; mode: string; filePath?: string; commitHash?: string; baseRef?: string; full?: boolean }): Promise<DiffResult>;
  getLogs(repo: string): Promise<{ logs: CommandLogEntry[] }>;
  getDraft(repo: string, preferredLang?: string): Promise<{ title: string; body: string; prTitle: string; prBody: string }>;
  mutate(endpoint: string, actionName: string, body: Record<string, unknown>): Promise<Record<string, unknown>>;
}

export function toFileUri(absPath: string): string {
  const normalized = absPath.replace(/\\/g, '/');
  if (normalized.startsWith('/')) return `file://${encodeURI(normalized)}`;
  return `file:///${encodeURI(normalized)}`;
}

export type { ShipResult };
