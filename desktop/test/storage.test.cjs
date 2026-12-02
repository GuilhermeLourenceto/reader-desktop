const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {
  DiskFiles,
  createChapterStaging,
  readState,
  writeState,
  validateState,
} = require('../src/storage.cjs');
const empty = () => ({ novels: [], plugins: [], files: {} });

test('failed content write cleans its temporary file and preserves saved content', t => {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), 'lnreader-write-failure-'),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new DiskFiles(root);
  const ref = store.write(Buffer.from('saved chapter'));
  const original = fs.writeFileSync;
  fs.writeFileSync = () => {
    const error = new Error('disk full');
    error.code = 'ENOSPC';
    throw error;
  };
  try {
    assert.throws(() => store.write(Buffer.from('new chapter')), {
      code: 'ENOSPC',
    });
  } finally {
    fs.writeFileSync = original;
  }
  assert.equal(fs.readdirSync(root).length, 1);
  assert.equal(store.read(ref).toString(), 'saved chapter');
});

test('concurrent backup and app writes of identical content do not share a temporary filename', async t => {
  const { Worker } = require('node:worker_threads');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lnreader-concurrent-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workers = Array.from(
    { length: 4 },
    () =>
      new Promise((resolve, reject) => {
        const worker = new Worker(
          `const {parentPort,workerData}=require('node:worker_threads');const {DiskFiles}=require(workerData.module);const store=new DiskFiles(workerData.root);parentPort.postMessage(store.write(Buffer.alloc(4*1024*1024,42)));`,
          {
            eval: true,
            workerData: { root, module: require.resolve('../src/storage.cjs') },
          },
        );
        worker.once('message', resolve);
        worker.once('error', reject);
        worker.once('exit', code => {
          if (code) reject(new Error('Worker failed'));
        });
      }),
  );
  const refs = await Promise.all(workers);
  assert.equal(new Set(refs).size, 1);
  assert.deepEqual(
    new DiskFiles(root).read(refs[0]),
    Buffer.alloc(4 * 1024 * 1024, 42),
  );
  assert.equal(
    fs.readdirSync(root).filter(name => name.endsWith('.tmp')).length,
    0,
  );
});
test('legacy file data moves to immutable blobs without entering metadata saves', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lnreader-storage-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new DiskFiles(path.join(root, 'content'));
  const content = Buffer.alloc(2 * 1024 * 1024, 42);
  const files = store.import({
    'Novels/source/1/1/index.html': content.toString('base64'),
  });
  assert.ok(JSON.stringify(files).length < 160);
  assert.deepEqual(store.read(Object.values(files)[0]), content);
  const file = path.join(root, 'library.json');
  writeState(file, { ...empty(), files });
  writeState(file, { ...empty(), files, settings: { desktopFontSize: 25 } });
  assert.ok(fs.statSync(file).size < 400);
  assert.equal(fs.readdirSync(store.directory).length, 1);
  assert.deepEqual(store.export(files), {
    'Novels/source/1/1/index.html': content.toString('base64'),
  });
});
test('interrupted metadata writes preserve old state and recover corrupted JSON from backup', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lnreader-recovery-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'library.json');
  writeState(file, { ...empty(), settings: { desktopFontSize: 21 } });
  writeState(file, { ...empty(), settings: { desktopFontSize: 24 } });
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (to === file) throw new Error('Simulated write failure');
    return rename(from, to);
  };
  try {
    assert.throws(
      () => writeState(file, { ...empty(), settings: { desktopFontSize: 30 } }),
      /Simulated/,
    );
  } finally {
    fs.renameSync = rename;
  }
  assert.equal(
    JSON.parse(fs.readFileSync(file, 'utf8')).settings.desktopFontSize,
    24,
  );
  fs.writeFileSync(file, '{broken');
  const restored = readState(file, empty);
  assert.equal(restored.recovered, true);
  assert.equal(restored.state.settings.desktopFontSize, 24);
  assert.ok(
    fs.readdirSync(root).some(name => name.startsWith('library.json.corrupt-')),
  );
  fs.writeFileSync(file, '{broken');
  fs.writeFileSync(file + '.bak', '{also broken');
  fs.writeFileSync(file + '.tmp', '{unfinished');
  assert.throws(() => readState(file, empty), /preservados/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{broken');
});
test('blob integrity failures are detected and an online retry can repair them', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lnreader-integrity-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new DiskFiles(root);
  const data = Buffer.from('chapter');
  const reference = store.write(data);
  fs.writeFileSync(path.join(root, reference.slice(6)), 'damaged');
  assert.throws(() => store.read(reference), /corrompido/);
  assert.equal(store.write(data), reference);
  assert.deepEqual(store.read(reference), data);
  const obsolete = store.write(Buffer.from('obsolete'));
  store.prune({}, { keep: reference });
  assert.deepEqual(store.read(reference), data);
  assert.throws(() => store.read(obsolete), /ENOENT/);
});
test('invalid chapter and category records are rejected before replacing a library', () => {
  assert.throws(
    () =>
      validateState({
        ...empty(),
        settings: { desktopFontSize: { bad: true } },
      }),
    /Configuração/,
  );
  assert.throws(
    () =>
      validateState({
        ...empty(),
        novels: [
          { id: 1, name: 'A', path: '/a', pluginId: 's', chapters: [null] },
        ],
      }),
    /Capítulo/,
  );
  assert.throws(
    () => validateState({ ...empty(), categories: [null] }),
    /Categoria/,
  );
});

test('new reader options are validated before saving', () => {
  const valid = validateState({
    ...empty(),
    settings: { desktopPageStep: 85, desktopPagination: 'pages' },
  });
  assert.equal(valid.settings.desktopPageStep, 85);
  assert.equal(validateState({ ...empty(), settings: { desktopPageStep: 0 } }).settings.desktopPageStep, 0);
  assert.equal(valid.settings.desktopPagination, 'pages');
  assert.throws(
    () => validateState({ ...empty(), settings: { desktopPageStep: -5 } }),
    /desktopPageStep/,
  );
  assert.throws(
    () => validateState({ ...empty(), settings: { desktopPageStep: 200 } }),
    /desktopPageStep/,
  );
  assert.throws(
    () =>
      validateState({
        ...empty(),
        settings: { desktopPagination: 'diagonal' },
      }),
    /desktopPagination/,
  );
});

test('writing an identical backup blob reuses it without replacing the file', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lnreader-idempotent-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new DiskFiles(root);
  const data = Buffer.alloc(1024 * 1024, 77);
  const reference = store.write(data);
  const filename = path.join(root, reference.slice(6));
  const original = fs.statSync(filename);
  assert.equal(store.write(Buffer.from(data)), reference);
  assert.deepEqual(fs.readdirSync(root), [reference.slice(6)]);
  assert.equal(fs.statSync(filename).mtimeMs, original.mtimeMs);
  assert.deepEqual(store.read(reference), data);
});

test('an existing blob with the right name but corrupted bytes is repaired', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lnreader-repair-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new DiskFiles(root);
  const data = Buffer.from('valid chapter data');
  const reference = store.write(data);
  const filename = path.join(root, reference.slice(6));
  // Same size: a stat-only optimization would accidentally trust this file.
  fs.writeFileSync(filename, Buffer.alloc(data.length, 33));
  assert.equal(store.write(data), reference);
  assert.deepEqual(store.read(reference), data);
});

test('reader chrome delay accepts 1 to 10 seconds and remains optional for older profiles', () => {
  for (const seconds of [1, 2.6, 4.2, 10]) {
    assert.equal(validateState({ ...empty(), settings: { desktopReaderHideDelay: seconds } }).settings.desktopReaderHideDelay, seconds);
  }
  assert.deepEqual(validateState({ ...empty(), settings: {} }).settings, {});
  for (const seconds of [0, -1, 10.2, Infinity, '2.6']) {
    assert.throws(() => validateState({ ...empty(), settings: { desktopReaderHideDelay: seconds } }), /desktopReaderHideDelay/);
  }
});

test('cancelled import removes only its new blobs and retains existing library files', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-import-cancel-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new DiskFiles(root);
  const existing = store.write(Buffer.from('existing offline chapter'));
  const incoming = store.write(Buffer.from('new imported chapter'));
  const unrelated = store.write(Buffer.from('unrelated preserved file'));
  await store.cleanupImported([
    incoming.slice(6), existing.slice(6), '../../../invalid', incoming.slice(6),
  ], { 'Novels/site/1/2/index.html': existing });
  assert.equal(fs.existsSync(path.join(root, incoming.slice(6))), false);
  assert.equal(store.read(existing).toString(), 'existing offline chapter');
  assert.equal(store.read(unrelated).toString(), 'unrelated preserved file');
  await assert.doesNotReject(store.cleanupImported([incoming.slice(6)], {}));
});

test('pruning retains every recovery snapshot even when the same path refers to different content', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-recovery-hashes-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new DiskFiles(root);
  const key = 'Novels/site/1/1/index.html';
  const revisions = ['current', 'previous', 'pending', 'before restore', 'older restore']
    .map(text => store.write(Buffer.from(text)));
  const unused = store.write(Buffer.from('unreferenced'));
  store.prune(...revisions.map(reference => ({ [key]: reference })));
  assert.deepEqual(revisions.map(reference => store.read(reference).toString()),
    ['current', 'previous', 'pending', 'before restore', 'older restore']);
  assert.throws(() => store.read(unused), /ENOENT/);
});

test('normal content storage supports a user-selected directory link', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lnreader-linked-content-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = path.join(root, 'other-drive');
  const link = path.join(root, 'content');
  fs.mkdirSync(target);
  try {
    fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (error.code === 'EPERM' || error.code === 'EACCES') {
      t.skip('Creating a directory link requires additional permission');
      return;
    }
    throw error;
  }
  const store = new DiskFiles(link);
  const reference = store.write(Buffer.from('linked chapter'));
  assert.equal(store.read(reference).toString(), 'linked chapter');
  assert.equal(fs.readFileSync(path.join(target, reference.slice(6)), 'utf8'), 'linked chapter');
});

test('retire only obsolete chapter image references, preserving cross-chapter links and recovery blobs', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lnreader-retired-images-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const disk = new DiskFiles(root);
  const prefix = 'Novels/site/1/2/';
  const key = prefix + 'index.html';
  const used = prefix + '0.b64.png';
  const obsolete = prefix + '1.b64.png';
  const shared = prefix + '2.b64.png';
  const bad = prefix + '3.b64.png';
  const orphan = disk.write(Buffer.from('old image'));
  const html = '<img src="file:///' + used + '">';
  const files = {
    [key]: disk.write(Buffer.from(html)),
    [used]: disk.write(Buffer.from('used')),
    [obsolete]: orphan,
    [shared]: disk.write(Buffer.from('shared')),
    [bad]: '@file:' + 'f'.repeat(64),
    'Novels/site/1/3/index.html': disk.write(Buffer.from('<img src="file:///' + shared + '">')),
    [prefix + 'custom.png']: disk.write(Buffer.from('custom')),
  };
  const recovery = { ...files };
  disk.retireChapterImages(files, key, html);
  assert.equal(Object.hasOwn(files, obsolete), false);
  assert.equal(Object.hasOwn(files, bad), false);
  assert.equal(files[shared], recovery[shared]);
  assert.equal(files[used], recovery[used]);
  assert.equal(files[prefix + 'custom.png'], recovery[prefix + 'custom.png']);
  assert.equal(disk.read(orphan).toString(), 'old image');
  disk.prune(files, recovery);
  assert.equal(disk.read(orphan).toString(), 'old image');
});

test('image retirement keeps a damaged slot still referenced by another chapter', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lnreader-shared-damaged-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const disk = new DiskFiles(root);
  const key = 'Novels/site/1/2/index.html';
  const image = 'Novels/site/1/2/0.b64.png';
  const missing = '@file:' + 'a'.repeat(64);
  const html = '<p>New revision</p>';
  const files = {
    [key]: disk.write(Buffer.from(html)),
    [image]: missing,
    'Novels/site/1/3/index.html': disk.write(Buffer.from('<img src="file:///' + image + '">')),
  };
  disk.retireChapterImages(files, key, html);
  assert.equal(files[image], missing);
});

test('large-library image retirement skips disk reads before exceeding the scan budget', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lnreader-retirement-budget-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const disk = new DiskFiles(root);
  const key = 'Novels/site/1/2/index.html';
  const image = 'Novels/site/1/2/0.b64.png';
  const html = '<p>chapter</p>';
  const files = { [key]: 'chapter', [image]: 'image' };
  for (let id = 3; id < 516; id++) files['Novels/site/1/' + id + '/index.html'] = 'chapter';
  let reads = 0;
  disk.read = () => { reads++; return Buffer.from(html); };
  disk.size = () => { reads++; return html.length; };
  disk.retireChapterImages(files, key, html);
  assert.equal(reads, 0);
  assert.equal(files[image], 'image');
});

test('many staged images publish a single metadata commit and do not retain image buffers', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lnreader-chapter-stage-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const disk = new DiskFiles(root);
  const key = 'Novels/site/1/2/index.html';
  const prefix = key.slice(0, -'index.html'.length);
  let state = { files: { [key]: disk.write(Buffer.from('old')) } };
  let commits = 0;
  const tx = createChapterStaging({ diskFiles: disk, getState: () => state,
    commit: next => { commits++; state = next; } });
  const token = tx.begin(key);
  for (let i = 0; i < 40; i++)
    tx.stage(prefix + i + '.b64.png', { token, data: Buffer.from('image ' + i).toString('base64') });
  assert.equal(commits, 0);
  assert.equal(Object.keys(state.files).length, 1);
  const html = Array.from({ length: 40 }, (_, i) => '<img src="file:///' + prefix + i + '.b64.png">').join('');
  tx.publish(key, { token, html, complete: true });
  assert.equal(commits, 1);
  assert.equal(Object.keys(state.files).length, 41);
  assert.equal(disk.read(state.files[prefix + '39.b64.png']).toString(), 'image 39');
  const cancelled = tx.begin(key);
  tx.stage(prefix + '40.b64.png', { token: cancelled, data: Buffer.from('unused').toString('base64') });
  tx.abort(key, cancelled);
  assert.equal(commits, 1);
  assert.equal(Object.hasOwn(state.files, prefix + '40.b64.png'), false);
  assert.throws(() => tx.publish(key, { token: cancelled, html, complete: true }), /transaction/);
});

test('staged publication refuses to overwrite a concurrent chapter or image revision', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lnreader-chapter-conflict-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const disk = new DiskFiles(root);
  const key = 'Novels/site/1/2/index.html';
  const image = 'Novels/site/1/2/0.b64.png';
  let state = { files: { [key]: disk.write(Buffer.from('old')) } };
  let commits = 0;
  const tx = createChapterStaging({ diskFiles: disk, getState: () => state,
    commit: next => { commits++; state = next; } });
  const token = tx.begin(key);
  tx.stage(image, { token, data: Buffer.from('staged').toString('base64') });
  state = { files: { ...state.files, [image]: disk.write(Buffer.from('concurrent')) } };
  assert.throws(() => tx.publish(key, { token, html: 'new', complete: true }), /slot changed/);
  assert.equal(commits, 0);
  assert.equal(disk.read(state.files[image]).toString(), 'concurrent');
  tx.abort(key, token);
});

test('an inaccessible library is not an empty profile and does not restore a stale copy', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-unavailable-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'library.json');
  fs.writeFileSync(file, JSON.stringify({ ...empty(), settings: { desktopFontSize: 25 } }));
  fs.writeFileSync(file + '.bak', JSON.stringify({ ...empty(), settings: { desktopFontSize: 20 } }));
  const original = fs.readFileSync;
  for (const code of ['EACCES', 'EIO', 'ESTALE', 'ENODEV']) {
    const mock = t.mock.method(fs, 'readFileSync', (name, ...args) => {
      if (name === file) throw Object.assign(new Error(code), { code });
      return original(name, ...args);
    });
    try {
      assert.throws(() => readState(file, () => { throw Error('must not initialize'); }),
        error => error.cause?.code === code);
    } finally { mock.mock.restore(); }
  }
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).settings.desktopFontSize, 25);
});
