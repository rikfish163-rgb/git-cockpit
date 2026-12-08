import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync,
  readSync, realpathSync, unlinkSync, writeSync,
} from 'node:fs';
import { isAbsolute, join, parse, relative, resolve, sep, win32 } from 'node:path';

const WINDOWS = process.platform === 'win32';
const NOFOLLOW = constants.O_NOFOLLOW || 0;
const READ_FLAGS = constants.O_RDONLY | NOFOLLOW | (constants.O_NONBLOCK || 0);
const DIRECTORY_FLAGS = READ_FLAGS | (constants.O_DIRECTORY || 0);

function pathSegments(relPath) {
  if (typeof relPath !== 'string' || !relPath || relPath.includes('\0') ||
      isAbsolute(relPath) || win32.isAbsolute(relPath) || /^[a-z]:/i.test(relPath)) {
    throw new Error('Invalid relative file path');
  }
  const segments = relPath.split(WINDOWS ? /[\\/]/ : '/');
  if (segments.includes('..') || !segments.at(-1) || segments.at(-1) === '.') {
    throw new Error('Invalid relative file path');
  }
  const parts = segments.filter((part) => part && part !== '.');
  if (WINDOWS && parts.some((part) => /[:<>"|?*]|[. ]$/.test(part))) {
    throw new Error('Invalid relative file path');
  }
  return parts;
}

function directoryPath(fd) {
  const base = process.platform === 'linux' ? '/proc/self/fd' : '/dev/fd';
  const path = join(base, String(fd));
  try {
    if (lstatSync(`${path}/.`).isDirectory()) return path;
  } catch (err) {
    if (!['ENOENT', 'ENOTDIR'].includes(err.code)) throw err;
  }
  const error = new Error('Descriptor-relative directory access is unavailable');
  error.code = 'ENOSYS';
  throw error;
}

function requireDirectory(stat) {
  if (stat.isDirectory()) return;
  const error = new Error('Symbolic link or non-directory in file path');
  error.code = 'ENOTDIR';
  throw error;
}

function isWindowsCanonicalPath(path) {
  return relative(path, realpathSync.native(path)) === '';
}

function withDirectoryPath(root, parts, createParents, fn) {
  const anchor = parse(root).root;
  const rootParts = root.slice(anchor.length).split(sep).filter(Boolean);
  if (WINDOWS) {
    let path = anchor;
    let stat = lstatSync(path);
    requireDirectory(stat);
    for (const [index, part] of [...rootParts, ...parts].entries()) {
      path = join(path, part);
      if (createParents && index >= rootParts.length) {
        try { mkdirSync(path); } catch (err) { if (err.code !== 'EEXIST') throw err; }
      }
      stat = lstatSync(path);
      requireDirectory(stat);
      if (!isWindowsCanonicalPath(path)) {
        const error = new Error('Reparse point in file path');
        error.code = 'ENOTDIR';
        throw error;
      }
    }
    return fn(path, stat);
  }

  // On Unix, each lookup is relative to an already-open directory.
  let directory = openSync(anchor, DIRECTORY_FLAGS);
  try {
    for (const [index, part] of [...rootParts, ...parts].entries()) {
      const next = join(directoryPath(directory), part);
      if (createParents && index >= rootParts.length) {
        try { mkdirSync(next); } catch (err) { if (err.code !== 'EEXIST') throw err; }
      }
      requireDirectory(lstatSync(next));
      const nextFd = openSync(next, DIRECTORY_FLAGS);
      closeSync(directory);
      directory = nextFd;
    }
    return fn(directoryPath(directory), fstatSync(directory));
  } finally {
    closeSync(directory);
  }
}

export function withCanonicalDirectory(path, fn) {
  return withDirectoryPath(path, [], false, fn);
}

function withFilePath(rootDir, relPath, createParents, fn, rejectRootSymlink = false) {
  const parts = pathSegments(relPath);
  const fileName = parts.pop();
  const resolved = resolve(rootDir);
  const root = WINDOWS ? realpathSync.native(rootDir) : realpathSync(rootDir);
  if (WINDOWS ? relative(resolved, root) !== '' : rejectRootSymlink && resolved !== root) {
    throw new Error('Symbolic link root is not allowed');
  }
  return withDirectoryPath(root, parts, createParents, (path) => fn(join(path, fileName)));
}

function withRegularFile(root, relPath, fn, rejectRootSymlink = false) {
  return withFilePath(root, relPath, false, (path) => {
    if (!lstatSync(path).isFile() || (WINDOWS && !isWindowsCanonicalPath(path))) {
      throw new Error('Expected a regular file without symbolic links');
    }
    const fd = openSync(path, READ_FLAGS);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) throw new Error('Expected a regular file');
      return fn(fd, stat);
    } finally {
      closeSync(fd);
    }
  }, rejectRootSymlink);
}

export function readBoundedFileWithinRoot(rootDir, relPath, maxBytes) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError('Invalid file byte limit');
  return withRegularFile(rootDir, relPath, (fd, { size, mtimeMs }) => {
    const buf = Buffer.allocUnsafe(maxBytes + 1);
    let bytes = readSync(fd, buf, 0, maxBytes + 1, 0);
    while (bytes > 0 && bytes < buf.length) {
      const count = readSync(fd, buf, bytes, buf.length - bytes, bytes);
      if (!count) break;
      bytes += count;
    }
    return { buffer: buf.subarray(0, Math.min(bytes, maxBytes)), truncated: bytes > maxBytes || size > maxBytes, size, mtimeMs };
  });
}

export function copyRegularFileWithinRoot(srcRoot, dstRoot, relPath) {
  return withRegularFile(srcRoot, relPath, (srcFd, stat) => {
    return withFilePath(dstRoot, relPath, true, (target) => {
      const dstFd = openSync(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, stat.mode & 0o777);
      try {
        const buf = Buffer.allocUnsafe(64 * 1024);
        let count;
        while ((count = readSync(srcFd, buf, 0, buf.length, null)) > 0) {
          for (let offset = 0; offset < count;) {
            offset += writeSync(dstFd, buf, offset, count - offset, null);
          }
        }
      } catch (err) {
        const created = fstatSync(dstFd);
        const current = lstatSync(target, { throwIfNoEntry: false });
        if (current?.ino === created.ino && current.dev === created.dev) unlinkSync(target);
        throw err;
      } finally {
        closeSync(dstFd);
      }
    }, true);
  }, true);
}
