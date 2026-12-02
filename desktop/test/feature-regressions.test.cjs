// Exercise production orchestration with deterministic dependencies, not live sites.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { transformSync } = require('esbuild');
const { t, setLocale, languages, messages } = require('../src/i18n.cjs');
const { userMessageForError } = require('../src/domain/userFacingError.cjs');
const fixtures = {
  '../../i18n.cjs': { t },
  '../../domain/userFacingError.cjs': { userMessageForError },
  '../../sourceRuntime': { errorText: e => e.message || String(e) },
  '../../sourceClient': { loadPlugin: async () => ({}), fetchChapter: async () => '' },
  '../../sourceGuards.cjs': { withSourceDeadline: fn => fn(), validateFilters: x => x || {} },
  '../../state/libraryState': { fileKey: (b, c) => 'Novels/' + b.pluginId + '/' + b.id + '/' + c.id + '/index.html' },
};
function loadFeature(file, overrides = {}, globals = {}) {
  const input = fs.readFileSync(path.join(__dirname, '../src/features', file), 'utf8');
  const { code } = transformSync(input, { format: 'cjs', loader: 'js', target: 'node22' });
  const module = { exports: {} };
  const deps = { ...fixtures, ...overrides };
  const requireMock = name => {
    if (!Object.hasOwn(deps, name)) throw Error('Unmocked import: ' + name);
    return deps[name];
  };
  const win = globals.window;
  // The main-process storage tests cover the additional atomic retirement
  // behavior. Existing fixtures observe the underlying logical HTML write.
  // Legacy orchestration fixtures see logical writes; storage tests exercise
  // the actual staging transaction and its single durable publication.
  const staged = [];
  const wrappedWindow = win?.desktop?.file ? { ...win, desktop: { ...win.desktop,
    file: async (action, name, value) => {
      if (action === 'beginChapter') { staged.length = 0; return 'fixture-token'; }
      if (action === 'stageImage') {
        await win.desktop.file('writeBase64', name, value.data);
        staged.push(name);
        return;
      }
      if (action === 'publishChapter') {
        await win.desktop.file('write', name, value.html);
        staged.length = 0;
        return;
      }
      if (action === 'abortChapter') {
        for (const key of staged.splice(0)) await win.desktop.file('remove', key);
        return;
      }
      return win.desktop.file(action === 'writeChapter' ? 'write' : action, name, value);
    },
  } } : win;
  new Function('module', 'exports', 'require', 'window', 'DOMParser', 'fetch', 'requestAnimationFrame', code)(
    module, module.exports, requireMock, wrappedWindow, globals.DOMParser, globals.fetch, globals.requestAnimationFrame,
  );
  return module.exports;
}
const diag = () => ({ report: async () => {} });
const ref = current => ({ current });

test('batch error is handled in all ten locales and releases download lock', async () => {
  const book = { id: 1, inLibrary: true, chapters: [{ id: 10 }] };
  for (const [locale] of languages) {
    setLocale(locale);
    let notice, report;
    const downloading = ref(false);
    const { libraryAction } = loadFeature('library/libraryActions.js', {}, {
      window: { desktop: { diagnostics: { report: async data => { report = data; } } } },
    }).createLibraryActions({
      current: ref({ novels: [book] }), update: () => {}, downloading,
      cancelDownload: ref(false), setNotice: value => { notice = value; },
      downloadChapters: async () => { throw Error('ENOSPC: private path'); },
    });
    await libraryAction('download', [1]);
    assert.equal(notice, t('Não há espaço suficiente para concluir a operação.'));
    assert.equal(report.code, 'RDR-DOWNLOAD-FAILED');
    assert.equal(downloading.current, false);
  }
  setLocale('en');
});

test('only selected library books are changed; duplicate ids do not duplicate work', async () => {
  const current = ref({ novels: [
    { id: 1, inLibrary: true, chapters: [{ id: 10, unread: false, progress: 100, bookmark: true, isDownloaded: true }] },
    { id: 2, inLibrary: false, chapters: [{ id: 20, unread: false, progress: 90 }] },
  ] });
  const old = current.current.novels[1];
  const { libraryAction } = loadFeature('library/libraryActions.js', {}, {
    window: { confirm: () => true },
  }).createLibraryActions({ current, update: state => { current.current = state; } });
  await libraryAction('reset', [1, 1, 2]);
  assert.equal(current.current.novels[0].chapters[0].progress, 0);
  assert.equal(current.current.novels[0].chapters[0].isDownloaded, true);
  assert.equal(current.current.novels[0].chapters[0].bookmark, true);
  assert.equal(current.current.novels[1], old);
});

test('partial deletion keeps successfully deleted chapter flags in sync and cancellation is harmless', async () => {
  const patches = [], calls = [];
  let confirmed = false, confirmation;
  setLocale('en');
  const { deleteDownloads } = loadFeature('downloads/downloadActions.js', {}, {
    window: {
      confirm: text => { confirmation = text; return confirmed; },
      desktop: { file: async (action, key) => { calls.push(key); if (key.endsWith('/2')) throw Error('disk error'); }, diagnostics: diag() },
    },
  }).createDownloadActions({ downloading: ref(false), changeChapterRows: (...args) => patches.push(args), setNotice: () => {} });
  const book = { id: 9, pluginId: 'fixture' };
  await deleteDownloads(book, [1, 1, 2]);
  assert.equal(calls.length, 0);
  assert.equal(confirmation, t('Apagar os arquivos baixados destes capítulos? Eles continuarão na lista e poderão ser baixados novamente.'));
  confirmed = true;
  await assert.rejects(deleteDownloads(book, [1, 1, 2]), /disk error/);
  assert.deepEqual(calls, ['Novels/fixture/9/1', 'Novels/fixture/9/2']);
  assert.deepEqual(patches, [[9, [1], { isDownloaded: false, desktopAssetsCached: false }]]);
});

test('empty download selection and queue collision are localized', async () => {
  for (const [locale] of languages) {
    setLocale(locale);
    let notice;
    const downloading = ref(false);
    const { downloadChapters, startDownloads } = loadFeature('downloads/downloadActions.js', {}, {}).createDownloadActions({
      downloading, cancelDownload: ref(false), setNotice: value => { notice = value; }, setDownloadProgress: () => {},
    });
    await downloadChapters({ chapters: [] }, []);
    assert.equal(notice, t('Nenhum capítulo pendente de download nesta seleção.'));
    downloading.current = true;
    await startDownloads({ chapters: [] }, []);
    assert.equal(notice, t('Já há um download em andamento. Aguarde ou pare a fila atual.'));
  }
  setLocale('en');
});

test('individual source retry reloads initial filters and retains login eligibility independent of locale', async () => {
  let filters = 0, request = 0, pageError, results;
  const browseSession = ref(null);
  const { useSourceBrowse } = loadFeature('sources/useSourceBrowse.js', {
    react: { useCallback: fn => fn, useEffect: () => {} },
    '../../sourceClient': { loadPlugin: async () => { filters++; if (filters === 1) throw Error('403 Cloudflare'); return { filters: {} }; } },
    '../../sourceRuntime': { errorText: e => e.message, fetchSourcePage: async () => { request++; return [{ path: '/novel' }]; } },
  }, { window: { desktop: { diagnostics: diag() } }, requestAnimationFrame: () => {} });
  setLocale('ja');
  const noop = () => {};
  const api = useSourceBrowse({
    browseSession, mainRef: ref(null), browseMarker: ref(null), results: [],
    setLoadingMore: noop, setPageError: x => { pageError = x; }, setHasMore: noop,
    setResults: x => { results = x; }, setSource: noop, setNovelQuery: noop, setView: noop,
    setSourceOptions: noop, setSourceFilters: noop,
  });
  await api.browse('fixture', 'query');
  assert.equal(pageError.needsLogin, true);
  assert.equal(pageError.message, t(userMessageForError(Error('403 Cloudflare'))));
  assert.equal(request, 0);
  await api.loadMore();
  assert.equal(filters, 2);
  assert.equal(request, 1);
  assert.equal(browseSession.current.page, 1);
  assert.deepEqual(results, [{ path: '/novel' }]);
  setLocale('en');
});

test('literal translations in orchestration and exact safe errors exist in every locale', () => {
  for (const file of ['downloads/downloadActions.js','library/libraryActions.js','updates/refreshActions.js','reader/novelPagingActions.js','sources/useSourceBrowse.js']) {
    const source = fs.readFileSync(path.join(__dirname, '../src/features', file), 'utf8');
    for (const [, key] of source.matchAll(/\btranslateMessage\(\s*'([^']+)'/g))
      for (const [locale] of languages) assert.ok(messages[key]?.[locale], key + ' @ ' + locale);
  }
  const errors = fs.readFileSync(path.join(__dirname, '../src/domain/userFacingError.cjs'), 'utf8');
  for (const [, key] of errors.matchAll(/^\s*'([^']+)',?$/gm))
    for (const [locale] of languages) assert.ok(messages[key]?.[locale], key + ' @ ' + locale);
});

test('download repairs an unreadable local chapter from its source', async () => {
  const calls = [], patches = [], reports = [];
  const html = '<p>Repaired chapter</p>';
  class Parser {
    parseFromString() {
      return { body: { textContent: 'Repaired chapter', innerHTML: html },
        querySelectorAll: () => [], querySelector: () => null };
    }
  }
  const { startDownloads } = loadFeature('downloads/downloadActions.js', {
    '../../sourceClient': { loadPlugin: async () => ({}), fetchChapter: async () => {
      calls.push('fetch'); return html;
    } },
  }, { DOMParser: Parser, window: { desktop: {
    file: async (action, key, value) => {
      calls.push([action, key, value]);
      if (action === 'tryRead') throw Error('Arquivo baixado corrompido');
    },
    diagnostics: { report: async event => reports.push(event) },
  } } }).createDownloadActions({
    downloading: ref(false), cancelDownload: ref(false), setNotice: () => {},
    setDownloadProgress: () => {}, changeChapterRows: (...args) => patches.push(args),
  });
  await startDownloads({ id: 1, pluginId: 'fixture',
    chapters: [{ id: 2, path: '/chapter', name: 'Chapter', isDownloaded: true, desktopAssetsCached: false }] }, [2]);
  assert.deepEqual(calls.map(value => Array.isArray(value) ? value[0] : value), ['tryRead', 'fetch', 'write']);
  assert.equal(calls[2][2], html);
  assert.deepEqual(patches, [[1, [2], { isDownloaded: true, desktopAssetsCached: true }]]);
  assert.equal(reports[0].code, 'RDR-CACHE-READ-FAILED');
});

test('reader marks a chapter with a missing cached image as needing asset download', async () => {
  const patches = [], errorStates = [];
  const book = { id: 1, pluginId: 'fixture', chapters: [
    { id: 2, path: '/chapter', name: 'Chapter', isDownloaded: true, desktopAssetsCached: true },
  ] };
  const imageAttributes = { src: 'file:///Novels/fixture/1/2/0.b64.png', 'data-original-src': 'https://example.org/image.png' };
  const image = {
    getAttribute: name => imageAttributes[name] || null,
    setAttribute: (name, value) => { imageAttributes[name] = value; },
    removeAttribute: name => { delete imageAttributes[name]; },
  };
  class Parser {
    parseFromString() {
      return {
        body: { textContent: 'Chapter', innerHTML: '<p>Chapter</p>' },
        querySelectorAll: selector => selector === 'img' ? [image] : [],
        querySelector: selector => selector === 'img[src]' && imageAttributes.src ? image : null,
      };
    }
  }
  const sanitize = Object.assign(html => html, { defaults: { allowedTags: [], allowedAttributes: {} } });
  const { loadChapter } = loadFeature('reader/chapterActions.js', {
    'sanitize-html': sanitize,
    '../../../vendor/lnreader/src/plugins/constants': { INSTALLED_PLUGINS_KEY: 'test' },
  }, { DOMParser: Parser, window: { desktop: {
    file: async action => {
      if (action === 'tryRead') return '<p>Chapter</p><img src="file:///Novels/fixture/1/2/0.b64.png">';
      if (action === 'readBase64') throw Error('ENOENT');
    }, diagnostics: diag(),
  } } }).createChapterActions({
    flushProgress: () => {}, current: ref({ novels: [book], settings: {}, files: {} }),
    chapterLoadId: ref(0), restoringScroll: ref(false), pendingScroll: ref(null),
    setReaderError: error => errorStates.push(error), setChapterLoading: () => {},
    setHtml: () => {}, setNovelId: () => {}, setChapterId: () => {}, setView: () => {},
    setReaderRevision: () => {}, setNotice: () => {}, changeNovel: novel => patches.push(novel),
  });
  await loadChapter(book, book.chapters[0]);
  assert.deepEqual(errorStates, [null]);
  assert.equal(imageAttributes.src, 'https://example.org/image.png');
  assert.equal(patches[0].chapters[0].isDownloaded, true);
  assert.equal(patches[0].chapters[0].desktopAssetsCached, false);
});

test('bookmark and download changes preserve pending reader progress, explicit unread resets release timer', () => {
  const book = { id: 1, chapters: [{ id: 2, progress: 25, unread: true, bookmark: false }] };
  const current = ref({ novels: [book] });
  const pending = { bookId: 1, itemId: 2, percentage: 60 };
  const pendingProgress = ref(pending);
  const progressTimer = ref(setTimeout(() => {}, 10000));
  const originalTimer = progressTimer.current;
  try {
    const { changeChapterRows } = loadFeature('library/novelActions.js', {
      '../../domain/novels.cjs': {},
    }).createNovelActions({
      current, pendingProgress, progressTimer, update: value => { current.current = value; },
    });
    changeChapterRows(1, [2], { bookmark: true });
    changeChapterRows(1, [2], { isDownloaded: true, desktopAssetsCached: true });
    assert.equal(pendingProgress.current, pending);
    assert.equal(progressTimer.current, originalTimer);
    assert.equal(current.current.novels[0].chapters[0].bookmark, true);
    assert.equal(current.current.novels[0].chapters[0].isDownloaded, true);
    changeChapterRows(1, [99], { unread: true, progress: 0 });
    assert.equal(pendingProgress.current, pending);
    changeChapterRows(1, [2], { unread: true, progress: 0, desktopProgressUnit: 'percent' });
    assert.equal(pendingProgress.current, null);
    assert.equal(progressTimer.current, null);
    assert.equal(current.current.novels[0].chapters[0].progress, 0);
    assert.equal(current.current.novels[0].chapters[0].bookmark, true);
    assert.equal(current.current.novels[0].chapters[0].isDownloaded, true);
  } finally {
    clearTimeout(originalTimer);
  }
});

test('multi-book downloads retain warnings from earlier books and report only one final result', async () => {
  setLocale('en');
  const notices = [], patches = [];
  const books = [
    { id: 1, pluginId: 'fixture', name: 'First', inLibrary: true,
      chapters: [{ id: 11, path: '/broken', name: 'Broken' }] },
    { id: 2, pluginId: 'fixture', name: 'Second', inLibrary: true,
      chapters: [{ id: 22, path: '/good', name: 'Good' }] },
    { id: 3, pluginId: 'fixture', name: 'Already saved', inLibrary: true,
      chapters: [{ id: 33, isDownloaded: true, desktopAssetsCached: true }] },
  ];
  const downloading = ref(false), cancelDownload = ref(false);
  const setNotice = value => notices.push(value);
  const html = '<p>Content</p>';
  class Parser {
    parseFromString() {
      return { body: { textContent: 'Content', innerHTML: html },
        querySelectorAll: () => [], querySelector: () => null };
    }
  }
  const globals = { DOMParser: Parser, window: { desktop: {
    file: async () => undefined, diagnostics: diag(),
  } } };
  const { downloadChapters } = loadFeature('downloads/downloadActions.js', {
    '../../sourceClient': { loadPlugin: async () => ({}), fetchChapter: async (_id, chapterPath) => {
      if (chapterPath === '/broken') throw Error('ENOTFOUND');
      return html;
    } },
  }, globals).createDownloadActions({
    downloading, cancelDownload, setNotice, setDownloadProgress: () => {},
    changeChapterRows: (...args) => patches.push(args),
  });
  const { libraryAction } = loadFeature('library/libraryActions.js', {}, globals).createLibraryActions({
    current: ref({ novels: books }), downloading, cancelDownload, setNotice, downloadChapters,
  });
  await libraryAction('download', [1, 2, 3]);
  assert.equal(notices.length, 1);
  assert.equal(notices[0], t('Download concluído com avisos: {v0}', {
    v0: 'First: Broken: ' + t(userMessageForError(Error('ENOTFOUND'))),
  }));
  assert.deepEqual(patches, [[2, [22], { isDownloaded: true, desktopAssetsCached: true }]]);
  assert.equal(downloading.current, false);
  notices.length = 0;
  await libraryAction('download', [3]);
  assert.deepEqual(notices, [t('Nenhum capítulo pendente de download nesta seleção.')]);
});

test('batch cancellation and fatal errors do not hide warnings already collected', async () => {
  setLocale('en');
  const books = [1, 2, 3].map(id => ({ id, name: 'Book ' + id, inLibrary: true, chapters: [{ id }] }));
  for (const mode of ['cancel', 'fatal']) {
    const notices = [], visited = [];
    const downloading = ref(false), cancelDownload = ref(false);
    const { libraryAction } = loadFeature('library/libraryActions.js', {}, {
      window: { desktop: { diagnostics: diag() } },
    }).createLibraryActions({
      current: ref({ novels: books }), downloading, cancelDownload,
      setNotice: value => notices.push(value),
      downloadChapters: async book => {
        visited.push(book.id);
        if (book.id === 1) return { attempted: 1, failures: ['chapter failed'] };
        if (mode === 'fatal') throw Error('ENOSPC');
        cancelDownload.current = true;
        return { attempted: 1, failures: [] };
      },
    });
    await libraryAction('download', [1, 2, 3]);
    assert.deepEqual(visited, [1, 2]);
    assert.equal(notices.length, 1);
    assert.ok(notices[0].includes(t('Avisos do download: {v0}', { v0: 'Book 1: chapter failed' })));
    assert.ok(!notices[0].includes(t('Downloads concluídos.')));
    assert.ok(notices[0].includes(mode === 'cancel'
      ? t('Downloads interrompidos após o capítulo atual.')
      : t(userMessageForError(Error('ENOSPC')))));
    assert.equal(downloading.current, false);
  }
});

test('download warning summary has a translation in every supported locale', () => {
  for (const [locale] of languages) {
    assert.ok(messages['Avisos do download: {v0}']?.[locale]);
    assert.ok(t('Avisos do download: {v0}', { v0: 'fixture' }, locale).includes('fixture'));
  }
});

test('download fetches fresh source HTML once when an old local image has no original URL', async () => {
  const actions = [], patches = [];
  const oldHtml = '<img src="file:///Novels/fixture/1/2/0.b64.png">';
  const freshHtml = '<p>Fresh text</p>';
  const image = { getAttribute: name => name === 'src' ? 'file:///Novels/fixture/1/2/0.b64.png' : null };
  class Parser {
    parseFromString(html) {
      const images = html === oldHtml ? [image] : [];
      return { body: { textContent: images.length ? '' : 'Fresh text', innerHTML: html },
        querySelectorAll: selector => selector === 'img[src]' ? images : [],
        querySelector: selector => selector === 'img[src]' ? images[0] : null };
    }
  }
  const { startDownloads } = loadFeature('downloads/downloadActions.js', {
    '../../sourceClient': { loadPlugin: async () => ({}), fetchChapter: async () => {
      actions.push('fetch'); return freshHtml;
    } },
  }, { DOMParser: Parser, window: { desktop: {
    file: async (action, _key, value) => {
      actions.push(action);
      if (action === 'tryRead') return oldHtml;
      if (action === 'verify') return false;
      if (action === 'write') assert.equal(value, freshHtml);
    }, diagnostics: diag(),
  } } }).createDownloadActions({
    downloading: ref(false), cancelDownload: ref(false), setNotice: () => {},
    setDownloadProgress: () => {}, changeChapterRows: (...args) => patches.push(args),
  });
  await startDownloads({ id: 1, pluginId: 'fixture',
    chapters: [{ id: 2, path: '/chapter', isDownloaded: true, desktopAssetsCached: false }] }, [2]);
  assert.deepEqual(actions, ['tryRead', 'verify', 'fetch', 'write']);
  assert.deepEqual(patches, [[1, [2], { isDownloaded: true, desktopAssetsCached: true }]]);
});

test('already cached text never initializes a failing extension', async () => {
  const html = '<p>Local chapter</p>', actions = [], patches = [];
  let sourceLoads = 0;
  class Parser {
    parseFromString() {
      return { body: { textContent: 'Local chapter', innerHTML: html },
        querySelectorAll: () => [], querySelector: () => null };
    }
  }
  const { startDownloads } = loadFeature('downloads/downloadActions.js', {
    '../../sourceClient': { loadPlugin: async () => { sourceLoads++; throw Error('Broken source'); } },
  }, { DOMParser: Parser, window: { desktop: {
    file: async action => { actions.push(action); if (action === 'tryRead') return html; },
    diagnostics: diag(),
  } } }).createDownloadActions({
    downloading: ref(false), cancelDownload: ref(false), setNotice: () => {},
    setDownloadProgress: () => {}, changeChapterRows: (...args) => patches.push(args),
  });
  await startDownloads({ id: 1, pluginId: 'fixture',
    chapters: [{ id: 2, path: '/chapter', desktopAssetsCached: false }] }, [2]);
  assert.deepEqual(actions, ['tryRead', 'write']);
  assert.equal(sourceLoads, 0);
  assert.deepEqual(patches, [[1, [2], { isDownloaded: true, desktopAssetsCached: true }]]);
});

test('force refresh preserves the previous offline revision when new images are remote', async () => {
  const actions = [], changes = [], notices = [];
  const oldHtml = '<img src="file:///Novels/fixture/1/2/0.b64.png">';
  const freshHtml = '<img src="https://example.org/new.png">';
  const book = { id: 1, pluginId: 'fixture', chapters: [
    { id: 2, path: '/chapter', isDownloaded: true, desktopAssetsCached: true },
  ] };
  class Parser {
    parseFromString(html) {
      const attrs = { src: html === oldHtml
        ? 'file:///Novels/fixture/1/2/0.b64.png' : 'https://example.org/new.png' };
      const image = { getAttribute: key => attrs[key] || null,
        setAttribute: (key, value) => { attrs[key] = value; },
        removeAttribute: key => { delete attrs[key]; } };
      return { body: { textContent: '', innerHTML: html },
        querySelectorAll: selector => selector.startsWith('img') ? [image] : [],
        querySelector: selector => selector === 'img[src]' ? image : null };
    }
  }
  const sanitize = Object.assign(html => html, { defaults: { allowedTags: [], allowedAttributes: {} } });
  const { loadChapter } = loadFeature('reader/chapterActions.js', {
    'sanitize-html': sanitize,
    '../../../vendor/lnreader/src/plugins/constants': { INSTALLED_PLUGINS_KEY: 'test' },
    '../../sourceClient': { loadPlugin: async () => ({}), fetchChapter: async () => freshHtml },
  }, { DOMParser: Parser, window: { desktop: {
    file: async action => { actions.push(action); return action === 'tryRead' ? oldHtml : true; },
    diagnostics: diag(),
  } } }).createChapterActions({
    flushProgress: () => {}, current: ref({ novels: [book], settings: {}, files: {} }),
    chapterLoadId: ref(0), restoringScroll: ref(false), pendingScroll: ref(null),
    setReaderError: () => {}, setChapterLoading: () => {}, setHtml: () => {},
    setNovelId: () => {}, setChapterId: () => {}, setView: () => {}, setReaderRevision: () => {},
    setNotice: message => notices.push(message), changeNovel: novel => changes.push(novel),
  });
  await loadChapter(book, book.chapters[0], true);
  assert.deepEqual(actions, ['tryRead', 'verify']);
  assert.equal(changes[0].chapters[0].isDownloaded, true);
  assert.equal(changes[0].chapters[0].desktopAssetsCached, true);
  assert.equal(notices[0], t('Capítulo atualizado na tela; a cópia offline anterior foi mantida.'));
});

test('image download uses the source session rather than the repository session', async () => {
  const requests = [], patches = [];
  const attrs = { src: 'https://example.org/image.png' };
  const image = { getAttribute: key => attrs[key] || null,
    setAttribute: (key, value) => { attrs[key] = value; } };
  class Parser {
    parseFromString() {
      return { body: { textContent: 'Text', innerHTML: '<p>Text</p>' },
        querySelectorAll: selector => selector === 'img[src]' ? [image] : [],
        querySelector: () => image };
    }
  }
  const { startDownloads } = loadFeature('downloads/downloadActions.js', {}, {
    DOMParser: Parser, fetch: async (url, init) => {
      requests.push([url, init.sourceId]);
      return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
    },
    window: { desktop: { file: async action => action === 'tryRead' ? '<p>Text</p>' : undefined,
      diagnostics: diag() } },
  }).createDownloadActions({
    downloading: ref(false), cancelDownload: ref(false), setNotice: () => {},
    setDownloadProgress: () => {}, changeChapterRows: (...args) => patches.push(args),
  });
  await startDownloads({ id: 1, pluginId: 'fixture', chapters: [{ id: 2, path: '/chapter' }] }, [2]);
  assert.deepEqual(requests, [['https://example.org/image.png', 'fixture']]);
  assert.deepEqual(patches, [[1, [2], { isDownloaded: true, desktopAssetsCached: true }]]);
});

test('an unsuccessful HTML write cannot overwrite the previous numbered image', async () => {
  const files = new Map([['Novels/fixture/1/2/0.b64.png', 'old bytes']]);
  const changes = [];
  const attrs = { src: 'https://example.org/new.png' };
  const image = { getAttribute: key => attrs[key] || null,
    setAttribute: (key, value) => { attrs[key] = value; } };
  class Parser {
    parseFromString() {
      return { body: { textContent: 'Text', innerHTML: '<p>Text</p>' },
        querySelectorAll: selector => selector === 'img[src]' ? [image] : [],
        querySelector: () => image };
    }
  }
  const { startDownloads } = loadFeature('downloads/downloadActions.js', {}, {
    DOMParser: Parser, fetch: async () => ({ ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer }),
    window: { desktop: { file: async (action, key, value) => {
      if (action === 'tryRead') return '<p>Text</p>';
      if (action === 'exists') return files.has(key);
      if (action === 'readBase64') return files.get(key);
      if (action === 'writeBase64') { files.set(key, value); return; }
      if (action === 'remove') { files.delete(key); return; }
      if (action === 'write') throw Error('ENOSPC');
    }, diagnostics: diag() } },
  }).createDownloadActions({
    downloading: ref(false), cancelDownload: ref(false), setNotice: () => {},
    setDownloadProgress: () => {}, changeChapterRows: (...args) => changes.push(args),
  });
  await startDownloads({ id: 1, pluginId: 'fixture', chapters: [{ id: 2, path: '/chapter' }] }, [2]);
  assert.deepEqual([...files], [['Novels/fixture/1/2/0.b64.png', 'old bytes']]);
  assert.deepEqual(changes, []);
});

test('HTTP 200 HTML challenge is not marked as an offline image', async () => {
  const writes = [], patches = [];
  const image = { getAttribute: key => key === 'src' ? 'https://example.org/image.png' : null };
  class Parser {
    parseFromString() {
      return { body: { textContent: 'Text', innerHTML: '<p>Text</p>' },
        querySelectorAll: selector => selector === 'img[src]' ? [image] : [],
        querySelector: () => image };
    }
  }
  const { startDownloads } = loadFeature('downloads/downloadActions.js', {}, {
    DOMParser: Parser, fetch: async () => ({ ok: true, headers: { get: () => 'text/html; charset=UTF-8' },
      arrayBuffer: async () => new Uint8Array([1]).buffer }),
    window: { desktop: { file: async action => {
      if (action === 'tryRead') return '<p>Text</p>';
      writes.push(action);
    }, diagnostics: diag() } },
  }).createDownloadActions({
    downloading: ref(false), cancelDownload: ref(false), setNotice: () => {},
    setDownloadProgress: () => {}, changeChapterRows: (...args) => patches.push(args),
  });
  await startDownloads({ id: 1, pluginId: 'fixture', chapters: [{ id: 2, path: '/chapter' }] }, [2]);
  assert.deepEqual(writes, ['write']);
  assert.deepEqual(patches, [[1, [2], { isDownloaded: true, desktopAssetsCached: false }]]);
});

test('a download completed while the reader awaited a source cannot be replaced by that reader', async () => {
  const revision = ref(0), downloading = ref(false), actions = [], changes = [];
  const book = { id: 1, pluginId: 'fixture', chapters: [{ id: 2, path: '/chapter', isDownloaded: false }] };
  const current = ref({ novels: [book], settings: {}, files: {} });
  class Parser {
    parseFromString() {
      return { body: { textContent: 'Text', innerHTML: '<p>Text</p>' },
        querySelectorAll: () => [], querySelector: () => null };
    }
  }
  const sanitize = Object.assign(html => html, { defaults: { allowedTags: [], allowedAttributes: {} } });
  const { loadChapter } = loadFeature('reader/chapterActions.js', {
    'sanitize-html': sanitize,
    '../../../vendor/lnreader/src/plugins/constants': { INSTALLED_PLUGINS_KEY: 'test' },
    '../../sourceClient': { loadPlugin: async () => ({}), fetchChapter: async () => {
      revision.current++;
      current.current.novels = [{ ...book, chapters: [{ ...book.chapters[0], isDownloaded: true, desktopAssetsCached: true }] }];
      return '<p>Text</p>';
    } },
  }, { DOMParser: Parser, window: { desktop: {
    file: async action => { actions.push(action); return null; }, diagnostics: diag(),
  } } }).createChapterActions({
    flushProgress: () => {}, current, chapterLoadId: ref(0), restoringScroll: ref(false), pendingScroll: ref(null),
    setReaderError: () => {}, setChapterLoading: () => {}, setHtml: () => {},
    setNovelId: () => {}, setChapterId: () => {}, setView: () => {}, setReaderRevision: () => {},
    setNotice: () => {}, changeNovel: novel => changes.push(novel), downloading, downloadRevision: revision,
  });
  await loadChapter(book, book.chapters[0]);
  assert.deepEqual(actions, ['tryRead']);
  assert.equal(changes[0].chapters[0].isDownloaded, true);
  assert.equal(changes[0].chapters[0].desktopAssetsCached, true);
});

test('explicit offline refresh replaces the old HTML only after every new image succeeds', async () => {
  const old = '<p>old chapter</p>';
  const fresh = '<img src="https://example.org/new.png">';
  const key = 'Novels/fixture/1/2/index.html';
  const files = new Map([[key, old], ['Novels/fixture/1/2/0.b64.png', 'old bytes']]);
  const patches = [];
  let fail = true;
  class Parser {
    parseFromString() {
      const attrs = { src: 'https://example.org/new.png' };
      const image = { getAttribute: name => attrs[name] || null,
        setAttribute: (name, value) => { attrs[name] = value; } };
      return { body: { textContent: '', get innerHTML() { return '<img src="' + attrs.src + '">'; } },
        querySelectorAll: selector => selector === 'img[src]' ? [image] : [],
        querySelector: () => image };
    }
  }
  const { refreshOfflineChapter } = loadFeature('downloads/downloadActions.js', {}, {
    DOMParser: Parser,
    fetch: async () => ({ ok: !fail, status: fail ? 500 : 200,
      arrayBuffer: async () => new Uint8Array([1]).buffer }),
    window: { desktop: { file: async (action, name, value) => {
      if (action === 'exists') return files.has(name);
      if (action === 'readBase64' || action === 'tryRead') return files.get(name);
      if (action === 'writeBase64' || action === 'write') files.set(name, value);
      if (action === 'remove') files.delete(name);
    }, diagnostics: diag() } },
  }).createDownloadActions({
    downloading: ref(false), cancelDownload: ref(false), setNotice: () => {},
    setDownloadProgress: () => {}, changeChapterRows: (...args) => patches.push(args),
    offlineActivity: ref({ active: new Set(), reader: null }),
  });
  const chapter = { id: 2, path: '/chapter', isDownloaded: true, desktopAssetsCached: true };
  const book = { id: 1, pluginId: 'fixture', chapters: [chapter] };
  assert.equal(await refreshOfflineChapter(book, chapter, fresh), false);
  assert.equal(files.get(key), old);
  assert.deepEqual(patches, []);
  fail = false;
  assert.equal(await refreshOfflineChapter(book, chapter, fresh), true);
  assert.match(files.get(key), /file:\/\/\/Novels\/fixture\/1\/2\/1\.b64\.png/);
  assert.equal(files.get('Novels/fixture/1/2/0.b64.png'), 'old bytes');
  assert.deepEqual(patches, [[1, [2], { isDownloaded: true, desktopAssetsCached: true }]]);
});

test('reading another chapter remains cacheable while a different chapter downloads', async () => {
  const actions = [], changes = [];
  const book = { id: 1, pluginId: 'fixture', chapters: [{ id: 2, path: '/chapter' }] };
  const activity = ref({ active: new Set(['Novels/fixture/9/8/index.html']), reader: null });
  class Parser {
    parseFromString() {
      return { body: { textContent: 'Text', innerHTML: '<p>Text</p>' },
        querySelectorAll: () => [], querySelector: () => null };
    }
  }
  const sanitize = Object.assign(html => html, { defaults: { allowedTags: [], allowedAttributes: {} } });
  const { loadChapter } = loadFeature('reader/chapterActions.js', {
    'sanitize-html': sanitize,
    '../../../vendor/lnreader/src/plugins/constants': { INSTALLED_PLUGINS_KEY: 'test' },
    '../../sourceClient': { loadPlugin: async () => ({}), fetchChapter: async () => '<p>Text</p>' },
  }, { DOMParser: Parser, window: { desktop: { file: async action => { actions.push(action); return null; },
    diagnostics: diag() } } }).createChapterActions({
    flushProgress: () => {}, current: ref({ novels: [book], settings: {}, files: {} }),
    chapterLoadId: ref(0), restoringScroll: ref(false), pendingScroll: ref(null),
    setReaderError: () => {}, setChapterLoading: () => {}, setHtml: () => {},
    setNovelId: () => {}, setChapterId: () => {}, setView: () => {}, setReaderRevision: () => {},
    setNotice: () => {}, changeNovel: novel => changes.push(novel),
    downloading: ref(true), offlineActivity: activity,
  });
  await loadChapter(book, book.chapters[0]);
  assert.deepEqual(actions, ['tryRead', 'write']);
  assert.equal(changes[0].chapters[0].isDownloaded, true);
  assert.equal(activity.current.reader, null);
});

test('deletion reserves all selected chapters and excludes a competing download until completion', async () => {
  const downloading = ref(false);
  const activity = ref({ active: new Set(), reader: null });
  const calls = [], patches = [];
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const book = { id: 1, pluginId: 'fixture', chapters: [{ id: 2 }, { id: 3 }] };
  const { deleteDownloads, startDownloads } = loadFeature('downloads/downloadActions.js', {}, {
    window: { confirm: () => true, desktop: {
      file: async (action, key) => {
        calls.push([action, key]);
        if (key.endsWith('/2')) await pending;
      }, diagnostics: diag(),
    } },
  }).createDownloadActions({
    downloading, offlineActivity: activity, cancelDownload: ref(false),
    setNotice: () => {}, setDownloadProgress: () => {},
    changeChapterRows: (...args) => patches.push(args),
  });
  const deletion = deleteDownloads(book, [2, 3]);
  assert.equal(downloading.current, true);
  assert.equal(activity.current.active.has('Novels/fixture/1/3/index.html'), true);
  await startDownloads(book, [3]);
  assert.deepEqual(calls, [['removeTree', 'Novels/fixture/1/2']]);
  release();
  await deletion;
  assert.deepEqual(calls, [['removeTree', 'Novels/fixture/1/2'], ['removeTree', 'Novels/fixture/1/3']]);
  assert.equal(patches.length, 2);
  assert.equal(downloading.current, false);
  assert.equal(activity.current.active.size, 0);
});

test('repeated image URLs in a chapter reuse one network response and one logical image slot', async () => {
  const attrs = Array.from({ length: 3 }, () => ({ src: 'https://example.org/repeated.png' }));
  const images = attrs.map(a => ({ getAttribute: key => a[key] || null,
    setAttribute: (key, value) => { a[key] = value; } }));
  class Parser {
    parseFromString() {
      return { body: { textContent: 'Text', get innerHTML() { return attrs.map(a => '<img src="' + a.src + '">').join(''); } },
        querySelectorAll: selector => selector === 'img[src]' ? images : [],
        querySelector: () => images[0] };
    }
  }
  let requests = 0, writes = 0;
  const { startDownloads } = loadFeature('downloads/downloadActions.js', {}, {
    DOMParser: Parser, fetch: async () => {
      requests++;
      return { ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer };
    },
    window: { desktop: { file: async action => {
      if (action === 'tryRead') return '<p>Text</p>';
      if (action === 'writeBase64') writes++;
    }, diagnostics: diag() } },
  }).createDownloadActions({
    downloading: ref(false), cancelDownload: ref(false), setNotice: () => {},
    setDownloadProgress: () => {}, changeChapterRows: () => {},
  });
  await startDownloads({ id: 1, pluginId: 'fixture', chapters: [{ id: 2, path: '/chapter' }] }, [2]);
  assert.equal(requests, 1);
  assert.equal(writes, 1);
  assert.equal(new Set(attrs.map(a => a.src)).size, 1);
  assert.match(attrs[0].src, /^file:/);
});

test('repeated valid cached images are verified once without initializing the source or transferring Base64', async () => {
  const src = 'file:///Novels/fixture/1/2/0.b64.png';
  const html = '<img src="' + src + '"><img src="' + src + '">';
  const images = Array.from({ length: 2 }, () => ({
    getAttribute: key => key === 'src' ? src : null,
  }));
  class Parser {
    parseFromString() {
      return { body: { textContent: '', innerHTML: html },
        querySelectorAll: selector => selector === 'img[src]' ? images : [],
        querySelector: () => images[0] };
    }
  }
  const calls = [], patches = [];
  let sourceLoads = 0;
  const { startDownloads } = loadFeature('downloads/downloadActions.js', {
    '../../sourceClient': { loadPlugin: async () => { sourceLoads++; throw Error('offline'); } },
  }, { DOMParser: Parser, window: { desktop: { file: async (action, name) => {
    calls.push([action, name]);
    if (action === 'tryRead') return html;
    if (action === 'verify') return true;
    if (action === 'write') return;
    throw Error('Unexpected action: ' + action);
  }, diagnostics: diag() } } }).createDownloadActions({
    downloading: ref(false), cancelDownload: ref(false), setNotice: () => {},
    setDownloadProgress: () => {}, changeChapterRows: (...args) => patches.push(args),
  });
  await startDownloads({ id: 1, pluginId: 'fixture',
    chapters: [{ id: 2, path: '/chapter', isDownloaded: true, desktopAssetsCached: false }] }, [2]);
  assert.equal(sourceLoads, 0);
  assert.deepEqual(calls.map(call => call[0]), ['tryRead', 'verify', 'write']);
  assert.deepEqual(patches, [[1, [2], { isDownloaded: true, desktopAssetsCached: true }]]);
});

test('identical chapter patches do not rerender or schedule another save', () => {
  const chapter = { id: 2, bookmark: true, isDownloaded: true, desktopAssetsCached: true };
  const book = { id: 1, chapters: [chapter] };
  const current = ref({ novels: [book] });
  let updates = 0;
  const { changeChapterRows } = loadFeature('library/novelActions.js', {
    '../../domain/novels.cjs': {},
  }).createNovelActions({
    current, pendingProgress: ref(null), progressTimer: ref(null),
    update: state => { updates++; current.current = state; },
  });
  changeChapterRows(1, [2], { bookmark: true, isDownloaded: true, desktopAssetsCached: true });
  changeChapterRows(1, [999], { bookmark: false });
  assert.equal(updates, 0);
  assert.equal(current.current.novels[0], book);
  changeChapterRows(1, [2], { bookmark: false });
  assert.equal(updates, 1);
  assert.equal(current.current.novels[0].chapters[0].bookmark, false);
});

test('explicitly selected offline archive books can reset reading without removing their files', async () => {
  const current = ref({ novels: [
    { id: 1, inLibrary: false, chapters: [{ id: 10, progress: 95, isDownloaded: true, bookmark: true }] },
    { id: 2, inLibrary: false, chapters: [{ id: 20, progress: 10 }] },
  ] });
  const { libraryAction } = loadFeature('library/libraryActions.js', {}, {
    window: { confirm: () => true },
  }).createLibraryActions({ current, update: state => { current.current = state; } });
  await libraryAction('reset', [1, 2]);
  assert.equal(current.current.novels[0].chapters[0].progress, 0);
  assert.equal(current.current.novels[0].chapters[0].isDownloaded, true);
  assert.equal(current.current.novels[0].chapters[0].bookmark, true);
  assert.equal(current.current.novels[0].inLibrary, false);
  assert.equal(current.current.novels[1].chapters[0].progress, 10);
});

test('pin and unpin explicitly selected offline books without modifying chapters or favorites', async () => {
  const original = { id: 1, inLibrary: false, chapters: [{ id: 10, isDownloaded: true, progress: 82 }] };
  const current = ref({ novels: [original] });
  const { libraryAction } = loadFeature('library/libraryActions.js').createLibraryActions({
    current, update: state => { current.current = state; },
  });
  await libraryAction('pin', [1]);
  assert.equal(current.current.novels[0].desktopPinned, true);
  assert.equal(current.current.novels[0].chapters, original.chapters);
  assert.equal(current.current.novels[0].inLibrary, false);
  await libraryAction('unpin', [1]);
  assert.equal(current.current.novels[0].desktopPinned, false);
});
