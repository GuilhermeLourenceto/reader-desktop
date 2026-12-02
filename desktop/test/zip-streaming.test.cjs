const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash, randomBytes } = require('node:crypto');
const { DiskFiles } = require('../src/storage.cjs');
const { emptyState, parseBackup } = require('../dist/backup.cjs');
const { ZipWriter, exportBackup, importBackup } = require('../dist/zipStreaming.cjs');
const AdmZip = require('adm-zip');
const { planRestore } = require('../src/restorePlan.cjs');

test('streaming ZIP64 round trip retains source code, offline content and reading progress', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-streaming-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new DiskFiles(path.join(root, 'content'));
  const html = Buffer.from('<p>Offline chapter</p>'.repeat(12000));
  const picture = randomBytes(2 * 1024 * 1024);
  const files = store.import({
    'Novels/reader/7/9/index.html': html.toString('base64'),
    'Novels/reader/7/9/0.png': picture.toString('base64'),
    'Plugins/reader/index.js': Buffer.from('exports.default = {}').toString('base64'),
    'Covers/7': Buffer.from('cover').toString('base64'),
  });
  const state = {
    ...emptyState(),
    novels: [{
      id: 7, pluginId: 'reader', name: 'Book', path: '/book', inLibrary: true,
      chapters: [{
        id: 9, novelId: 7, path: '/chapter', name: 'Chapter',
        isDownloaded: true, progress: 42, bookmark: true,
      }],
    }],
    categories: [{ id: 3, name: 'Favorites', novelIds: [7] }],
    plugins: [{ id: 'reader', url: 'https://example.org/reader.js' }],
    repositories: ['https://example.org/repository.json'],
    pluginStorage: { 'plugin_db:reader_DB_a': '{"saved":true}' },
    settings: { desktopTheme: 'oled' },
    files,
  };
  const archive = path.join(root, 'backup.zip');
  assert.deepEqual(await exportBackup({
    state, contentDirectory: store.directory, filename: archive,
  }), { missingCount: 0 });
  // ZIP64 archives also remain readable by the existing in-memory tools.
  const metadata = parseBackup(fs.readFileSync(archive));
  assert.equal(metadata.state.novels[0].chapters[0].progress, 42);
  const output = await importBackup({
    filename: archive, contentDirectory: store.directory,
  });
  assert.deepEqual(output.state.novels, state.novels);
  assert.deepEqual(output.state.plugins, state.plugins);
  assert.deepEqual(output.state.repositories, state.repositories);
  assert.deepEqual(output.state.pluginStorage, state.pluginStorage);
  assert.deepEqual(output.state.files, state.files);
  assert.deepEqual(store.read(output.state.files['Novels/reader/7/9/0.png']), picture);
  const immutable = path.join(store.directory, files['Novels/reader/7/9/0.png'].slice(6));
  const originalMtime = fs.statSync(immutable).mtimeMs;
  await importBackup({ filename: archive, contentDirectory: store.directory });
  assert.equal(fs.statSync(immutable).mtimeMs, originalMtime);
});

test('metadata-only streaming backup omits offline files and keeps cover and progress', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-stream-meta-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new DiskFiles(path.join(root, 'content'));
  const state = {
    ...emptyState(),
    novels: [{ id: 2, pluginId: 'site', path: '/book', name: 'Book',
      chapters: [{ id: 3, path: '/chapter', name: 'Chapter',
        progress: 80, isDownloaded: true }] }],
    files: store.import({
      'Novels/site/2/3/index.html': Buffer.from('chapter').toString('base64'),
      'Novels/site/2/cover.png': Buffer.from('cover').toString('base64'),
    }),
  };
  const archive = path.join(root, 'backup.zip');
  await exportBackup({ state, contentDirectory: store.directory,
    filename: archive, includeDownloads: false });
  const parsed = await importBackup({ filename: archive,
    contentDirectory: store.directory });
  assert.equal(parsed.sections.downloadedFiles, false);
  assert.equal(parsed.state.novels[0].chapters[0].isDownloaded, false);
  assert.equal(parsed.state.novels[0].chapters[0].progress, 80);
  assert.equal(parsed.state.files['Covers/2'], state.files['Novels/site/2/cover.png']);
  assert.equal(Object.keys(parsed.state.files).length, 1);
});

test('over-512-MiB offline chapter uses disk streams instead of a global ZIP limit',
  { skip: process.env.READER_LARGE_BACKUP_TEST !== '1' },
  async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-stream-640m-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const store = new DiskFiles(path.join(root, 'content'));
    const block = randomBytes(1024 * 1024);
    const filename = path.join(root, 'source.bin');
    const hasher = createHash('sha256');
    const fd = fs.openSync(filename, 'wx');
    try {
      for (let i = 0; i < 530; i++) {
        fs.writeSync(fd, block);
        hasher.update(block);
      }
    } finally {
      fs.closeSync(fd);
    }
    const hash = hasher.digest('hex');
    fs.renameSync(filename, path.join(store.directory, hash));
    const state = {
      ...emptyState(),
      novels: [{ id: 1, name: 'Offline', path: '/book', pluginId: 'site',
        chapters: [{ id: 2, name: 'Chapter', path: '/ch', isDownloaded: true }] }],
      files: { 'Novels/site/1/2/index.html': '@file:' + hash },
    };
    const archive = path.join(root, 'large.zip');
    await exportBackup({ state, filename: archive, contentDirectory: store.directory });
    const result = await importBackup({ filename: archive,
      contentDirectory: store.directory });
    assert.equal(result.state.files['Novels/site/1/2/index.html'], '@file:' + hash);
    assert.equal(result.state.novels[0].chapters[0].isDownloaded, true);
  });

function androidZip(root, members) {
  const output = path.join(root, 'android.zip');
  const zip = new AdmZip();
  for (const [name, data] of Object.entries(members))
    zip.addFile(name, Buffer.isBuffer(data) ? data : Buffer.from(JSON.stringify(data)));
  fs.writeFileSync(output, zip.toBuffer());
  return output;
}

test('Android v2 settings-only ZIP maps supported appearance but preserves Desktop-only options', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-android-settings-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const filename = androidZip(root, {
    'Version.json': { appVersion: '2.1.4', formatVersion: 2,
      sections: { library: false, settings: true, plugins: false, downloadedFiles: false } },
    'Setting.json': {
      THEME_MODE: 'dark', APP_LOCALE: 'ja', APP_THEME_ID: 104,
      LIBRARY_SETTINGS: '{"incognitoMode":false}',
      CHAPTER_READER_SETTINGS: '{"fontSize":18}',
    },
  });
  const dir = path.join(root, 'content');
  fs.mkdirSync(dir);
  const restored = await importBackup({ filename, contentDirectory: dir });
  assert.equal(restored.sections.library, false);
  assert.deepEqual(restored.state.novels, []);
  assert.deepEqual(restored.state.plugins, []);
  const current = {
    ...emptyState(),
    novels: [{ id: 3, pluginId: 'local', path: '/book', name: 'Existing', chapters: [] }],
    settings: { desktopTheme: 'oled', desktopPalette: 'lavender',
      desktopReaderTheme: 'app', desktopInterfaceLanguage: 'pt-BR',
      desktopReaderAutoHide: false, desktopReaderHideDelay: 7.4,
      desktopOnboardingCompleted: true },
  };
  const plan = planRestore(current, restored);
  assert.equal(plan.next.novels.length, 1);
  assert.equal(plan.next.settings.desktopTheme, 'dark');
  assert.equal(plan.next.settings.desktopInterfaceLanguage, 'ja');
  assert.equal(plan.next.settings.desktopReaderAutoHide, false);
  assert.equal(plan.next.settings.desktopReaderHideDelay, 7.4);
  assert.equal(plan.next.settings.desktopPalette, 'lavender');
  assert.equal(plan.next.settings.desktopReaderTheme, 'app');
  assert.equal(plan.next.settings.THEME_MODE, 'dark');
});

test('Android v2 plugins-only ZIP does not need library or novel-files.zip', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-android-plugins-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const plugins = new AdmZip();
  plugins.addFile('source/index.js', Buffer.from('module.exports = {}'));
  const filename = androidZip(root, {
    'Version.json': { appVersion: '2.1.4', formatVersion: 2,
      sections: { library: false, settings: false, plugins: true, downloadedFiles: false } },
    'Plugins.json': [{ id: 'source', url: 'https://example.org/source.js' }],
    'plugins.zip': plugins.toBuffer(),
  });
  const dir = path.join(root, 'content');
  fs.mkdirSync(dir);
  const restored = await importBackup({ filename, contentDirectory: dir });
  assert.equal(restored.sections.plugins, true);
  assert.equal(restored.state.plugins.length, 1);
  assert.match(restored.state.files['Plugins/source/index.js'], /^@file:/);
  assert.deepEqual(restored.missingSections, []);
});

test('Android v2 library without downloaded files keeps local categories when absent', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-android-library-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const filename = androidZip(root, {
    'Version.json': { appVersion: '2.1.4', formatVersion: 2,
      sections: { library: true, settings: false, plugins: false, downloadedFiles: false } },
    'NovelAndChapters/5.json': { id: 5, pluginId: 'site', name: 'From Android',
      path: '/book', inLibrary: true,
      chapters: [{ id: 6, path: '/chapter', name: 'Chapter',
        progress: 60, isDownloaded: false }] },
  });
  const dir = path.join(root, 'content');
  fs.mkdirSync(dir);
  const restored = await importBackup({ filename, contentDirectory: dir });
  assert.deepEqual(restored.missingSections, ['categories']);
  const current = { ...emptyState(),
    categories: [{ id: 1, name: 'Existing category', novelIds: [] }] };
  const plan = planRestore(current, restored);
  assert.equal(plan.next.novels.length, 1);
  assert.deepEqual(plan.next.categories, current.categories);
  assert.equal(plan.next.novels[0].chapters[0].progress, 60);
});

test('Android legacy ZIP without Version.json is still importable', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-android-legacy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const files = new AdmZip();
  files.addFile('Novels/site/5/6/index.html', Buffer.from('<p>Legacy offline</p>'));
  const filename = androidZip(root, {
    'NovelAndChapters/5.json': { id: 5, pluginId: 'site',
      path: '/legacy', name: 'Legacy', chapters: [{ id: 6, path: '/chapter',
        name: 'Chapter', isDownloaded: true }] },
    'Category.json': [],
    'Setting.json': {},
    'Plugins.json': [],
    'download.zip': files.toBuffer(),
  });
  const dir = path.join(root, 'content');
  fs.mkdirSync(dir);
  const restored = await importBackup({ filename, contentDirectory: dir });
  assert.equal(restored.state.novels.length, 1);
  assert.equal(restored.state.novels[0].name, 'Legacy');
  assert.match(restored.state.files['Novels/site/5/6/index.html'], /^@file:/);
  assert.equal(restored.sections.downloadedFiles, true);
});

test('partial Android backup ignores invalid JSON in unselected sections', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-android-ignore-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = androidZip(root, {
    'Version.json': { appVersion: '2.1.4', formatVersion: 2,
      sections: { library: false, settings: true, plugins: false, downloadedFiles: false } },
    'Setting.json': { THEME_MODE: 'dark' },
    'NovelAndChapters/123.json': Buffer.from('{invalid and unselected}'),
    'Plugins.json': Buffer.from('{invalid and unselected}'),
  });
  const contentDirectory = path.join(root, 'content');
  fs.mkdirSync(contentDirectory);
  const restored = await importBackup({ filename: file, contentDirectory });
  assert.deepEqual(restored.state.novels, []);
  assert.deepEqual(restored.state.plugins, []);
  assert.equal(restored.state.settings.THEME_MODE, 'dark');
});

test('malformed legacy Version.json uses Android v1 fallback when download.zip exists', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-android-oldmanifest-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const files = new AdmZip();
  files.addFile('Novels/source/1/2/index.html', Buffer.from('Old downloaded chapter'));
  const file = androidZip(root, {
    'Version.json': Buffer.from('malformed legacy manifest'),
    'NovelAndChapters/1.json': { id: 1, name: 'Legacy book',
      pluginId: 'source', path: '/book', chapters: [{ id: 2, name: 'Chapter',
        path: '/chapter', isDownloaded: true }] },
    'Category.json': [], 'Setting.json': {}, 'Plugins.json': [],
    'download.zip': files.toBuffer(),
  });
  const contentDirectory = path.join(root, 'content');
  fs.mkdirSync(contentDirectory);
  const restored = await importBackup({ filename: file, contentDirectory });
  assert.equal(restored.state.novels.length, 1);
  assert.equal(restored.state.novels[0].chapters[0].isDownloaded, true);
  assert.match(restored.state.files['Novels/source/1/2/index.html'], /^@file:/);
});

test('streaming exporter emits Android-readable appearance keys without changing local-only options', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-preference-export-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const state = {
    ...emptyState(),
    settings: {
      desktopInterfaceLanguage: 'pt-BR', desktopTheme: 'oled',
      desktopPalette: 'lavender', desktopReaderAutoHide: false,
      desktopReaderHideDelay: 8.2, CUSTOM_ACCENT_COLOR: '#112233',
    },
  };
  const filename = path.join(root, 'backup.zip');
  await exportBackup({ filename, state, contentDirectory: root });
  const zip = new AdmZip(fs.readFileSync(filename));
  const settings = JSON.parse(zip.readAsText('Setting.json'));
  assert.equal(settings.APP_LOCALE, 'pt-BR');
  assert.equal(settings.THEME_MODE, 'dark');
  assert.equal(settings.AMOLED_BLACK, true);
  assert.equal(settings.APP_THEME_ID, undefined, 'custom Android accent must not be overwritten');
  assert.equal(settings.CUSTOM_ACCENT_COLOR, '#112233');
  assert.equal('desktopReaderAutoHide' in settings, false);
  assert.equal('desktopReaderHideDelay' in settings, false);
  const version = JSON.parse(zip.readAsText('Version.json'));
  assert.equal(version.desktopState.originalSettings.desktopReaderAutoHide, false);
  assert.equal(version.desktopState.originalSettings.desktopReaderHideDelay, 8.2);
  assert.equal(state.settings.APP_LOCALE, undefined);
  const restored = await importBackup({ filename, contentDirectory: root });
  assert.equal(restored.isDesktopBackup, true);
});

test('streaming export never removes a foreign destination temporary file', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-export-isolated-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new DiskFiles(path.join(root, 'content'));
  const filename = path.join(root, 'backup.zip');
  const foreign = filename + '.tmp';
  fs.writeFileSync(foreign, 'foreign staging data');
  await exportBackup({ state: emptyState(), contentDirectory: store.directory, filename });
  assert.equal(fs.readFileSync(foreign, 'utf8'), 'foreign staging data');
  const valid = fs.readFileSync(filename);
  const bad = { ...emptyState(), files: { 'Plugins/site/index.js': '@file:' + 'f'.repeat(64) } };
  await assert.rejects(exportBackup({ state: bad, contentDirectory: store.directory, filename }));
  assert.deepEqual(fs.readFileSync(filename), valid);
  assert.equal(fs.readFileSync(foreign, 'utf8'), 'foreign staging data');
  assert.deepEqual(fs.readdirSync(root).filter(n => n.startsWith('.reader-backup-')), []);
});

test('streaming import does not require a fixed free-space reserve or a working statfs probe', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-space-probe-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new DiskFiles(path.join(root, 'content'));
  const archive = path.join(root, 'backup.zip');
  const state = { ...emptyState(), files: store.import({
    'Plugins/test/index.js': Buffer.from('exports.default = {}').toString('base64'),
  }) };
  await exportBackup({ state, contentDirectory: store.directory, filename: archive });
  for (const probe of [
    () => ({ type: 0n, bsize: 4096n, bavail: 1n }),
    () => { throw Object.assign(new Error('Unsupported probe'), { code: 'ENOSYS' }); },
  ]) {
    const mocked = t.mock.method(fs, 'statfsSync', probe);
    try {
      const restored = await importBackup({ filename: archive, contentDirectory: store.directory });
      assert.deepEqual(restored.state.files, state.files);
    } finally { mocked.mock.restore(); }
  }
});

test('sequential destination staging exports an Android-readable ZIP and leaves no workspace', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-sequential-export-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const contentDirectory = path.join(root, 'content');
  const store = new DiskFiles(contentDirectory);
  const state = { ...emptyState(), files: store.import({
    'Plugins/test/index.js': Buffer.from('exports.default = {}').toString('base64'),
  }) };
  const filename = path.join(root, 'backup.zip');
  await exportBackup({ state, contentDirectory, filename, forceSequentialDestination: true });
  assert.deepEqual((await importBackup({ filename, contentDirectory })).state.files, state.files);
  assert.equal(parseBackup(fs.readFileSync(filename)).state.files['Plugins/test/index.js'], Buffer.from('exports.default = {}').toString('base64'));
  assert.deepEqual(fs.readdirSync(root).sort(), ['backup.zip', 'content']);
});

test('wrapped Android settings-only ZIP with unrelated files remains importable', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-wrapped-extra-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const contentDirectory = new DiskFiles(path.join(root, 'content')).directory;
  const filename = path.join(root, 'android.zip');
  const inner = new AdmZip();
  inner.addFile('Version.json', Buffer.from(JSON.stringify({ formatVersion: 2, sections: { library: false, settings: true, plugins: false, downloadedFiles: false } })));
  inner.addFile('Setting.json', Buffer.from('{"APP_LOCALE":"pt-BR"}'));
  const wrapper = new AdmZip();
  wrapper.addFile('Backup/data.zip', inner.toBuffer());
  wrapper.addFile('Backup/README.txt', Buffer.from('unrelated'));
  wrapper.addFile('.DS_Store', Buffer.from('unrelated'));
  fs.writeFileSync(filename, wrapper.toBuffer());
  const restored = await importBackup({ filename, contentDirectory });
  assert.equal(restored.state.settings.APP_LOCALE, 'pt-BR');
  assert.deepEqual(restored.state.files, {});
});

test('local export staging failure falls back to a seekable destination without deleting the previous backup', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-sequential-fallback-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const contentDirectory = new DiskFiles(path.join(root, 'content')).directory;
  const filename = path.join(root, 'backup.zip');
  fs.writeFileSync(filename, 'old backup');
  const original = fs.promises.mkdtemp.bind(fs.promises);
  const mocked = t.mock.method(fs.promises, 'mkdtemp', async (prefix, ...args) => {
    if (prefix === path.join(os.tmpdir(), '.reader-backup-'))
      throw Object.assign(new Error('Temporary volume is full'), { code: 'ENOSPC' });
    return original(prefix, ...args);
  });
  try {
    await exportBackup({ state: emptyState(), contentDirectory, filename, forceSequentialDestination: true });
    assert.deepEqual((await importBackup({ filename, contentDirectory })).state.novels, []);
    assert.deepEqual(fs.readdirSync(root).sort(), ['backup.zip', 'content']);
  } finally { mocked.mock.restore(); }
});

test('streaming export uses Android text genres and restores the original Desktop array', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-genres-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const contentDirectory = new DiskFiles(path.join(root, 'content')).directory;
  const filename = path.join(root, 'genres.zip');
  const state = { ...emptyState(), novels: [{ id: 1, pluginId: 'source', name: 'Book',
    path: '/book', genres: ['Fantasy', 'Action'], chapters: [] }] };
  await exportBackup({ state, contentDirectory, filename });
  const zip = new AdmZip(filename);
  assert.equal(JSON.parse(zip.readAsText('NovelAndChapters/1.json')).genres, 'Fantasy, Action');
  assert.deepEqual((await importBackup({ filename, contentDirectory })).state.novels[0].genres, state.novels[0].genres);
});

test('ZIP destination write failure destroys upstream streams without publishing an archive', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-stream-write-failure-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { Readable } = require('node:stream');
  const writer = await new ZipWriter(path.join(root, 'staging.zip')).open();
  let chunks = 0;
  const input = new Readable({
    read() {
      if (++chunks <= 100) this.push(randomBytes(64 * 1024));
      else this.push(null);
    },
  });
  const write = writer.write.bind(writer);
  let writes = 0;
  writer.write = async data => {
    if (++writes > 1) throw Object.assign(new Error('Disconnected volume'), { code: 'EIO' });
    return write(data);
  };
  try {
    await assert.rejects(writer.add('chapter.html', () => input, true), /Disconnected volume/);
    assert.equal(input.destroyed, true);
  } finally { await writer.abort(); }
});

test('bounded ZIP buffer path is readable by both legacy and streaming readers', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-fast-json-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const filename = path.join(root, 'buffer.zip');
  const writer = await new ZipWriter(filename).open();
  const unicode = Buffer.from(JSON.stringify({ title: '日本語 português 😀' }));
  await writer.addBuffer('novel.json', unicode, true);
  await writer.addBuffer('empty.txt', Buffer.alloc(0), false);
  await writer.addBuffer('large.txt', Buffer.alloc(300 * 1024, 65), true);
  await writer.finish();
  const zip = new AdmZip(filename);
  assert.deepEqual(zip.getEntry('novel.json').getData(), unicode);
  assert.equal(zip.getEntry('empty.txt').getData().length, 0);
  assert.equal(zip.getEntry('large.txt').getData().length, 300 * 1024);
});
test('small identical offline blobs are verified without creating extracted temporary files', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-small-repeat-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new DiskFiles(path.join(root, 'content'));
  const data = Buffer.from('<p>Offline</p>');
  const ref = store.write(data);
  const filename = path.join(root, 'backup.zip');
  const state = { ...emptyState(), files: { 'Plugins/site/index.js': ref, 'Plugins/site/extra.js': ref } };
  await exportBackup({ state, filename, contentDirectory: store.directory });
  const original = fs.createWriteStream;
  let temporaryPayloads = 0;
  const mock = t.mock.method(fs, 'createWriteStream', (name, ...args) => {
    if (/^[a-f0-9-]{36}$/i.test(path.basename(name))) temporaryPayloads++;
    return original(name, ...args);
  });
  try {
    const restored = await importBackup({ filename, contentDirectory: store.directory });
    assert.deepEqual(restored.state.files, state.files);
    assert.deepEqual(restored.newBlobHashes, []);
    assert.equal(temporaryPayloads, 0);
  } finally { mock.mock.restore(); }
});
test('local cover uses Android storage-relative path while Desktop keeps its exact metadata', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-cover-uri-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new DiskFiles(path.join(root, 'content'));
  const filename = path.join(root, 'backup.zip');
  const state = { ...emptyState(), novels: [{ id: 5, pluginId: 'site', name: 'Book', path: '/book', chapters: [] }],
    files: { 'Covers/5': store.write(Buffer.from('cover')) } };
  await exportBackup({ state, filename, contentDirectory: store.directory });
  assert.equal(JSON.parse(new AdmZip(filename).readAsText('NovelAndChapters/5.json')).cover, '/Novels/site/5/cover.png');
  assert.deepEqual((await importBackup({ filename, contentDirectory: store.directory })).state.novels, state.novels);
});

test('daily large-file restore avoids temporary payloads only for verified unchanged bytes', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-large-repeat-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new DiskFiles(path.join(root, 'content'));
  const data = randomBytes(512 * 1024);
  const ref = store.write(data);
  const key = 'Plugins/site/asset.png';
  const filename = path.join(root, 'backup.zip');
  await exportBackup({ state: { ...emptyState(), files: { [key]: ref } },
    filename, contentDirectory: store.directory });
  const original = fs.createWriteStream;
  let payloadWrites = 0;
  const mock = t.mock.method(fs, 'createWriteStream', (name, ...args) => {
    if (/^[a-f0-9-]{36}$/i.test(path.basename(name))) payloadWrites++;
    return original(name, ...args);
  });
  const input = { filename, contentDirectory: store.directory, existingFiles: { [key]: ref } };
  try {
    const same = await importBackup(input);
    assert.equal(same.state.files[key], ref);
    assert.equal(payloadWrites, 0);
    const corrupt = Buffer.from(data);
    corrupt[0] ^= 1;
    fs.writeFileSync(path.join(store.directory, ref.slice(6)), corrupt);
    const repaired = await importBackup(input);
    assert.equal(repaired.state.files[key], ref);
    assert.equal(payloadWrites, 1);
    assert.deepEqual(store.read(ref), data);
    const changed = store.write(randomBytes(data.length));
    const restored = await importBackup({ ...input, existingFiles: { [key]: changed } });
    assert.equal(restored.state.files[key], ref);
    assert.equal(payloadWrites, 2);
  } finally { mock.mock.restore(); }
});

test('streaming pin metadata round trip does not add a field to the Android record', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-pinned-backup-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new DiskFiles(path.join(root, 'content'));
  const filename = path.join(root, 'backup.zip');
  const state = { ...emptyState(), novels: [{ id: 2, pluginId: 'site', name: 'Pinned',
    path: '/book', chapters: [], desktopPinned: true }] };
  await exportBackup({ state, filename, contentDirectory: store.directory });
  assert.equal(Object.hasOwn(JSON.parse(new AdmZip(filename).readAsText('NovelAndChapters/2.json')), 'desktopPinned'), false);
  assert.deepEqual((await importBackup({ filename, contentDirectory: store.directory })).state.novels, state.novels);
});

test('remote input with unknown free capacity attempts a sequential local copy', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-remote-capacity-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new DiskFiles(path.join(root, 'content'));
  const filename = path.join(root, 'backup.zip');
  await exportBackup({ state: emptyState(), filename, contentDirectory: store.directory });
  const original = fs.statfsSync;
  const capacity = t.mock.method(fs, 'statfsSync', (name, ...args) => {
    if (name === filename) return { type: 0x65735546n, bsize: 4096n, bavail: 0n };
    if (String(name).includes('.reader-import-')) throw Object.assign(Error('unsupported'), { code: 'ENOSYS' });
    return original(name, ...args);
  });
  const originalWrite = fs.createWriteStream;
  let sequentialCopies = 0;
  const writes = t.mock.method(fs, 'createWriteStream', (name, ...args) => {
    if (path.basename(name) === 'source.zip') sequentialCopies++;
    return originalWrite(name, ...args);
  });
  try {
    await importBackup({ filename, contentDirectory: store.directory });
    assert.equal(sequentialCopies, 1);
    assert.equal(fs.readdirSync(store.directory).length, 0);
  } finally { writes.mock.restore(); capacity.mock.restore(); }
});

test('large ZIP comments and small stored/deflated entries import through the bounded reader', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-comment-zip-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new DiskFiles(path.join(root, 'content'));
  const filename = path.join(root, 'android.zip');
  const zip = new AdmZip();
  zip.addFile('Version.json', Buffer.from(JSON.stringify({ formatVersion: 2,
    sections: { library: false, settings: true, plugins: false, downloadedFiles: false } })));
  zip.addFile('Setting.json', Buffer.from('{"APP_LOCALE":"en"}'));
  zip.addZipComment('Android archive comment '.repeat(1000));
  zip.writeZip(filename);
  const restored = await importBackup({ filename, contentDirectory: store.directory });
  assert.equal(restored.state.settings.APP_LOCALE, 'en');
  assert.deepEqual(fs.readdirSync(store.directory), []);
});

test('bounded small-entry reader still rejects a damaged stored payload by CRC', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-small-crc-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new DiskFiles(path.join(root, 'content'));
  const filename = path.join(root, 'corrupt.zip');
  const writer = await new ZipWriter(filename).open();
  const manifest = Buffer.from(JSON.stringify({ formatVersion: 2,
    sections: { library: false, settings: true, plugins: false, downloadedFiles: false } }));
  const settings = Buffer.from('{"APP_LOCALE":"en"}');
  await writer.addBuffer('Version.json', manifest, false);
  await writer.addBuffer('Setting.json', settings, false);
  await writer.finish();
  const bytes = fs.readFileSync(filename);
  const offset = bytes.indexOf(settings);
  assert.ok(offset > 0);
  bytes[offset + settings.indexOf('en')] = 0x66;
  fs.writeFileSync(filename, bytes);
  await assert.rejects(importBackup({ filename, contentDirectory: store.directory }), /CRC/i);
  assert.deepEqual(fs.readdirSync(store.directory), []);
});

test('per-export cache verifies shared small blobs once and never persists between backups', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-shared-export-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new DiskFiles(path.join(root, 'content'));
  const reference = store.write(Buffer.from('shared payload'));
  const state = { ...emptyState(), files: Object.fromEntries(
    Array.from({ length: 100 }, (_, i) => ['Plugins/test/' + i + '.js', reference])) };
  const filename = path.join(root, 'backup.zip');
  const actualOpen = fs.promises.open.bind(fs.promises);
  const target = path.join(store.directory, reference.slice(6));
  let reads = 0;
  const mock = t.mock.method(fs.promises, 'open', (name, ...args) => {
    if (name === target) reads++;
    return actualOpen(name, ...args);
  });
  try {
    await exportBackup({ state, contentDirectory: store.directory, filename });
    assert.equal(reads, 1);
    const imported = await importBackup({ filename, contentDirectory: store.directory });
    assert.deepEqual(imported.state.files, state.files);
    const previous = fs.readFileSync(filename);
    fs.writeFileSync(target, 'damaged');
    await assert.rejects(exportBackup({ state, contentDirectory: store.directory, filename }), /SHA-256/);
    assert.deepEqual(fs.readFileSync(filename), previous);
  } finally { mock.mock.restore(); }
});
