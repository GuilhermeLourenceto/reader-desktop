// Large LNReader ZIP backups, read/written in bounded streams (including ZIP64).
// Never materialize the archive or the downloaded chapter collection in RAM.
const fs = require('node:fs');
const os = require('node:os');
const { getHeapStatistics } = require('node:v8');
const path = require('node:path');
const zlib = require('node:zlib');
const { randomUUID, createHash } = require('node:crypto');
const { Readable, Transform, Writable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const unzipper = require('unzipper');
const { safePath, parseBackupEntries, desktopGenreOverrides, desktopCoverOverrides, desktopPinnedNovels, androidNovelRecord } = require('./backup.cjs');
const { validateState, DiskFiles } = require('./storage.cjs');
const { toAndroidPreferences } = require('./state/backupPreferences.cjs');
const { chapterPercent } = require('./domain/novels.cjs');
const { BackupEntryName, ZipBackupName } = require('../vendor/lnreader/src/services/backup/types.ts');
const { resolveBackupOptions } = require('../vendor/lnreader/src/services/backup/options.ts');

// Count all members across the LNReader wrapper and nested ZIPs, not
// just novels. 80k novels with a cover and a chapter already exceed 100k.
// Retain a finite cap on adversarial central directories; payload bytes
// remain streamed and do not have a global archive-size cap.
const MAX_ENTRIES = 1_000_000;
const MiB = 1024 * 1024;
const heapLimit = getHeapStatistics().heap_size_limit;
const MAX_METADATA_ENTRY = Math.max(128 * MiB, Math.min(256 * MiB, Math.floor(heapLimit / 12)));
const MAX_METADATA_TOTAL = Math.max(384 * MiB, Math.min(1536 * MiB, Math.floor(heapLimit / 3)));
const SMALL_ENTRY = 256 * 1024;
const READ_WINDOW = 1024 * 1024;
const SMALL_SOURCE_CACHE = 8 * MiB;
const ALREADY_COMPRESSED = /\.(?:png|jpe?g|gif|webp|avif|heic|woff2?|mp3|m4a|ogg|mp4|webm|pdf|zip|epub|gz)$/i;
// The Linux FUSE filesystem type (rclone, SSHFS, etc). ZIP central-directory
// reads cause many remote seeks; one sequential copy is substantially faster.
const FUSE_SUPER_MAGIC = 0x65735546;
const REMOTE_FS = new Set([FUSE_SUPER_MAGIC, 0x6969, 0xff534d42, 0xfe534d42, 0x517b]);

// Filesystem probes are advisory. Some removable, virtual and network
// volumes do not implement statfs or report synthetic capacity values.
function filesystemInfo(filename) {
  try { return typeof fs.statfsSync === 'function' ? fs.statfsSync(filename, { bigint: true }) : null; }
  catch { return null; }
}

function isRemoteVolume(filename) {
  if (process.platform === 'win32' && filename.startsWith('\\\\')) return true;
  const info = filesystemInfo(filename);
  if (info && REMOTE_FS.has(Number(info.type) >>> 0)) return true;
  if (process.platform !== 'linux') return false;
  // Some mounts return a generic filesystem magic or cannot report statfs.
  // Resolve the longest mountpoint from the kernel mount table. This covers
  // rclone/SSHFS and network mounts behind directory aliases or bind paths.
  try {
    const absolute = fs.realpathSync(filename);
    let best = '', kind = '';
    for (const line of fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n')) {
      const [before, after] = line.split(' - ');
      if (!after) continue;
      const mount = before.split(' ')[4]?.replace(/\\([0-7]{3})/g,
        (_match, digits) => String.fromCharCode(parseInt(digits, 8)));
      if (!mount || mount.length < best.length) continue;
      if (absolute === mount || absolute.startsWith(mount === '/' ? '/' : mount + '/')) {
        best = mount;
        kind = after.split(' ')[0];
      }
    }
    return /^(?:fuse(?:\.|$)|fuseblk$|nfs4?$|cifs$|smb3?$|9p$|ceph$|davfs2?$)/.test(kind);
  } catch { return false; }
}

function freeBytes(filename) {
  const info = filesystemInfo(filename);
  if (!info || info.bsize == null || info.bavail == null || info.bsize <= 0 || info.bavail < 0) return null;
  return BigInt(info.bsize) * BigInt(info.bavail);
}

class ZipWriter {
  constructor(filename) {
    this.filename = filename;
    this.offset = 0;
    this.entries = [];
    this.handle = null;
  }
  async open() {
    this.handle = await fs.promises.open(this.filename, 'wx');
    return this;
  }
  async write(buffer) {
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesWritten } = await this.handle.write(
        buffer, offset, buffer.length - offset, this.offset,
      );
      if (!bytesWritten) throw new Error('Falha ao escrever o arquivo ZIP');
      this.offset += bytesWritten;
      offset += bytesWritten;
    }
  }
  // Local headers are completed once the stream finishes. No data descriptor
  // is needed, which also permits legacy ZIP readers to open ZIP64 archives.
  async patchAt(buffer, position) {
    let written = 0;
    while (written < buffer.length) {
      const result = await this.handle.write(
        buffer, written, buffer.length - written, position + written,
      );
      if (!result.bytesWritten) throw new Error('Falha ao completar o cabeçalho ZIP');
      written += result.bytesWritten;
    }
  }
  entryTitle(name) {
    safePath(name);
    const title = Buffer.from(name, 'utf8');
    if (title.length > 65535 || this.entries.length >= MAX_ENTRIES)
      throw new Error('Arquivo ZIP excede o limite de entradas ou nome');
    return title;
  }
  localHeader(title, method, crc = 0, plain = 0, packed = 0) {
    // ZIP64 local header avoids pre-buffering even for files larger than 4 GiB.
    const header = Buffer.alloc(30 + title.length + 20);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(45, 4);
    header.writeUInt16LE(0x0800, 6); // UTF-8; local header patched after streaming
    header.writeUInt16LE(method, 8);
    header.writeUInt32LE(0xffffffff, 18);
    header.writeUInt32LE(0xffffffff, 22);
    header.writeUInt16LE(title.length, 26);
    header.writeUInt16LE(20, 28);
    title.copy(header, 30);
    header.writeUInt16LE(1, 30 + title.length);
    header.writeUInt16LE(16, 32 + title.length);
    header.writeUInt32LE(crc >>> 0, 14);
    header.writeBigUInt64LE(BigInt(plain), 34 + title.length);
    header.writeBigUInt64LE(BigInt(packed), 42 + title.length);
    return header;
  }
  // Thousands of small per-novel JSON entries do not need a new stream,
  // two random header patches or a separate asynchronous compression job.
  // This runs in the backup worker; only bounded small buffers use it.
  async addBuffer(name, bytes, compressed = false, progress = () => {}) {
    if (bytes.length > SMALL_ENTRY)
      return this.add(name, () => Readable.from([bytes]), compressed, undefined, progress);
    const title = this.entryTitle(name);
    const offset = this.offset;
    const method = compressed ? 8 : 0;
    const payload = compressed ? zlib.deflateRawSync(bytes) : bytes;
    const crc = zlib.crc32(bytes) >>> 0;
    const header = this.localHeader(title, method, crc, bytes.length, payload.length);
    await this.write(Buffer.concat([header, payload]));
    this.entries.push({ title, offset, crc, plain: bytes.length, packed: payload.length, method });
    progress(bytes.length);
  }
  async add(name, openSource, compressed = false, expectedHash, progress = () => {}) {
    const title = this.entryTitle(name);
    const offset = this.offset;
    const method = compressed ? 8 : 0;
    await this.write(this.localHeader(title, method));
    let crc = 0, plain = 0, packed = 0;
    // Only content-addressed blobs require SHA-256. Metadata and nested
    // ZIP containers already have a CRC and need no redundant second hash.
    const digest = expectedHash ? createHash('sha256') : null;
    const measure = new Transform({
      transform(chunk, _encoding, callback) {
        plain += chunk.length;
        crc = zlib.crc32(chunk, crc);
        digest?.update(chunk);
        progress(chunk.length);
        callback(null, chunk);
      },
    });
    const input = openSource();
    const sink = new Writable({
      write: (chunk, _encoding, callback) => {
        this.write(chunk).then(() => {
          packed += chunk.length;
          callback();
        }, callback);
      },
    });
    // pipeline closes all upstream streams on ENOSPC, disconnection or
    // read/write errors, avoiding leaked file handles on removable drives.
    if (compressed) await pipeline(input, measure, zlib.createDeflateRaw(), sink);
    else await pipeline(input, measure, sink);
    const hash = digest?.digest('hex');
    if (expectedHash && expectedHash !== hash)
      throw new Error('Arquivo offline corrompido (SHA-256); exportação cancelada');
    // Patch the known CRC and ZIP64 sizes in-place. A descriptor with a
    // 64-bit size is valid but older readers (including adm-zip) interpret it
    // as a 32-bit descriptor and report false corruption.
    const crcBytes = Buffer.alloc(4);
    crcBytes.writeUInt32LE(crc >>> 0, 0);
    const sizes = Buffer.alloc(16);
    sizes.writeBigUInt64LE(BigInt(plain), 0);
    sizes.writeBigUInt64LE(BigInt(packed), 8);
    await this.patchAt(crcBytes, offset + 14);
    await this.patchAt(sizes, offset + 30 + title.length + 4);
    this.entries.push({ title, offset, crc: crc >>> 0, plain, packed, method });
  }
  async finish() {
    const start = this.offset;
    let batch = [], batchBytes = 0;
    for (const entry of this.entries) {
      const header = Buffer.alloc(46 + entry.title.length + 28);
      header.writeUInt32LE(0x02014b50, 0);
      header.writeUInt16LE(45, 4);
      header.writeUInt16LE(45, 6);
      header.writeUInt16LE(0x0800, 8);
      header.writeUInt16LE(entry.method, 10);
      header.writeUInt32LE(entry.crc, 16);
      header.writeUInt32LE(0xffffffff, 20);
      header.writeUInt32LE(0xffffffff, 24);
      header.writeUInt16LE(entry.title.length, 28);
      header.writeUInt16LE(28, 30);
      header.writeUInt32LE(0xffffffff, 42);
      entry.title.copy(header, 46);
      const index = 46 + entry.title.length;
      header.writeUInt16LE(1, index);
      header.writeUInt16LE(24, index + 2);
      header.writeBigUInt64LE(BigInt(entry.plain), index + 4);
      header.writeBigUInt64LE(BigInt(entry.packed), index + 12);
      header.writeBigUInt64LE(BigInt(entry.offset), index + 20);
      batch.push(header);
      batchBytes += header.length;
      if (batchBytes >= SMALL_ENTRY) {
        await this.write(Buffer.concat(batch, batchBytes));
        batch = [];
        batchBytes = 0;
      }
    }
    if (batchBytes) await this.write(Buffer.concat(batch, batchBytes));
    const centralSize = this.offset - start;
    const zip64Offset = this.offset;
    const end64 = Buffer.alloc(56);
    end64.writeUInt32LE(0x06064b50, 0);
    end64.writeBigUInt64LE(44n, 4);
    end64.writeUInt16LE(45, 12);
    end64.writeUInt16LE(45, 14);
    end64.writeBigUInt64LE(BigInt(this.entries.length), 24);
    end64.writeBigUInt64LE(BigInt(this.entries.length), 32);
    end64.writeBigUInt64LE(BigInt(centralSize), 40);
    end64.writeBigUInt64LE(BigInt(start), 48);
    await this.write(end64);
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    locator.writeBigUInt64LE(BigInt(zip64Offset), 8);
    locator.writeUInt32LE(1, 16);
    await this.write(locator);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(0xffff, 8);
    end.writeUInt16LE(0xffff, 10);
    end.writeUInt32LE(0xffffffff, 12);
    end.writeUInt32LE(0xffffffff, 16);
    await this.write(end);
    await this.handle.sync();
    await this.handle.close();
    this.handle = null;
  }
  async abort() {
    if (this.handle) {
      await this.handle.close();
      this.handle = null;
    }
  }
}

function sourceOf(files, value) {
  if (typeof value === 'string' && /^@file:[a-f0-9]{64}$/.test(value)) {
    return {
      open: () => fs.createReadStream(path.join(files.directory, value.slice(6))),
      hash: value.slice(6),
    };
  }
  return {
    open: () => Readable.from([Buffer.isBuffer(value) ? value : Buffer.from(value, 'base64')]),
  };
}

// Small content-addressed blobs can use the same single-write ZIP path.
// The known hash is always checked, including when the file was damaged.
async function smallSource(files, value) {
  if (typeof value === 'string' && /^@file:[a-f0-9]{64}$/.test(value)) {
    const hash = value.slice(6);
    const filename = path.join(files.directory, hash);
    const info = await fs.promises.stat(filename);
    if (info.size > SMALL_ENTRY) return null;
    // Read at most SMALL_ENTRY + 1 even if an external process replaces
    // the blob between stat and read.
    const handle = await fs.promises.open(filename, 'r');
    let bytes;
    try {
      const buffer = Buffer.allocUnsafe(Math.min(SMALL_ENTRY + 1, info.size + 1));
      let size = 0;
      while (size < buffer.length) {
        const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size);
        if (!bytesRead) break;
        size += bytesRead;
      }
      if (size > info.size) return null;
      bytes = buffer.subarray(0, size);
    } finally { await handle.close(); }
    if (createHash('sha256').update(bytes).digest('hex') !== hash)
      throw new Error('Arquivo offline corrompido (SHA-256); exportação cancelada');
    return bytes;
  }
  const size = Buffer.isBuffer(value) ? value.length : Buffer.byteLength(value, 'base64');
  return size <= SMALL_ENTRY
    ? (Buffer.isBuffer(value) ? value : Buffer.from(value, 'base64'))
    : null;
}

async function addJson(zip, name, data, progress, budget) {
  const bytes = Buffer.from(JSON.stringify(data));
  budget.total += bytes.length;
  if (bytes.length > MAX_METADATA_ENTRY || budget.total > MAX_METADATA_TOTAL)
    throw new Error('Metadados grandes demais para serem processados com segurança');
  await zip.addBuffer(name, bytes, true, progress);
}

const canRetryWithoutStaging = error => ['ENOSPC', 'EDQUOT', 'EACCES', 'EPERM', 'EROFS', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'].includes(error?.code);

async function exportBackup(options) {
  const sequential = options.forceSequentialDestination || isRemoteVolume(path.dirname(options.filename));
  try {
    return await exportBackupAttempt(options, sequential);
  } catch (error) {
    if (!sequential || !error.localStagingFailed) throw error;
    // A seekable remote volume (for example rclone with VFS caching) can
    // still work directly when the local temporary volume is unavailable.
    return exportBackupAttempt(options, false);
  }
}

async function exportBackupAttempt({ state, contentDirectory, filename, includeDownloads = true, progress = () => {} }, sequential) {
  const workspace = await fs.promises.mkdtemp(
    path.join(path.dirname(filename), '.reader-backup-'),
  );
  // Each export owns its private workspace, including the final staging ZIP.
  // Keep it on the destination filesystem for the final atomic rename.
  const temp = path.join(workspace, 'export.zip.tmp');
  let staging = workspace;
  let copyingToDestination = false;
  const files = { directory: contentDirectory };
  // A small, per-export LRU avoids thousands of repeated disk reads when
  // covers or chapters share an immutable blob. Never cache large assets
  // or reuse this cache across exports: each new backup verifies fresh bytes.
  const smallCache = new Map();
  let cacheBytes = 0;
  async function cachedSmallSource(value) {
    const key = typeof value === 'string' && /^@file:[a-f0-9]{64}$/.test(value) ? value : null;
    if (key && smallCache.has(key)) {
      const bytes = smallCache.get(key);
      smallCache.delete(key);
      smallCache.set(key, bytes);
      return bytes;
    }
    const bytes = await smallSource(files, value);
    if (key && bytes !== null) {
      while (smallCache.size && (cacheBytes + bytes.length > SMALL_SOURCE_CACHE || smallCache.size >= 512)) {
        const oldest = smallCache.keys().next().value;
        cacheBytes -= smallCache.get(oldest).length;
        smallCache.delete(oldest);
      }
      smallCache.set(key, bytes);
      cacheBytes += bytes.length;
    }
    return bytes;
  }
  // Account for the manifest, settings, categories, registry and nested
  // archives too, so the export cannot exceed its own import entry budget.
  let count = includeDownloads ? 6 : 5;
  const addStored = async (zip, name, value, compress) => {
    if (++count > MAX_ENTRIES) throw new Error('Backup contém entradas demais');
    const small = await cachedSmallSource(value);
    if (small !== null) {
      await zip.addBuffer(name, small, compress, progress);
      return;
    }
    const { open, hash } = sourceOf(files, value);
    await zip.add(name, open, compress, hash, progress);
  };
  const nested = async (prefix, archive) => {
    const filename = path.join(staging, archive);
    const zip = await new ZipWriter(filename).open();
    try {
      for (const [name, value] of Object.entries(state.files)) {
        if (!name.startsWith(prefix)) continue;
        const relative = safePath(name.slice(prefix.length));
        await addStored(zip, relative, value, !ALREADY_COMPRESSED.test(relative));
      }
      await zip.finish();
    } catch (error) {
      await zip.abort();
      throw error;
    }
    return filename;
  };
  try {
    // FUSE/remote volumes may not support patching ZIP local headers. Build
    // on a seekable temporary volume and publish with a sequential copy.
    if (sequential)
      staging = await fs.promises.mkdtemp(path.join(os.tmpdir(), '.reader-backup-'));
    const stagedZip = path.join(staging, 'export.zip.tmp');
    // Validate every name, including files not selected for the archive.
    // Otherwise an invalid entry could be silently omitted.
    for (const name of Object.keys(state.files)) safePath(name);
    const pluginZip = await nested('Plugins/', ZipBackupName.PLUGINS);
    const novelZip = includeDownloads
      ? await nested('Novels/', ZipBackupName.NOVEL_FILES) : null;
    const zip = await new ZipWriter(stagedZip).open();
    const metadataBudget = { total: 0 };
    const addMetadata = (name, value) => addJson(zip, name, value, progress, metadataBudget);
    try {
      await addMetadata(BackupEntryName.VERSION, {
        appVersion: require('../package.json').version,
        formatVersion: 2,
        sections: resolveBackupOptions({ downloadedFiles: includeDownloads }),
        desktopState: {
          repositories: state.repositories || [],
          pluginStorage: state.pluginStorage || {},
          progressUnit: state.progressUnit || 'percent',
          originalSettings: state.settings,
          originalGenres: desktopGenreOverrides(state.novels),
          originalCovers: desktopCoverOverrides(state.novels, state.files),
          pinnedNovels: desktopPinnedNovels(state.novels),
        },
        desktopNovelCount: state.novels.length,
        desktopNovelOrder: state.novels.map(novel => novel.id),
      });
      for (const novel of state.novels) {
        const chapters = novel.chapters.map(chapter => {
          const converted = chapter.desktopProgressUnit
            ? { ...chapter, progress: chapterPercent(chapter), desktopProgressUnit: 'percent' }
            : chapter;
          return includeDownloads ? converted : { ...converted, isDownloaded: false,
            desktopAssetsCached: false };
        });
        await addMetadata('NovelAndChapters/' + novel.id + '.json',
          { ...androidNovelRecord(novel, state.files), chapters });
        if (++count > MAX_ENTRIES) throw new Error('Backup contém entradas demais');
      }
      await addMetadata(BackupEntryName.CATEGORY, state.categories);
      await addMetadata(BackupEntryName.SETTING, toAndroidPreferences(state.settings));
      await addMetadata(BackupEntryName.PLUGIN_METADATA, state.plugins);
      await zip.add(ZipBackupName.PLUGINS, () => fs.createReadStream(pluginZip),
        false, undefined, progress);
      await fs.promises.unlink(pluginZip);
      if (novelZip) {
        await zip.add(ZipBackupName.NOVEL_FILES,
          () => fs.createReadStream(novelZip), false, undefined, progress);
        await fs.promises.unlink(novelZip);
      }
      for (const [name, value] of Object.entries(state.files)) {
        if (name.startsWith('Covers/'))
          await addStored(zip, name, value, false);
        else if (!includeDownloads && /^Novels\/[^/]+\/\d+\/cover\.png$/.test(name)) {
          const id = name.split('/')[2];
          if (!Object.hasOwn(state.files, 'Covers/' + id))
            await addStored(zip, 'Covers/' + id, value, false);
        }
      }
      await zip.finish();
    } catch (error) {
      await zip.abort();
      throw error;
    }
    if (staging !== workspace) {
      copyingToDestination = true;
      // One larger sequential request per chunk reduces network/FUSE overhead.
      await pipeline(fs.createReadStream(stagedZip, { highWaterMark: READ_WINDOW }), new Transform({
        transform(chunk, _encoding, callback) { progress(chunk.length); callback(null, chunk); },
      }), fs.createWriteStream(temp, { flags: 'wx', highWaterMark: READ_WINDOW }));
      if ((await fs.promises.stat(temp)).size !== (await fs.promises.stat(stagedZip)).size)
        throw new Error('Cópia do backup incompleta');
    }
    await fs.promises.rename(temp, filename);
    return { missingCount: 0 };
  } catch (error) {
    if (sequential && !copyingToDestination && canRetryWithoutStaging(error))
      error.localStagingFailed = true;
    throw error;
  } finally {
    try {
      if (staging !== workspace) await fs.promises.rm(staging, { recursive: true, force: true });
    } finally {
      await fs.promises.rm(workspace, { recursive: true, force: true });
    }
  }
}

function inspect(directory, budget) {
  const files = new Map();
  for (const entry of directory.files) {
    safePath(entry.path);
    if (++budget.count > MAX_ENTRIES) throw new Error('Backup contém mais de 1000000 entradas');
    if (entry.type === 'Directory' || entry.path.endsWith('/')) continue;
    if (files.has(entry.path)) throw new Error('Backup contém arquivos duplicados');
    if (!Number.isSafeInteger(entry.uncompressedSize) ||
        !Number.isSafeInteger(entry.compressedSize) || entry.uncompressedSize < 0 ||
        entry.compressedSize < 0)
      throw new Error('Tamanho inválido no arquivo ZIP');
    if (entry.compressedSize === 0 && entry.uncompressedSize > 0)
      throw new Error('Arquivo ZIP suspeito (tamanhos inválidos)');
    if (entry.uncompressedSize > 64 * 1024 * 1024 &&
        entry.compressedSize > 0 &&
        entry.uncompressedSize / entry.compressedSize > 5000)
      throw new Error('Arquivo ZIP suspeito (expansão excessiva)');
    files.set(entry.path, entry);
  }
  return files;
}

const smallReaders = new WeakMap();

// A bounded window over one open archive replaces per-entry file opens for
// small stored/deflated entries. Unusual flags, methods or header layouts
// fall back to unzipper's standard stream parser; CRC is always mandatory.
class SmallZipReader {
  constructor(handle, size) {
    this.handle = handle;
    this.size = size;
    this.start = -1;
    this.window = Buffer.alloc(0);
  }
  async read(offset, length) {
    if (!Number.isSafeInteger(offset) || offset < 0 ||
        !Number.isSafeInteger(length) || length < 0 ||
        offset > this.size || length > this.size - offset) return null;
    if (!length) return Buffer.alloc(0);
    if (offset < this.start || offset + length > this.start + this.window.length) {
      const buffer = Buffer.allocUnsafe(Math.min(this.size - offset, Math.max(length, READ_WINDOW)));
      let count = 0;
      while (count < buffer.length) {
        const { bytesRead } = await this.handle.read(buffer, count, buffer.length - count, offset + count);
        if (!bytesRead) break;
        count += bytesRead;
      }
      this.start = offset;
      this.window = buffer.subarray(0, count);
    }
    const start = offset - this.start;
    if (start + length > this.window.length) return null;
    return this.window.subarray(start, start + length);
  }
  async directoryOptions() {
    // A valid standard ZIP may have a 65,535-byte archive comment. The
    // library's default 80-byte search window cannot find such an EOCD.
    const start = Math.max(0, this.size - 65557);
    const tail = await this.read(start, this.size - start);
    if (tail) {
      for (let i = tail.length - 22; i >= 0; i--) {
        if (tail.readUInt32LE(i) === 0x06054b50 &&
            i + 22 + tail.readUInt16LE(i + 20) === tail.length) {
          const tailSize = Math.min(this.size, tail.length - i + 20);
          return { tailSize: Math.max(Math.min(80, this.size), tailSize) };
        }
      }
    }
    return undefined; // Let the existing parser report unsupported/truncated ZIPs.
  }
  async readEntry(entry) {
    if (![0, 8].includes(entry.compressionMethod) ||
        (entry.flags & 0x2041) || entry.compressedSize > SMALL_ENTRY ||
        entry.uncompressedSize > SMALL_ENTRY) return null;
    const offset = entry.offsetToLocalFileHeader;
    if (!Number.isSafeInteger(offset) || offset < 0) return null;
    const header = await this.read(offset, 30);
    if (!header || header.readUInt32LE(0) !== 0x04034b50 ||
        header.readUInt16LE(8) !== entry.compressionMethod ||
        (header.readUInt16LE(6) & 0x2041)) return null;
    const nameLength = header.readUInt16LE(26);
    const extraLength = header.readUInt16LE(28);
    const name = await this.read(offset + 30, nameLength);
    // Do not guess filename encodings or alternate local-header names.
    if (!name || !Buffer.isBuffer(entry.pathBuffer) || !name.equals(entry.pathBuffer)) return null;
    const packed = await this.read(offset + 30 + nameLength + extraLength, entry.compressedSize);
    if (!packed) return null;
    const bytes = entry.compressionMethod === 0
      ? packed
      : zlib.inflateRawSync(packed, { maxOutputLength: Math.max(1, entry.uncompressedSize) });
    if (bytes.length !== entry.uncompressedSize) throw new Error('Entrada ZIP incompleta');
    const expected = entry.crc32 ?? entry.vars?.crc32;
    if (!Number.isSafeInteger(expected) || (zlib.crc32(bytes) >>> 0) !== (expected >>> 0))
      throw new Error('CRC incorreto no backup');
    // Do not retain a 1 MiB window for every 1 KiB JSON/cover.
    return Buffer.from(bytes);
  }
}

async function openIndexedArchive(filename, budget) {
  const handle = await fs.promises.open(filename, 'r');
  try {
    const reader = new SmallZipReader(handle, (await handle.stat()).size);
    const entries = inspect(await unzipper.Open.file(filename, await reader.directoryOptions()), budget);
    for (const entry of entries.values()) smallReaders.set(entry, reader);
    return { entries, close: () => handle.close() };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function copyEntry(entry, destination, limit, progress, returnBuffer = false) {
  if (entry.uncompressedSize > limit)
    throw new Error('Entrada ZIP excede o limite individual de segurança');
  if (returnBuffer && entry.uncompressedSize <= SMALL_ENTRY) {
    const bytes = await smallReaders.get(entry)?.readEntry(entry);
    if (bytes != null) {
      progress(bytes.length);
      return bytes;
    }
  }
  // The bounded write and OS quota are authoritative. Do not reject a
  // small file because of an arbitrary free-space reserve or an unreliable
  // network filesystem capacity report.
  let size = 0, crc = 0;
  const hash = returnBuffer ? null : createHash('sha256');
  // The declared metadata size is already bounded. Fill one buffer rather
  // than holding every chunk plus a second concatenated copy in memory.
  const bytes = returnBuffer ? Buffer.allocUnsafe(entry.uncompressedSize) : null;
  const verify = new Transform({
    transform(chunk, _encoding, callback) {
      size += chunk.length;
      if (size > limit || size > entry.uncompressedSize) {
        callback(new Error('Entrada ZIP maior do que o declarado'));
        return;
      }
      crc = zlib.crc32(chunk, crc);
      hash?.update(chunk);
      progress(chunk.length);
      if (returnBuffer) chunk.copy(bytes, size - chunk.length);
      callback(null, chunk);
    },
  });
  if (returnBuffer || destination === null) {
    await pipeline(entry.stream(), verify, new Writable({
      write(_chunk, _encoding, callback) { callback(); },
    }));
  } else {
    await pipeline(entry.stream(), verify, fs.createWriteStream(destination, { flags: 'wx' }));
  }
  if (size !== entry.uncompressedSize)
    throw new Error('Entrada ZIP incompleta');
  const expected = entry.crc32 ?? entry.vars?.crc32;
  if (typeof expected !== 'number' || !Number.isSafeInteger(expected))
    throw new Error('Entrada ZIP sem CRC-32 verificável');
  if ((expected >>> 0) !== (crc >>> 0))
    throw new Error('CRC incorreto no backup');
  return returnBuffer ? bytes : hash.digest('hex');
}

async function localizeRemoteArchive(filename, workspace, progress, forceLocalStage) {
  // Local disks already support fast random-access ZIP reads; never duplicate
  // a multi-gigabyte archive just because its file is large.
  if (!isRemoteVolume(filename) && !forceLocalStage) return filename;
  const size = (await fs.promises.stat(filename)).size;
  const available = freeBytes(workspace);
  // Staging is an optimization, never a prerequisite for a valid archive.
  // Unknown capacity is common on virtual filesystems. Try a sequential
  // copy rather than forcing tens of thousands of remote random reads.
  // If staging runs out of space, fall back to the original archive.
  if (available !== null && BigInt(size) > available) return filename;
  const staged = path.join(workspace, 'source.zip');
  try {
    await pipeline(
      fs.createReadStream(filename, { highWaterMark: READ_WINDOW }),
      new Transform({
        transform(chunk, _encoding, callback) {
          progress(chunk.length);
          callback(null, chunk);
        },
      }),
      fs.createWriteStream(staged, { flags: 'wx', highWaterMark: READ_WINDOW }),
    );
  } catch (error) {
    await fs.promises.rm(staged, { force: true });
    if (canRetryWithoutStaging(error)) return filename;
    throw error;
  }
  if ((await fs.promises.stat(staged)).size !== size)
    throw new Error('Cópia local do backup incompleta');
  return staged;
}

async function importBackup({
  filename, contentDirectory, progress = () => {}, forceLocalStage = false,
  deferCleanup = false, existingFiles = {},
}) {
  const workspace = await fs.promises.mkdtemp(
    path.join(contentDirectory, '.reader-import-'),
  );
  const budget = { count: 0 };
  const importedNewHashes = new Set();
  let completed = false;
  let readWorkspace = workspace;
  const openArchives = [];
  async function indexArchive(filename) {
    const indexed = await openIndexedArchive(filename, budget);
    openArchives.push(indexed);
    return indexed.entries;
  }
  try {
    // Keep final blobs on their own volume for atomic publication. If that
    // volume is remote, extract archive containers onto local scratch when
    // possible, rather than reading every novel JSON over the network.
    if (isRemoteVolume(contentDirectory) && !isRemoteVolume(os.tmpdir())) {
      try { readWorkspace = await fs.promises.mkdtemp(path.join(os.tmpdir(), '.reader-import-')); }
      catch (error) { if (!canRetryWithoutStaging(error)) throw error; }
    }
    const localFilename = await localizeRemoteArchive(
      filename, readWorkspace, progress, forceLocalStage,
    );
    async function stageNested(entry, name) {
      const preferred = path.join(readWorkspace, name);
      try {
        await copyEntry(entry, preferred, Number.MAX_SAFE_INTEGER, progress);
        return preferred;
      } catch (error) {
        if (readWorkspace === workspace || !canRetryWithoutStaging(error)) throw error;
        await fs.promises.rm(preferred, { force: true });
        const fallback = path.join(workspace, name);
        await copyEntry(entry, fallback, Number.MAX_SAFE_INTEGER, progress);
        return fallback;
      }
    }
    const outer = await indexArchive(localFilename);
    let metadata = outer, prefix = '';
    if (!outer.has('Version.json')) {
      const candidates = [...outer.keys()].filter(name =>
        name === 'data.zip' || name.endsWith('/data.zip'));
      if (candidates.length > 1) throw new Error('Backup contém data.zip duplicado');
      if (candidates.length === 1) {
        const dataName = candidates[0];
        prefix = dataName.slice(0, -'data.zip'.length);
        // Other safe-path entries (README, OS metadata, etc.) are not
        // extracted. Required LNReader members must still be unambiguous.
        const nestedName = await stageNested(outer.get(dataName), 'data.zip');
        metadata = await indexArchive(nestedName);
      }
      // Android also accepts unwrapped legacy v1 archives without Version.json.
    }
    const metadataEntries = new Map();
    const preparsedNovels = [];
    let metadataTotal = 0;
    // Read the small manifest first. The Android format explicitly selects
    // sections, so skip unrelated JSON rather than wasting RAM or CPU.
    let version = {};
    const versionEntry = metadata.get('Version.json');
    if (versionEntry) {
      if (versionEntry.uncompressedSize > MAX_METADATA_ENTRY)
        throw new Error('Manifesto do backup grande demais');
      const bytes = await copyEntry(versionEntry, null, MAX_METADATA_ENTRY, progress, true);
      metadataTotal += bytes.length;
      try {
        const candidate = JSON.parse(bytes.toString('utf8'));
        if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
          version = candidate;
          metadataEntries.set('Version.json', bytes);
        }
      } catch {
        // LNReader Android treats a missing/invalid Version.json as legacy v1.
      }
    }
    const isV2 = version.formatVersion === 2 && version.sections;
    const sections = resolveBackupOptions(isV2 ? version.sections : undefined);
    for (const [name, entry] of metadata) {
      if (name === 'Version.json') continue;
      const isNovel = /^NovelAndChapters\/[^/]+\.json$/.test(name);
      const selected =
        (sections.library && (isNovel || name === 'Category.json')) ||
        (sections.settings && name === 'Setting.json') ||
        (sections.plugins && name === 'Plugins.json');
      if (!selected) continue;
      metadataTotal += entry.uncompressedSize;
      if (metadataTotal > MAX_METADATA_TOTAL)
        throw new Error('Metadados grandes demais para serem processados com segurança');
      const bytes = await copyEntry(entry, null, MAX_METADATA_ENTRY, progress, true);
      if (isNovel) {
        // Retain only parsed objects, not a second copy of every book JSON.
        preparsedNovels.push(JSON.parse(bytes.toString('utf8')));
      } else metadataEntries.set(name, bytes);
    }
    const required = isV2
      ? [
          ...(sections.plugins ? ['plugins.zip'] : []),
          ...(sections.downloadedFiles ? ['novel-files.zip'] : []),
        ]
      : ['download.zip'];
    for (const archive of required) {
      if (!outer.has(prefix + archive) && !metadata.has(archive))
        throw new Error('Backup sem ' + archive);
      // The in-memory parser only processes metadata, never actual downloaded data.
      metadataEntries.set(archive, Buffer.alloc(0));
    }
    const restored = parseBackupEntries(metadataEntries, {
      streamedArchives: true, preparsedNovels,
    });
    // Keep every Android novel's offline assets, even when it is not a
    // favorite; only orphaned files without any novel record are skipped.
    const androidLibrary = !restored.isDesktopBackup && sections.library;
    const libraryNovelKeys = new Set(restored.state.novels.map(novel =>
      novel.pluginId + '/' + novel.id));
    const libraryNovelIds = new Set(restored.state.novels.map(novel => novel.id));
    // During repeated daily imports, small identical HTML, covers and
    // plugin files can be CRC-verified and reused without writing a temp
    // file first. Large payloads still use bounded disk streams.
    const contentStore = new DiskFiles(contentDirectory);
    const verifiedHashes = new Set();
    // A prior logical path is only a hint. Never skip CRC/SHA verification
    // of the incoming entry or trust an old hash without checking its blob.
    async function verifyExisting(hash) {
      if (verifiedHashes.has(hash)) return true;
      try {
        const digest = createHash('sha256');
        for await (const chunk of fs.createReadStream(path.join(contentDirectory, hash)))
          digest.update(chunk);
        const valid = digest.digest('hex') === hash;
        if (valid) verifiedHashes.add(hash);
        return valid;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return false;
      }
    }
    const store = async (name, entry) => {
      safePath(name);
      if (entry.uncompressedSize <= SMALL_ENTRY) {
        const bytes = await copyEntry(entry, null, SMALL_ENTRY, progress, true);
        const hash = createHash('sha256').update(bytes).digest('hex');
        if (!verifiedHashes.has(hash)) {
          let existed = true;
          try { fs.statSync(path.join(contentDirectory, hash)); }
          catch (error) {
            if (error.code !== 'ENOENT') throw error;
            existed = false;
          }
          contentStore.write(bytes);
          if (!existed) importedNewHashes.add(hash);
          verifiedHashes.add(hash);
        }
        restored.state.files[name] = '@file:' + hash;
        return;
      }
      const hint = Object.hasOwn(existingFiles, name) ? existingFiles[name] : null;
      if (typeof hint === 'string' && /^@file:[a-f0-9]{64}$/.test(hint)) {
        const expected = hint.slice(6);
        let matchesSize = false;
        try {
          const info = await fs.promises.stat(path.join(contentDirectory, expected));
          matchesSize = info.isFile() && info.size === entry.uncompressedSize;
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (matchesSize) {
          const hash = await copyEntry(entry, null, Number.MAX_SAFE_INTEGER, progress);
          if (verifiedHashes.has(hash) || (hash === expected && await verifyExisting(hash))) {
            restored.state.files[name] = '@file:' + hash;
            return;
          }
          // Changed or damaged data: extract normally on a second pass.
        }
      }
      const tmp = path.join(workspace, randomUUID());
      const hash = await copyEntry(entry, tmp, Number.MAX_SAFE_INTEGER, progress);
      const target = path.join(contentDirectory, hash);
      // Re-importing an identical immutable object must not overwrite it.
      // This also keeps its mtime stable and avoids touching shared chapters.
      let alreadyPresent = verifiedHashes.has(hash);
      let existedBefore = alreadyPresent;
      if (!alreadyPresent) {
        try {
          const existing = createHash('sha256');
          for await (const chunk of fs.createReadStream(target)) existing.update(chunk);
          existedBefore = true;
          alreadyPresent = existing.digest('hex') === hash;
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
      }
      if (alreadyPresent) {
        await fs.promises.unlink(tmp);
      } else {
        await fs.promises.rename(tmp, target);
        if (!existedBefore) importedNewHashes.add(hash);
      }
      verifiedHashes.add(hash);
      restored.state.files[name] = '@file:' + hash;
    };
    const importArchive = async (archive, base) => {
      const chosen = outer.get(prefix + archive) || metadata.get(archive);
      if (!chosen) throw new Error('Backup sem ' + archive);
      const nestedFile = await stageNested(chosen, randomUUID() + '.zip');
      let indexed;
      try {
        indexed = await openIndexedArchive(nestedFile, budget);
        for (const [name, entry] of indexed.entries) {
          const target = base ? base + name : name;
          if (androidLibrary && target.startsWith('Novels/')) {
            const relative = target.slice('Novels/'.length);
            const [pluginId, novelId] = relative.split('/');
            if (!libraryNovelKeys.has(pluginId + '/' + novelId)) continue;
          }
          if (base || target.startsWith('Novels/') || target.startsWith('Plugins/'))
            await store(target, entry);
        }
      } finally {
        try { await indexed?.close(); }
        finally { await fs.promises.rm(nestedFile, { force: true }); }
      }
    };
    if (isV2) {
      if (sections.plugins) await importArchive('plugins.zip', 'Plugins/');
      if (sections.downloadedFiles) await importArchive('novel-files.zip', 'Novels/');
    } else {
      await importArchive('download.zip', '');
    }
    if (sections.library) {
      for (const [name, entry] of metadata)
        if (name.startsWith('Covers/') &&
            (!androidLibrary || libraryNovelIds.has(Number(name.slice(7)))))
          await store(name, entry);
    }
    validateState(restored.state);
    restored.newBlobHashes = [...importedNewHashes];
    completed = true;
    return restored;
  } finally {
    try {
      if (!completed && !deferCleanup)
        await new DiskFiles(contentDirectory).cleanupImported([...importedNewHashes]);
    } finally {
      try {
        // Close archive handles before removing scratch files (Windows
        // requires this even when an import fails before metadata parsing).
        try { await Promise.all(openArchives.map(indexed => indexed.close())); }
        finally {
          if (readWorkspace !== workspace)
            await fs.promises.rm(readWorkspace, { recursive: true, force: true });
        }
      } finally {
        await fs.promises.rm(workspace, { recursive: true, force: true });
      }
    }
  }
}

module.exports = { ZipWriter, exportBackup, importBackup, MAX_ENTRIES };
