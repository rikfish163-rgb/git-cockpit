export type DiffMode = 'working' | 'staged' | 'branch';

export function resolveDefaultDiffMode({ explicitMode, workingCount, stagedCount, hasBranchDiff }: {
  explicitMode?: DiffMode;
  workingCount: number;
  stagedCount: number;
  hasBranchDiff: boolean;
}): DiffMode {
  if (explicitMode !== undefined) return explicitMode;
  if (workingCount > 0) return 'working';
  if (stagedCount > 0) return 'staged';
  if (hasBranchDiff) return 'branch';
  return 'working';
}
