// Opt-in, disposable archive scale and daily transfer test. Never use userData.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { randomBytes, createHash } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { spawnSync } = require('node:child_process');
const { DiskFiles } = require('../src/storage.cjs');
const { planRestore } = require('../src/restorePlan.cjs');
const { backupHeapMiB } = require('../src/backupJobs.cjs');
const { emptyState } = require('../dist/backup.cjs');

const full = process.argv.includes('--full');
const BOOKS = full ? 80000 : 1000;
const CHAPTERS = 6;
const IMAGES = full ? 768 : 4;
const IMAGE_BYTES = 4 * 1024 * 1024;
const MiB = 1024 * 1024;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-archive-scale-'));
const stats = {};
const step = async (name, fn) => {
  const start = performance.now();
  const result = await fn();
  stats[name] = +((performance.now() - start) / 1000).toFixed(2);
  console.log('ARCHIVE SCALE', JSON.stringify({ step: name, seconds: stats[name] }));
  return result;
};
function job(input) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, '../dist/backup-worker.cjs'), {
      workerData: input, resourceLimits: { maxOldGenerationSizeMb: backupHeapMiB() },
    });
    let result, error, answered = false;
    worker.on('message', value => {
      if (value.progress) return;
      answered = true;
      if (value.ok) result = value.restored ?? value.result;
      else error = Error(value.message);
    });
    worker.once('error', err => { error = err; });
    worker.once('exit', code => {
      if (error || code !== 0 || !answered) reject(error || Error('Worker exit: ' + code));
      else resolve(result);
    });
  });
}

(async () => {
  const original = new DiskFiles(path.join(root, 'original'));
  const destination = new DiskFiles(path.join(root, 'destination'));
  const state = emptyState();
  const imageRefs = Array.from({ length: Math.min(64, IMAGES) }, () => original.write(randomBytes(IMAGE_BYTES)));
  const cover = original.write(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2r8AAAAASUVORK5CYII=', 'base64'));
  const sharedHtml = original.write(Buffer.from('<p>Offline chapter, even without the original source.</p>'));
  const plugin = 'archive-stress';
  await step('generate_library', () => {
    for (let i = 1; i <= BOOKS; i++) {
      const first = (i - 1) * CHAPTERS + 1;
      const chapters = Array.from({ length: CHAPTERS }, (_, j) => ({
        id: first + j, novelId: i, name: 'Chapter ' + (j + 1), path: '/chapter/' + (j + 1),
        progress: j === 0 ? 41 : 0, bookmark: j === 0,
        unread: true, isDownloaded: j === 0,
      }));
      const prefix = 'Novels/' + plugin + '/' + i + '/' + first + '/';
      state.novels.push({ id: i, pluginId: plugin, path: '/book/' + i,
        name: 'Archive book ' + i, cover: 'https://example.invalid/' + i + '.png',
        inLibrary: i !== BOOKS, chapters });
      state.files['Covers/' + i] = cover;
      state.files[prefix + 'index.html'] = i <= IMAGES
        ? original.write(Buffer.from('<p>Offline image</p><img src="file:///' + prefix + '0.b64.png">'))
        : sharedHtml;
      if (i <= IMAGES) state.files[prefix + '0.b64.png'] = imageRefs[(i - 1) % imageRefs.length];
    }
  });
  const fileCount = Object.keys(state.files).length;
  const expectedEntries = BOOKS + fileCount + 6;
  if (full) assert.ok(expectedEntries > 100000);
  const filename = path.join(root, 'archive.zip');
  const output = await step('full_export', () => job({
    action: 'export', state, filename, contentDirectory: original.directory,
  }));
  assert.equal(output.missingCount, 0);
  const archiveBytes = fs.statSync(filename).size;
  assert.ok(archiveBytes >= IMAGES * IMAGE_BYTES);
  console.log('ARCHIVE SCALE', JSON.stringify({
    books: BOOKS, chapters: BOOKS * CHAPTERS, entries: expectedEntries,
    archiveMiB: +(archiveBytes / MiB).toFixed(2), uniqueLargeBlobs: imageRefs.length,
    workerHeapCeilingMiB: backupHeapMiB(),
  }));
  if (process.env.READER_VERIFY_JAVA_ZIP === '1') {
    await step('independent_java_zipfile', () => {
      const java = spawnSync('java', ['-Xmx512m', path.join(__dirname, 'VerifyArchiveZip.java'),
        filename, String(BOOKS), String(CHAPTERS), String(IMAGES), String(IMAGE_BYTES)],
      { stdio: 'inherit', timeout: 300000 });
      if (java.error) throw java.error;
      assert.equal(java.status, 0, 'Java ZipFile compatibility check failed');
    });
  }
  const restored = await step('initial_import', () => job({
    action: 'import', filename, contentDirectory: destination.directory,
  }));
  assert.equal(restored.state.novels.length, BOOKS);
  assert.equal(restored.state.novels.reduce((count, novel) => count + novel.chapters.length, 0), BOOKS * CHAPTERS);
  assert.equal(Object.keys(restored.state.files).length, fileCount);
  for (const name in state.files) assert.equal(restored.state.files[name], state.files[name], name);
  const unique = new Set(Object.values(state.files));
  await step('verify_all_unique_sha256', () => {
    for (const reference of unique) {
      const actual = createHash('sha256').update(destination.read(reference)).digest('hex');
      assert.equal(actual, reference.slice(6));
    }
  });
  const unchangedMtime = fs.statSync(path.join(destination.directory, imageRefs[0].slice(6))).mtimeMs;
  const repeated = await step('daily_reimport', () => job({
    action: 'import', filename, contentDirectory: destination.directory,
    existingFiles: restored.state.files,
  }));
  assert.deepEqual(repeated.newBlobHashes, []);
  assert.equal(fs.statSync(path.join(destination.directory, imageRefs[0].slice(6))).mtimeMs, unchangedMtime);
  assert.equal(repeated.state.novels.length, BOOKS);
  assert.equal(Object.keys(repeated.state.files).length, fileCount);
  const last = repeated.state.novels[BOOKS - 1];
  assert.equal(last.inLibrary, false);
  assert.equal(last.chapters[0].isDownloaded, true);
  assert.deepEqual(destination.read(repeated.state.files['Novels/' + plugin + '/' + BOOKS + '/' +
    last.chapters[0].id + '/index.html']), destination.read(sharedHtml));
  repeated.state.novels[BOOKS - 1].chapters[0].progress = 73;
  const merged = await step('daily_merge', () => planRestore(restored.state, repeated));
  assert.equal(merged.next.novels.length, BOOKS);
  assert.equal(merged.next.novels[BOOKS - 1].chapters[0].progress, 73);
  assert.equal(merged.next.novels[BOOKS - 1].chapters[0].isDownloaded, true);
  assert.equal(Object.keys(merged.next.files).length, fileCount);
  assert.equal(merged.next.plugins.length, 0);
  console.log('ARCHIVE SCALE RESULT', JSON.stringify({ pass: true, books: BOOKS,
    chapters: BOOKS * CHAPTERS, entries: expectedEntries, archiveMiB: +(archiveBytes / MiB).toFixed(2),
    uniqueBlobs: unique.size, timings: stats }));
})().catch(error => {
  console.error('ARCHIVE SCALE FAILURE', error);
  process.exitCode = 1;
}).finally(() => fs.rmSync(root, { recursive: true, force: true }));
