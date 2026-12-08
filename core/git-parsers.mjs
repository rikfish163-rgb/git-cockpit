export const FIELD_SEP = '\x1f';
export const RECORD_SEP = '\x1e';

/**
 * Parse `git status --porcelain=v2 --branch -z --untracked-files=normal`.
 * Handles Unicode/spaces, staged+unstaged dual entries, renames (2 NUL tokens),
 * conflicts (`u`), untracked (`?`), and unborn/detached HEAD states.
 */
export function parseStatusV2Z(raw) {
  const result = {
    oid: '',
    head: '',
    detached: false,
    unborn: false,
    upstream: '',
    ahead: 0,
    behind: 0,
    staged: [],
    unstaged: [],
    untracked: [],
    conflicted: [],
    files: [],
    counts: {
      staged: 0,
      unstaged: 0,
      untracked: 0,
      conflicted: 0,
      total: 0,
    },
  };

  if (!raw) return result;
  const tokens = raw.split('\0');
  const seenFiles = new Set();

  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry) continue;

    if (entry.startsWith('# ')) {
      const rest = entry.slice(2);
      if (rest.startsWith('branch.oid ')) {
        const oid = rest.slice('branch.oid '.length).trim();
        result.oid = oid === '(initial)' ? '' : oid;
        if (oid === '(initial)') result.unborn = true;
      } else if (rest.startsWith('branch.head ')) {
        const head = rest.slice('branch.head '.length).trim();
        if (head === '(detached)') {
          result.detached = true;
          result.head = '';
        } else {
          result.head = head;
        }
      } else if (rest.startsWith('branch.upstream ')) {
        result.upstream = rest.slice('branch.upstream '.length).trim();
      } else if (rest.startsWith('branch.ab ')) {
        const ab = rest.slice('branch.ab '.length).trim();
        const m = ab.match(/\+(\d+)\s+-(\d+)/);
        if (m) {
          result.ahead = Number(m[1]);
          result.behind = Number(m[2]);
        }
      }
      continue;
    }

    const type = entry[0];

    if (type === '1') {
      // 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
      const parts = splitN(entry, ' ', 8);
      if (parts.length < 9) continue;
      const xy = parts[1];
      const sub = parts[2];
      const path = parts[8];
      const indexStatus = xy[0] || '.';
      const worktreeStatus = xy[1] || '.';
      const isSubmodule = sub.startsWith('S');

      if (indexStatus !== '.') {
        result.staged.push({ path, status: indexStatus, xy, isSubmodule });
      }
      if (worktreeStatus !== '.') {
        result.unstaged.push({ path, status: worktreeStatus, xy, isSubmodule });
      }
      if (!seenFiles.has(path)) {
        seenFiles.add(path);
        result.files.push({ path, indexStatus, worktreeStatus, xy, isSubmodule });
      }
    } else if (type === '2') {
      // 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path>\0<origPath>\0
      const parts = splitN(entry, ' ', 9);
      if (parts.length < 10) continue;
      const xy = parts[1];
      const sub = parts[2];
      const score = parts[8];
      const path = parts[9];
      const origPath = tokens[i + 1] || '';
      i += 1; // consume origPath token
      const indexStatus = xy[0] || '.';
      const worktreeStatus = xy[1] || '.';
      const isSubmodule = sub.startsWith('S');

      if (indexStatus !== '.') {
        result.staged.push({ path, origPath, score, status: indexStatus, xy, isSubmodule });
      }
      if (worktreeStatus !== '.') {
        result.unstaged.push({ path, origPath, score, status: worktreeStatus, xy, isSubmodule });
      }
      if (!seenFiles.has(path)) {
        seenFiles.add(path);
        result.files.push({ path, origPath, score, indexStatus, worktreeStatus, xy, isSubmodule });
      }
    } else if (type === 'u') {
      // u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
      const parts = splitN(entry, ' ', 10);
      if (parts.length < 11) continue;
      const xy = parts[1];
      const path = parts[10];
      result.conflicted.push({ path, status: 'U', xy });
      if (!seenFiles.has(path)) {
        seenFiles.add(path);
        result.files.push({ path, indexStatus: xy[0] || 'U', worktreeStatus: xy[1] || 'U', xy, conflicted: true });
      }
    } else if (type === '?') {
      const path = entry.slice(2);
      result.untracked.push({ path, status: '?', xy: '??' });
      if (!seenFiles.has(path)) {
        seenFiles.add(path);
        result.files.push({ path, indexStatus: '?', worktreeStatus: '?', xy: '??' });
      }
    }
  }

  result.counts = {
    staged: result.staged.length,
    unstaged: result.unstaged.length,
    untracked: result.untracked.length,
    conflicted: result.conflicted.length,
    total: result.files.length,
  };
  return result;
}

function splitN(str, sep, maxSplits) {
  const out = [];
  let start = 0;
  for (let i = 0; i < maxSplits; i++) {
    const idx = str.indexOf(sep, start);
    if (idx === -1) break;
    out.push(str.slice(start, idx));
    start = idx + sep.length;
  }
  out.push(str.slice(start));
  return out;
}

/**
 * Parse `git for-each-ref` output formatted with FIELD_SEP / RECORD_SEP.
 */
export function parseRefs(raw) {
  const local = [];
  const remote = [];
  const tags = [];
  const checkpoints = [];

  if (!raw) return { local, remote, tags, checkpoints };

  const records = raw.split(RECORD_SEP);
  for (const rec of records) {
    const trimmed = rec.replace(/^[\r\n]+/, '');
    if (!trimmed) continue;
    const fields = trimmed.split(FIELD_SEP);
    if (fields.length < 9) continue;

    const [
      fullRef,
      shortName,
      shortHash,
      upstream,
      track,
      headMark,
      tsStr,
      author,
      subject,
      worktreePath = '',
    ] = fields;

    const timestamp = Number(tsStr) ? Number(tsStr) * 1000 : 0;
    const trackInfo = parseTrackInfo(track);

    if (fullRef.startsWith('refs/heads/')) {
      local.push({
        name: shortName,
        fullRef,
        shortHash,
        upstream: upstream || '',
        ahead: trackInfo.ahead,
        behind: trackInfo.behind,
        gone: trackInfo.gone,
        isCurrent: headMark === '*',
        timestamp,
        author: author || '',
        subject: subject || '',
        worktreePath: worktreePath || '',
      });
    } else if (fullRef.startsWith('refs/remotes/')) {
      if (shortName.endsWith('/HEAD') || fullRef.endsWith('/HEAD')) continue;
      const slashIdx = shortName.indexOf('/');
      const remoteName = slashIdx > 0 ? shortName.slice(0, slashIdx) : 'origin';
      const branchName = slashIdx > 0 ? shortName.slice(slashIdx + 1) : shortName;
      remote.push({
        name: shortName,
        remote: remoteName,
        branch: branchName,
        fullRef,
        shortHash,
        timestamp,
        author: author || '',
        subject: subject || '',
      });
    } else if (fullRef.startsWith('refs/tags/')) {
      tags.push({
        name: shortName,
        fullRef,
        shortHash,
        timestamp,
        subject: subject || '',
      });
    } else if (fullRef.startsWith('refs/cockpit/checkpoints/')) {
      checkpoints.push({
        id: fullRef.slice('refs/cockpit/checkpoints/'.length),
        fullRef,
        shortHash,
        timestamp,
        subject: subject || '',
      });
    }
  }

  return { local, remote, tags, checkpoints };
}

function parseTrackInfo(track) {
  const out = { ahead: 0, behind: 0, gone: false };
  if (!track) return out;
  if (track.includes('gone')) out.gone = true;
  const aheadMatch = track.match(/ahead\s+(\d+)/);
  const behindMatch = track.match(/behind\s+(\d+)/);
  if (aheadMatch) out.ahead = Number(aheadMatch[1]);
  if (behindMatch) out.behind = Number(behindMatch[1]);
  return out;
}

/**
 * Parse `git worktree list --porcelain` (both standard newline and `-z` modes).
 */
export function parseWorktrees(raw, nulDelimited = false) {
  if (!raw) return [];
  const items = [];
  let current = null;

  const lines = nulDelimited ? raw.split('\0') : raw.split(/\r?\n/);

  const pushCurrent = () => {
    if (current && current.path) {
      items.push(current);
    }
    current = null;
  };

  for (const line of lines) {
    if (line === '') {
      pushCurrent();
      continue;
    }
    if (line.startsWith('worktree ')) {
      pushCurrent();
      current = {
        path: line.slice('worktree '.length),
        head: '',
        branch: '',
        branchRef: '',
        detached: false,
        bare: false,
        locked: false,
        lockReason: '',
        prunable: false,
        prunableReason: '',
        isMain: items.length === 0,
      };
    } else if (!current) {
      continue;
    } else if (line.startsWith('HEAD ')) {
      current.head = line.slice('HEAD '.length);
    } else if (line.startsWith('branch ')) {
      const ref = line.slice('branch '.length);
      current.branchRef = ref;
      current.branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
    } else if (line === 'detached') {
      current.detached = true;
    } else if (line === 'bare') {
      current.bare = true;
    } else if (line === 'locked' || line.startsWith('locked ')) {
      current.locked = true;
      current.lockReason = line.slice(6).trim();
    } else if (line === 'prunable' || line.startsWith('prunable ')) {
      current.prunable = true;
      current.prunableReason = line.slice(8).trim();
    }
  }
  pushCurrent();
  return items;
}

/**
 * Parse `git stash list --format=...` separated by FIELD_SEP / RECORD_SEP.
 */
export function parseStashes(raw) {
  if (!raw) return [];
  const out = [];
  for (const rec of raw.split(RECORD_SEP)) {
    const trimmed = rec.replace(/^[\r\n]+/, '');
    if (!trimmed) continue;
    const [ref, shortHash, tsStr, message] = trimmed.split(FIELD_SEP);
    if (!ref) continue;
    out.push({
      ref,
      shortHash: shortHash || '',
      timestamp: Number(tsStr) ? Number(tsStr) * 1000 : 0,
      message: message || '',
      isAutoStash: (message || '').includes('git-cockpit:auto:'),
    });
  }
  return out;
}

/**
 * Parse `git log --topo-order --parents` and compute compact SVG lane topology.
 * Each returned commit carries `{ lane, color, maxLane, edges }` for zero-cost UI rendering.
 */
export function parseCommitGraph(raw) {
  if (!raw) return [];
  const commits = [];

  for (const rec of raw.split(RECORD_SEP)) {
    const trimmed = rec.replace(/^[\r\n]+/, '');
    if (!trimmed) continue;
    const parts = trimmed.split(FIELD_SEP);
    if (parts.length < 7) continue;
    const [hash, shortHash, parentStr, tsStr, author, email, subject, deco = ''] = parts;
    const parents = parentStr ? parentStr.trim().split(/\s+/).filter(Boolean) : [];
    const refs = deco
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((label) => {
        const isHead = label.startsWith('HEAD -> ');
        const clean = isHead ? label.slice('HEAD -> '.length) : label;
        let kind = 'branch';
        if (label === 'HEAD') kind = 'head';
        else if (isHead) kind = 'current';
        else if (clean.startsWith('tag: ')) kind = 'tag';
        else if (clean.includes('/')) kind = 'remote';
        return {
          label: clean.startsWith('tag: ') ? clean.slice(5) : clean,
          kind,
          isHead,
        };
      });

    commits.push({
      hash,
      shortHash,
      parents,
      timestamp: Number(tsStr) ? Number(tsStr) * 1000 : 0,
      author: author || '',
      email: email || '',
      subject: subject || '',
      refs,
    });
  }

  // Deterministic lane router
  const activeLanes = []; // Array<{ hash: string, color: number } | null>
  let nextColor = 0;

  const findFreeLane = () => {
    const idx = activeLanes.findIndex((slot) => slot === null);
    if (idx !== -1) return idx;
    activeLanes.push(null);
    return activeLanes.length - 1;
  };

  for (const commit of commits) {
    // Find all lanes pointing to this commit
    const matchingIndices = [];
    for (let i = 0; i < activeLanes.length; i++) {
      if (activeLanes[i] && activeLanes[i].hash === commit.hash) {
        matchingIndices.push(i);
      }
    }

    let lane;
    let color;
    if (matchingIndices.length > 0) {
      lane = matchingIndices[0];
      color = activeLanes[lane].color;
    } else {
      lane = findFreeLane();
      color = nextColor++ % 8;
      activeLanes[lane] = { hash: commit.hash, color };
    }

    const edges = [];

    // Incoming merge-collapse from duplicate lanes targeting this commit
    for (let m = 1; m < matchingIndices.length; m++) {
      const dupIdx = matchingIndices[m];
      edges.push({
        kind: 'in',
        fromLane: dupIdx,
        toLane: lane,
        color: activeLanes[dupIdx].color,
      });
      activeLanes[dupIdx] = null;
    }

    // Pass-through rails for all other active lanes
    for (let i = 0; i < activeLanes.length; i++) {
      if (i !== lane && activeLanes[i] !== null) {
        edges.push({
          kind: 'pass',
          fromLane: i,
          toLane: i,
          color: activeLanes[i].color,
        });
      }
    }

    // Outgoing edges to parents
    if (commit.parents.length === 0) {
      activeLanes[lane] = null;
    } else {
      const firstParent = commit.parents[0];
      const existingFirst = activeLanes.findIndex((slot, idx) => idx !== lane && slot && slot.hash === firstParent);
      if (existingFirst !== -1) {
        edges.push({
          kind: 'out',
          fromLane: lane,
          toLane: existingFirst,
          color,
        });
        activeLanes[lane] = null;
      } else {
        activeLanes[lane] = { hash: firstParent, color };
        edges.push({
          kind: 'out',
          fromLane: lane,
          toLane: lane,
          color,
        });
      }

      for (let p = 1; p < commit.parents.length; p++) {
        const parentHash = commit.parents[p];
        let targetLane = activeLanes.findIndex((slot) => slot && slot.hash === parentHash);
        let branchColor;
        if (targetLane === -1) {
          targetLane = findFreeLane();
          branchColor = nextColor++ % 8;
          activeLanes[targetLane] = { hash: parentHash, color: branchColor };
        } else {
          branchColor = activeLanes[targetLane].color;
        }
        edges.push({
          kind: 'out',
          fromLane: lane,
          toLane: targetLane,
          color: branchColor,
        });
      }
    }

    while (activeLanes.length > 0 && activeLanes[activeLanes.length - 1] === null) {
      activeLanes.pop();
    }

    let maxLane = Math.max(lane, activeLanes.length - 1, 0);
    for (const e of edges) {
      if (e.fromLane > maxLane) maxLane = e.fromLane;
      if (e.toLane > maxLane) maxLane = e.toLane;
    }

    commit.lane = lane;
    commit.color = color;
    commit.maxLane = maxLane;
    commit.edges = edges;
  }

  return commits;
}
