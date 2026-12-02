'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const MARKER = 'reset-pending.json';
const RESET_LOCALES = new Set(['pt-BR', 'en', 'es', 'fr', 'de', 'it', 'ru', 'ja', 'ko', 'zh-CN']);
// Electron clearData targets browser-managed storage, not arbitrary folders.
// Unknown root directories (including a user-selected backup directory) are
// left alone. Within these storage trees, fail closed on ZIPs and links.
const BROWSER_DIRS = new Set([
  'cache', 'code cache', 'gpucache', 'dawngraphitecache', 'dawnwebgpucache',
  'shadercache', 'grshadercache', 'graphitedawncache', 'dawncache', 'media cache',
  'local storage', 'session storage', 'indexeddb', 'service worker',
  'file system', 'filesystem', 'webstorage', 'databases', 'network', 'storage',
  'backgroundfetch', 'scriptcache', 'media licenses',
  'cachestorage', 'blob_storage', 'shared dictionary',
  'shared_proto_db', 'web applications', 'extension state',
  'local extension settings', 'sync extension settings',
  'extension rules', 'extensions', 'reporting and nel',
]);
// SharedStorage is a SQLite database in Chromium, not necessarily a directory.
// Preserve support for the historical directory layout, but validate regular
// databases and their sidecars as files, never as arbitrary directories.
const BROWSER_FILES = /^(?:SharedStorage|Media Licenses\.db|Cookies|History|Web Data|Login Data|Network Persistent State|Trust Tokens|QuotaManager|TransportSecurity|Preferences|Local State|InterestGroups|BrowsingTopicsSiteData|Attribution Reporting)(?:-journal|-wal|-shm)?$/i;
const ROOT_DATA = /^(?:library|before-restore)\.json(?:\.bak|\.tmp|\.corrupt-\d+)?$|^automatic-backup-status\.json(?:\.tmp)?$/;
const BLOB = /^[a-f0-9]{64}(?:\.[a-f0-9-]{36}\.tmp|\.tmp)?$/;
const IMPORT_WORKSPACE = /^\.reader-import-[a-z0-9]{6}$/i;
const IMPORT_BLOB = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const LOG = /^reader(?:\.[12])?\.jsonl$/;
const PARTITION = /^lnreader-source-[a-z0-9_.-]+$/i;
const SINGLETON = /^Singleton(?:Lock|Socket|Cookie)$/;

// Chromium stores persistent partitions under a lower-case directory name.
// Use one canonical context key for normal browsing and reset, so opening a
// source after cleanup cannot create a second context for the same storage.
function sourcePartitionName(id) {
  return 'persist:lnreader-source-' + id.toLowerCase();
}

// Windows native realpath expands DOS short names (for example RUNNER~1).
// The JS realpath implementation may preserve that alias. Compare native
// paths and inspect only the prefixes whose spelling actually changes:
// unrelated system ancestors can have restrictive ACLs. A junction or
// symlink is still not an authorization to delete its destination.
function sameStoragePath(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  if (path.relative(left, right) === '') return true;
  if (process.platform !== 'win32') return false;
  try {
    const canonical = value => {
      const absolute = path.resolve(value);
      const resolved = fs.realpathSync.native(absolute);
      const root = path.parse(absolute).root;
      const resolvedRoot = path.parse(resolved).root;
      if (path.relative(root, resolvedRoot) !== '') return null;
      const originalParts = absolute.slice(root.length).split(path.sep).filter(Boolean);
      const resolvedParts = resolved.slice(resolvedRoot.length).split(path.sep).filter(Boolean);
      if (originalParts.length !== resolvedParts.length) return null;
      let prefix = root;
      for (let index = 0; index < originalParts.length; index++) {
        prefix = path.join(prefix, originalParts[index]);
        if (originalParts[index].toLowerCase() === resolvedParts[index].toLowerCase()) continue;
        const info = fs.lstatSync(prefix);
        if (!info.isDirectory() || info.isSymbolicLink()) return null;
        // A changed component must be a DOS 8.3 alias, not an arbitrary
        // redirected path. Native resolution checks the actual destination.
        if (!/~[0-9]+(?:\.[^.]*)?$/i.test(originalParts[index])) return null;
      }
      return resolved;
    };
    const a = canonical(left), b = canonical(right);
    return !!a && !!b && path.relative(a, b) === '';
  } catch { return false; }
}

function resetSessionForPath(session, browserRoot, directory) {
  const parts = path.relative(browserRoot, directory).split(path.sep);
  // The live browser root uses named contexts. Only legacy storage outside
  // that root may be opened by path, and it cannot be reused by a live source.
  const current = parts.length === 2 && parts[0] === 'Partitions' && PARTITION.test(parts[1])
    ? session.fromPartition('persist:' + parts[1].toLowerCase())
    : session.fromPath(directory);
  if (!sameStoragePath(directory, current.getStoragePath())) unsafe(directory);
  return current;
}

function freshSettings() {
  return {
    desktopOnboardingCompleted: false,
    desktopInterfaceLanguage: 'en',
    desktopBackupFrequency: '24',
    desktopBackupIncludeDownloads: true,
  };
}

function pendingReset(profile) {
  try { fs.lstatSync(path.join(profile, MARKER)); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

function syncDirectory(directory) {
  if (process.platform === 'win32') return;
  const fd = fs.openSync(directory, 'r');
  try { fs.fsyncSync(fd); }
  catch (error) { if (!['EINVAL', 'ENOTSUP'].includes(error.code)) throw error; }
  finally { fs.closeSync(fd); }
}

function readResetMarker(profile) {
  const filename = path.join(profile, MARKER);
  const info = fs.lstatSync(filename);
  if (!info.isFile() || info.nlink !== 1 || info.size > 128) unsafe(filename);
  let marker;
  try { marker = JSON.parse(fs.readFileSync(filename, 'utf8')); }
  catch { unsafe(filename); }
  if (!marker || marker.version !== 1 ||
      Object.keys(marker).some(key => !['version', 'locale', 'phase'].includes(key)) ||
      (Object.hasOwn(marker, 'phase') && !['prepared', 'erasing'].includes(marker.phase)) ||
      (Object.hasOwn(marker, 'locale') && !RESET_LOCALES.has(marker.locale))) unsafe(filename);
  return marker;
}

function resetLocale(profile) {
  try { return readResetMarker(profile).locale || 'en'; }
  catch { return 'en'; }
}

function writeResetMarker(profile, marker) {
  const target = path.join(profile, MARKER);
  const temporary = target + '.' + randomUUID() + '.tmp';
  let published = false;
  try {
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(marker) + '\n');
      fs.fsyncSync(fd);
    }
    finally { fs.closeSync(fd); }
    fs.renameSync(temporary, target);
    published = true;
    syncDirectory(profile);
  } finally {
    if (!published) fs.rmSync(temporary, { force: true });
  }
}

function markReset(profile, locale = 'en') {
  if (pendingReset(profile)) throw new Error('Reset already pending');
  const language = RESET_LOCALES.has(locale) ? locale : 'en';
  writeResetMarker(profile, { version: 1, locale: language, phase: 'prepared' });
}

// Legacy markers may have survived a partial deletion, so they are never
// cancellable. Only a durable prepared marker proves deletion has not begun.
function canCancelReset(profile) {
  try { return readResetMarker(profile).phase === 'prepared'; }
  catch { return false; }
}

function cancelPendingReset(profile) {
  if (!canCancelReset(profile)) return false;
  fs.unlinkSync(path.join(profile, MARKER));
  syncDirectory(profile);
  return true;
}

async function getInfo(filename) {
  try { return await fsp.lstat(filename); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function unsafe(filename) {
  throw new Error('RESET_UNSAFE: ' + filename);
}

async function safeDirectory(filename, device) {
  const info = await getInfo(filename);
  if (!info) return null;
  if (!info.isDirectory() || (device !== undefined && info.dev !== device)) unsafe(filename);
  return info;
}

async function assertFile(filename, info, device, inspectHeader = true) {
  if (!info.isFile() || info.dev !== device || info.nlink !== 1) unsafe(filename);
  if (/\.zip$/i.test(filename)) throw new Error('RESET_ARCHIVE: ' + filename);
  // Empty Chromium lock files cannot contain a ZIP signature and may be
  // opened exclusively by the browser process on Windows.
  if (!inspectHeader || info.size < 4) return;
  // A user can save an archive under a name without the .zip extension.
  // Also refuse ZIP signatures at the start of a file slated for cleanup.
  const handle = await fsp.open(filename, 'r');
  try {
    const header = Buffer.alloc(4);
    const { bytesRead } = await handle.read(header, 0, 4, 0);
    if ((bytesRead === 4 && header[0] === 0x50 && header[1] === 0x4b &&
        ((header[2] === 3 && header[3] === 4) || (header[2] === 5 && header[3] === 6) ||
         (header[2] === 7 && header[3] === 8)))) {
      throw new Error('RESET_ARCHIVE: ' + filename);
    }
  } finally { await handle.close(); }
}

// Never recursively remove the profile, even if an unexpected file is present.
// Only application-owned filenames are eligible for unlinking.
async function inspectReset(profile, browserRoot, { browserHeaders = true } = {}) {
  const roots = [...new Set([profile, browserRoot].map(value => path.resolve(value)))];
  const profileRoot = roots[0];
  const files = [];
  const sessionPaths = [];
  for (const root of roots) {
    const rootInfo = await safeDirectory(root);
    if (!rootInfo) {
      if (root === profileRoot) unsafe(root);
      continue;
    }
    if (!sameStoragePath(root, process.platform === 'win32' ? fs.realpathSync.native(root) : await fsp.realpath(root))) unsafe(root);
    const isProfile = root === profileRoot;
    const device = rootInfo.dev;
    // The browser's data removal API may remove whole internal subdirectories.
    // Conservatively refuse ZIPs or links in those trees, rather than guess
    // whether a file placed there by the user is safe to remove.
    async function scanBrowser(directory) {
      for (const name of await fsp.readdir(directory)) {
        const filename = path.join(directory, name);
        const info = await getInfo(filename);
        if (!info) continue;
        if (info.isDirectory()) {
          if (info.dev !== device) unsafe(filename);
          await scanBrowser(filename);
        } else await assertFile(filename, info, device, browserHeaders);
      }
    }
    async function managedFiles(directory, pattern, expectedDevice = device) {
      const own = await safeDirectory(directory, expectedDevice);
      if (!own) return;
      for (const name of await fsp.readdir(directory)) {
        if (!pattern.test(name)) continue;
        const filename = path.join(directory, name);
        const info = await getInfo(filename);
        if (!info) continue;
        await assertFile(filename, info, own.dev);
        files.push(filename);
      }
    }
    async function inspectAbandonedImports(directory, expectedDevice = device) {
      const own = await safeDirectory(directory, expectedDevice);
      if (!own) return;
      for (const name of await fsp.readdir(directory)) {
        if (!IMPORT_WORKSPACE.test(name)) continue;
        const workspace = path.join(directory, name);
        // An interrupted import can leave UUID-named extracted content here.
        // Only those known names are eligible; ZIPs, unknown files and their
        // parent directories remain untouched. A disguised ZIP fails closed.
        await managedFiles(workspace, IMPORT_BLOB, own.dev);
      }
    }
    for (const name of await fsp.readdir(root)) {
      const filename = path.join(root, name);
      const info = await getInfo(filename);
      if (!info) continue;
      if (isProfile && (name === 'content' || name === 'diagnostics')) {
        // A directly mounted content directory is the application's actual
        // storage, even when it lives on another device. Keep the boundary
        // for nested entries and reject links rather than following them.
        const contentDevice = name === 'content' && info.isDirectory() ? info.dev : device;
        await managedFiles(filename, name === 'content' ? BLOB : LOG, contentDevice);
        if (name === 'content') await inspectAbandonedImports(filename, contentDevice);
      } else if (isProfile && ROOT_DATA.test(name)) {
        await assertFile(filename, info, device);
        files.push(filename);
      } else if (name === MARKER || SINGLETON.test(name)) {
        // Chromium singleton locks are not part of the data being removed.
        continue;
      } else if (name.toLowerCase() === 'partitions') {
        if (!await safeDirectory(filename, device)) continue;
        for (const partition of await fsp.readdir(filename)) {
          if (!PARTITION.test(partition)) continue;
          const target = path.join(filename, partition);
          if (await safeDirectory(target, device)) {
            await scanBrowser(target);
            sessionPaths.push(target);
          }
        }
      } else if (BROWSER_DIRS.has(name.toLowerCase()) || BROWSER_FILES.test(name)) {
        // Chromium versions/platforms can change the representation of a
        // known storage name. Inspect the actual type, never reject merely
        // because a regular file replaced a directory (or vice versa).
        if (info.isDirectory()) {
          if (!await safeDirectory(filename, device)) continue;
          await scanBrowser(filename);
        } else await assertFile(filename, info, device, browserHeaders);
      }
      // Root-level exports and other ordinary files are not deleted by us.
    }
    if (root !== path.resolve(browserRoot)) sessionPaths.push(root);
  }
  return { files: [...new Set(files)], sessionPaths: [...new Set(sessionPaths)] };
}

async function completeReset({ profile, browserRoot, clearSessions, writeInitial }) {
  const marker = path.join(profile, MARKER);
  const pending = readResetMarker(profile);
  const plan = await inspectReset(profile, browserRoot);
  // Persist the irreversible phase before the first destructive operation.
  // If preflight fails, the user may safely cancel and keep the old library.
  if (pending.phase === 'prepared')
    writeResetMarker(profile, { ...pending, phase: 'erasing' });
  // No renderer, backup manager or library recovery is running at this point.
  // If the browser refuses cleanup, leave the marker and library untouched.
  await clearSessions(plan.sessionPaths);
  const changedDirectories = new Set();
  for (const filename of plan.files) {
    const directory = path.dirname(filename);
    const dirInfo = await safeDirectory(directory);
    if (!dirInfo || !sameStoragePath(directory, process.platform === 'win32' ? fs.realpathSync.native(directory) : await fsp.realpath(directory))) unsafe(directory);
    const info = await getInfo(filename);
    if (!info) continue;
    await assertFile(filename, info, dirInfo.dev);
    await fsp.unlink(filename);
    changedDirectories.add(directory);
  }
  for (const directory of changedDirectories) syncDirectory(directory);
  // The callback uses the existing atomic state writer, not the merge path.
  await writeInitial();
  syncDirectory(profile);
  await fsp.unlink(marker);
  syncDirectory(profile);
}

module.exports = { sameStoragePath, sourcePartitionName, resetSessionForPath, freshSettings, pendingReset, markReset, resetLocale, canCancelReset, cancelPendingReset, inspectReset, completeReset };
