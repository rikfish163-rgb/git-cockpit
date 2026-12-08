import { createHash } from 'node:crypto';

const DEFAULT_MAX_BYTES = 256 * 1024;
const DEFAULT_MAX_LINES = 4000;

const GIT_QUOTED_PATH = /^"(?:[^"\\]|\\.)*"/;
const GIT_PATH_ESCAPES = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };

const LOCK_OR_GENERATED_RE = /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|poetry\.lock|Gemfile\.lock|composer\.lock|go\.sum|Pipfile\.lock|uv\.lock|.*\.min\.(?:js|css)|.*\.map|.*\.pb\.(?:go|ts|js))$/i;

function fingerprint(diff) {
  const files = diff.files.map((file) => {
    const ids = file.hunks.map((hunk) => {
      const raw = hunk.lines.map((line) => line.raw).join('\n');
      hunk.hunkId = createHash('sha256')
        .update(`${file.path}\0${hunk.header}\0${raw}`).digest('hex').slice(0, 16);
      return hunk.hunkId;
    });
    return [file.path, file.additions, file.deletions, ids];
  });
  diff.diffFingerprint = createHash('sha256').update(JSON.stringify(files)).digest('hex').slice(0, 16);
  return diff;
}

export function isCollapsedByDefault(filePath, byteLength = 0) {
  if (!filePath) return false;
  if (LOCK_OR_GENERATED_RE.test(filePath)) return true;
  if (filePath.toLowerCase().endsWith('.svg') && byteLength > 48 * 1024) return true;
  return false;
}

/**
 * Parse unified diff output (single-file or multi-file) into structured hunks.
 */
export function parseUnifiedDiff(raw, opts = {}) {
  const {
    maxBytes = DEFAULT_MAX_BYTES,
    maxLines = DEFAULT_MAX_LINES,
    hardMaxLines = Infinity,
    full = false,
  } = opts;

  if (!raw || !raw.trim()) {
    return fingerprint({ files: [], totalAdditions: 0, totalDeletions: 0, truncated: false });
  }

  let input = raw;
  let truncated = false;
  if (!full && Buffer.byteLength(input, 'utf8') > maxBytes) {
    input = Buffer.from(input).subarray(0, maxBytes).toString('utf8');
    const lastNl = input.lastIndexOf('\n');
    if (lastNl > 0) input = input.slice(0, lastNl);
    truncated = true;
  }

  const lines = input.split('\n');
  if (lines.at(-1) === '') lines.pop();
  let totalLinesSeen = 0;
  const lineLimit = full ? hardMaxLines : Math.min(maxLines, hardMaxLines);
  const files = [];
  let currentFile = null;
  let currentHunk = null;
  let oldLine = 0;
  let newLine = 0;

  const finalizeFile = () => {
    if (!currentFile) return;
    currentFile.collapsedByDefault = isCollapsedByDefault(currentFile.path, currentFile.rawBytes);
    files.push(currentFile);
    currentFile = null;
    currentHunk = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.startsWith('diff --git ')) {
      finalizeFile();
      const parsedPaths = parseDiffGitHeader(line);
      currentFile = {
        path: parsedPaths.newPath,
        oldPath: parsedPaths.oldPath,
        status: 'M',
        binary: false,
        truncated: false,
        additions: 0,
        deletions: 0,
        rawBytes: line.length,
        headers: [line],
        hunks: [],
        collapsedByDefault: false,
      };
      continue;
    }

    if (!currentFile) {
      // Fallback for raw `diff -u` without `diff --git`
      if (line.startsWith('--- ')) {
        currentFile = {
          path: stripDiffPrefix(line.slice(4)),
          oldPath: stripDiffPrefix(line.slice(4)),
          status: 'M',
          binary: false,
          truncated: false,
          additions: 0,
          deletions: 0,
          rawBytes: line.length,
          headers: [line],
          hunks: [],
          collapsedByDefault: false,
        };
      }
      continue;
    }

    currentFile.rawBytes += line.length + 1;

    if (!currentHunk) {
      if (line.startsWith('new file mode ')) {
        currentFile.status = 'A';
        currentFile.headers.push(line);
        continue;
      }
      if (line.startsWith('deleted file mode ')) {
        currentFile.status = 'D';
        currentFile.headers.push(line);
        continue;
      }
      if (line.startsWith('rename from ')) {
        currentFile.status = 'R';
        currentFile.oldPath = decodeGitPath(line.slice('rename from '.length));
        currentFile.headers.push(line);
        continue;
      }
      if (line.startsWith('rename to ')) {
        currentFile.status = 'R';
        currentFile.path = decodeGitPath(line.slice('rename to '.length));
        currentFile.headers.push(line);
        continue;
      }
      if (line.startsWith('Binary files ') || line === 'GIT binary patch') {
        currentFile.binary = true;
        currentFile.headers.push(line);
        continue;
      }
      if (line.startsWith('--- ')) {
        const p = stripDiffPrefix(line.slice(4));
        if (p !== '/dev/null') currentFile.oldPath = p;
        currentFile.headers.push(line);
        continue;
      }
      if (line.startsWith('+++ ')) {
        const p = stripDiffPrefix(line.slice(4));
        if (p !== '/dev/null') currentFile.path = p;
        currentFile.headers.push(line);
        continue;
      }
      if (
        line.startsWith('index ') ||
        line.startsWith('old mode ') ||
        line.startsWith('new mode ') ||
        line.startsWith('similarity index ') ||
        line.startsWith('dissimilarity index ') ||
        line.startsWith('copy from ') ||
        line.startsWith('copy to ')
      ) {
        currentFile.headers.push(line);
        continue;
      }
    }

    if (line.startsWith('@@ ')) {
      const m = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/);
      if (m) {
        oldLine = Number(m[1]);
        newLine = Number(m[3]);
        currentHunk = {
          index: currentFile.hunks.length,
          header: line,
          context: (m[5] || '').trim(),
          oldStart: oldLine,
          oldLines: m[2] === undefined ? 1 : Number(m[2]),
          newStart: newLine,
          newLines: m[4] === undefined ? 1 : Number(m[4]),
          lines: [],
        };
        currentFile.hunks.push(currentHunk);
        continue;
      }
    }

    if (currentHunk) {
      totalLinesSeen += 1;
      if (totalLinesSeen > lineLimit) {
        currentFile.truncated = true;
        truncated = true;
        break;
      }
      if (line.startsWith('+')) {
        currentFile.additions += 1;
        currentHunk.lines.push({
          type: 'add',
          oldNum: null,
          newNum: newLine++,
          text: line.slice(1),
          raw: line,
        });
      } else if (line.startsWith('-')) {
        currentFile.deletions += 1;
        currentHunk.lines.push({
          type: 'del',
          oldNum: oldLine++,
          newNum: null,
          text: line.slice(1),
          raw: line,
        });
      } else if (line.startsWith('\\')) {
        currentHunk.lines.push({
          type: 'meta',
          oldNum: null,
          newNum: null,
          text: line,
          raw: line,
        });
      } else {
        const text = line.startsWith(' ') ? line.slice(1) : line;
        currentHunk.lines.push({
          type: 'context',
          oldNum: oldLine++,
          newNum: newLine++,
          text,
          raw: line.startsWith(' ') ? line : ` ${line}`,
        });
      }
    }
  }

  finalizeFile();

  let totalAdditions = 0;
  let totalDeletions = 0;
  for (const f of files) {
    totalAdditions += f.additions;
    totalDeletions += f.deletions;
  }

  return fingerprint({ files, totalAdditions, totalDeletions, truncated });
}

function parseDiffGitHeader(line) {
  // Handle both unquoted `diff --git a/foo b/foo` and quoted paths
  const body = line.slice('diff --git '.length);
  const splitIdx = body.indexOf(' b/');
  if (body.startsWith('a/') && splitIdx !== -1) {
    return {
      oldPath: body.slice(2, splitIdx),
      newPath: body.slice(splitIdx + 3),
    };
  }
  const old = body.match(GIT_QUOTED_PATH)?.[0] || body.split(' ')[0] || '';
  const next = body.slice(old.length).trimStart();
  return { oldPath: stripDiffPrefix(old), newPath: stripDiffPrefix(next || old) };
}

function decodeGitPath(path) {
  const quoted = path.match(GIT_QUOTED_PATH)?.[0];
  if (!quoted) return path.split('\t', 1)[0];
  const parts = quoted.slice(1, -1).split(/\\([0-7]{3}|[abtnvfr"\\])/);
  return Buffer.concat(parts.map((part, index) => {
    if (index % 2 === 0) return Buffer.from(part);
    return Buffer.from([GIT_PATH_ESCAPES[part] ?? Number.parseInt(part, 8)]);
  })).toString('utf8');
}

function stripDiffPrefix(path) {
  const clean = decodeGitPath(path);
  return clean.startsWith('a/') || clean.startsWith('b/') ? clean.slice(2) : clean;
}

/**
 * Construct a valid minimal unified patch for a single hunk so `git apply`
 * can stage, unstage, or discard an individual hunk cleanly.
 */
export function buildHunkPatch(fileDiff, hunkIndex) {
  if (!fileDiff || fileDiff.binary) {
    throw new Error('Cannot build hunk patch for binary file');
  }
  const hunk = fileDiff.hunks?.[hunkIndex];
  if (!hunk) {
    throw new Error(`Hunk index ${hunkIndex} not found for ${fileDiff.path}`);
  }

  const oldPath = fileDiff.oldPath || fileDiff.path;
  const newPath = fileDiff.path;

  const headerLines = [];
  const hasFrom = fileDiff.headers?.some((h) => h.startsWith('--- '));
  const hasTo = fileDiff.headers?.some((h) => h.startsWith('+++ '));

  if (hasFrom && hasTo) {
    for (const h of fileDiff.headers) {
      if (
        h.startsWith('diff --git ') ||
        h.startsWith('--- ') ||
        h.startsWith('+++ ') ||
        h.startsWith('new file mode ') ||
        h.startsWith('deleted file mode ')
      ) {
        headerLines.push(h);
      }
    }
  } else {
    headerLines.push(`diff --git a/${oldPath} b/${newPath}`);
    headerLines.push(`--- ${fileDiff.status === 'A' ? '/dev/null' : `a/${oldPath}`}`);
    headerLines.push(`+++ ${fileDiff.status === 'D' ? '/dev/null' : `b/${newPath}`}`);
  }

  const bodyLines = hunk.lines.map((l) => l.raw);
  return [...headerLines, hunk.header, ...bodyLines, ''].join('\n');
}

/**
 * Build synthetic unified diff for an untracked file so the UI can preview
 * and stage new files seamlessly.
 */
export function buildUntrackedFileDiff(filePath, contentBuffer, opts = {}) {
  const {
    maxBytes = DEFAULT_MAX_BYTES, full = false, maxLines = DEFAULT_MAX_LINES, hardMaxLines = Infinity,
    size = contentBuffer.length, truncated: readTruncated = false,
  } = opts;
  const isBinary = detectBinaryBuffer(contentBuffer);
  if (isBinary) {
    return fingerprint({
      files: [
        {
          path: filePath,
          oldPath: filePath,
          status: 'A',
          binary: true,
          truncated: readTruncated,
          additions: 0,
          deletions: 0,
          rawBytes: size,
          headers: [`diff --git a/${filePath} b/${filePath}`, 'new file mode 100644'],
          hunks: [],
          collapsedByDefault: true,
        },
      ],
      totalAdditions: 0,
      totalDeletions: 0,
      truncated: readTruncated,
    });
  }

  let truncated = readTruncated;
  let sliceBuf = contentBuffer;
  if (!full && contentBuffer.length > maxBytes) {
    sliceBuf = contentBuffer.subarray(0, maxBytes);
    truncated = true;
  }
  const text = sliceBuf.toString('utf8');
  let rawLines = text === '' ? [] : text.split('\n');
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '' && text.endsWith('\n')) {
    rawLines.pop();
  }
  const lineLimit = full ? hardMaxLines : Math.min(maxLines, hardMaxLines);
  if (rawLines.length > lineLimit) {
    rawLines = rawLines.slice(0, lineLimit);
    truncated = true;
  }

  const lines = rawLines.map((line, idx) => ({
    type: 'add',
    oldNum: null,
    newNum: idx + 1,
    text: line,
    raw: `+${line}`,
  }));

  return fingerprint({
    files: [
      {
        path: filePath,
        oldPath: filePath,
        status: 'A',
        binary: false,
        truncated,
        additions: lines.length,
        deletions: 0,
        rawBytes: size,
        headers: [`diff --git a/${filePath} b/${filePath}`, 'new file mode 100644', '--- /dev/null', `+++ b/${filePath}`],
        hunks: lines.length
          ? [
              {
                index: 0,
                header: `@@ -0,0 +1,${lines.length} @@`,
                context: '',
                oldStart: 0,
                oldLines: 0,
                newStart: 1,
                newLines: lines.length,
                lines,
              },
            ]
          : [],
        collapsedByDefault: isCollapsedByDefault(filePath, size),
      },
    ],
    totalAdditions: lines.length,
    totalDeletions: 0,
    truncated,
  });
}

export function detectBinaryBuffer(buf) {
  const sampleLen = Math.min(buf.length, 8000);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export class DiffLruCache {
  constructor(limit = 128) {
    this.limit = limit;
    this.map = new Map();
  }

  get(key) {
    const val = this.map.get(key);
    if (!val) return null;
    this.map.delete(key);
    this.map.set(key, val);
    return val;
  }

  set(key, value) {
    this.map.delete(key);
    this.map.set(key, value);
    if (this.map.size > this.limit) {
      this.map.delete(this.map.keys().next().value);
    }
  }

  invalidatePrefix(prefix) {
    for (const k of this.map.keys()) {
      if (k.startsWith(prefix)) this.map.delete(k);
    }
  }
}
