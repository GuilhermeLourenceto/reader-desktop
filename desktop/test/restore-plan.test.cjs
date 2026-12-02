const { test } = require('node:test');
const assert = require('node:assert/strict');
const { planRestore, rewriteOfflineReferences } = require('../src/restorePlan.cjs');

const oldState = () => ({
  novels: [{
    id: 4, pluginId: 'site', path: '/book/4', name: 'Book',
    chapters: [{
      id: 10, name: 'Chapter', path: '/ch/10', progress: 70,
      bookmark: true, isDownloaded: true,
    }],
  }],
  categories: [{ name: 'Favorites', novelIds: [4] }],
  settings: { desktopOnboardingCompleted: true, desktopTheme: 'dark' },
  plugins: [{ id: 'site', url: 'https://example.org/plugin.js' }],
  repositories: ['https://example.org/repository.json'],
  pluginStorage: { 'plugin_db:site': '{}' },
  files: {
    'Novels/site/4/10/index.html': '@file:' + 'a'.repeat(64),
    'Covers/4': '@file:' + 'b'.repeat(64),
    'Plugins/site/index.js': '@file:' + 'c'.repeat(64),
  },
  progressUnit: 'percent',
});
const selection = {
  library: true, settings: true, plugins: true, downloadedFiles: true,
};
const restore = (state, sections = selection) => ({
  state: structuredClone(state), sections,
});

test('identical restore is a no-op and retains the current metadata', () => {
  const current = oldState();
  const result = planRestore(current, restore(current));
  assert.equal(result.changed, false);
  assert.deepEqual(result.next, current);
});

test('a changed reading position and bookmarks still restore exactly', () => {
  const current = oldState();
  const backedUp = structuredClone(current);
  backedUp.novels[0].chapters[0].progress = 20;
  backedUp.novels[0].chapters[0].bookmark = false;
  const result = planRestore(current, restore(backedUp));
  assert.equal(result.changed, true);
  assert.equal(result.next.novels[0].chapters[0].progress, 20);
  assert.equal(result.next.novels[0].chapters[0].bookmark, false);
  assert.equal(current.novels[0].chapters[0].progress, 70);
});

test('partial restore preserves existing offline chapters', () => {
  const current = oldState();
  const backedUp = structuredClone(current);
  backedUp.novels[0].chapters[0].isDownloaded = false;
  delete backedUp.files['Novels/site/4/10/index.html'];
  const result = planRestore(current, restore(backedUp));
  assert.equal(result.next.novels[0].chapters[0].isDownloaded, true);
  assert.equal(result.next.files['Novels/site/4/10/index.html'],
    current.files['Novels/site/4/10/index.html']);
});

test('partial backup changes only selected sections and preserves other files', () => {
  const current = oldState();
  const backedUp = structuredClone(current);
  backedUp.settings.desktopTheme = 'light';
  backedUp.novels = [];
  backedUp.plugins = [];
  backedUp.files = {};
  const result = planRestore(current, restore(backedUp, {
    library: false, settings: true, plugins: false, downloadedFiles: false,
  }));
  assert.equal(result.changed, false);
  assert.equal(result.next.settings.desktopTheme, 'dark');
  assert.deepEqual(result.next.novels, current.novels);
  assert.deepEqual(result.next.plugins, current.plugins);
  assert.deepEqual(result.next.files, current.files);
  assert.deepEqual(result.next.repositories, current.repositories);
  assert.deepEqual(result.next.pluginStorage, current.pluginStorage);
});

test('settings-only no-op backup does not trigger a metadata rewrite', () => {
  const current = oldState();
  const backedUp = structuredClone(current);
  backedUp.novels = [];
  backedUp.files = {};
  backedUp.plugins = [];
  const result = planRestore(current, restore(backedUp, {
    library: false, settings: true, plugins: false, downloadedFiles: false,
  }));
  assert.equal(result.changed, false);
});

test('imported cover cannot overwrite the existing local cover', () => {
  const current = oldState();
  const backedUp = structuredClone(current);
  // Backups enter through the worker with already imported immutable file refs.
  backedUp.files['Covers/4'] = '@file:' + 'd'.repeat(64);
  const result = planRestore(current, restore(backedUp), files => ({ ...files }));
  assert.equal(result.changed, false);
  assert.equal(result.next.files['Covers/4'], current.files['Covers/4']);
});

test('missing Android metadata preserves existing categories, settings and plugin bundles', () => {
  const current = oldState();
  const incoming = structuredClone(current);
  incoming.novels[0].name = 'Imported book';
  incoming.categories = [];
  incoming.settings = {};
  incoming.plugins = [];
  delete incoming.files['Plugins/site/index.js'];
  const result = planRestore(current, {
    ...restore(incoming),
    missingSections: ['categories', 'settings', 'plugins'],
  });
  assert.equal(result.next.novels[0].name, 'Imported book');
  assert.deepEqual(result.next.categories, current.categories);
  assert.deepEqual(result.next.settings, current.settings);
  assert.deepEqual(result.next.plugins, current.plugins);
  assert.equal(result.next.files['Plugins/site/index.js'], current.files['Plugins/site/index.js']);
});

test('empty backup cannot remove existing library or offline files', () => {
  const current = oldState();
  const result = planRestore(current, restore({
    ...oldState(), novels: [], categories: [], files: {},
  }));
  assert.deepEqual(result.next.novels, current.novels);
  assert.deepEqual(result.next.files, current.files);
});

test('novel and chapter ID collisions remap offline HTML, images and categories', () => {
  const current = oldState();
  const imported = restore({
    ...oldState(),
    novels: [{
      id: 4, pluginId: 'other', path: '/new', name: 'Imported',
      chapters: [{ id: 10, path: '/first', name: 'Chapter',
        progress: 78, bookmark: true, isDownloaded: true }],
    }],
    categories: [{ id: 8, name: 'Imported category', novelIds: [4] }],
    files: {
      'Novels/other/4/10/index.html': '<img src="file:///Novels/other/4/10/0.b64.png">',
      'Novels/other/4/10/0.b64.png': 'image',
      'Covers/4': 'cover',
    },
  });
  const result = planRestore(current, imported, files => files,
    (_name, value, replacements) => rewriteOfflineReferences(value, replacements));
  const book = result.next.novels.find(n => n.pluginId === 'other');
  assert.ok(book);
  assert.notEqual(book.id, 4);
  assert.notEqual(book.chapters[0].id, 10);
  const key = `Novels/other/${book.id}/${book.chapters[0].id}/index.html`;
  assert.ok(result.next.files[key].includes(`/Novels/other/${book.id}/${book.chapters[0].id}/`));
  assert.equal(result.next.files[`Novels/other/${book.id}/${book.chapters[0].id}/0.b64.png`], 'image');
  assert.equal(result.next.files[`Covers/${book.id}`], 'cover');
  assert.deepEqual(result.next.categories.find(c => c.name === 'Imported category').novelIds, [book.id]);
});

test('same novel retains identity, merges chapters, and restores reading progress', () => {
  const current = oldState();
  const result = planRestore(current, restore({
    ...oldState(),
    novels: [{
      id: 100, pluginId: 'site', path: '/book/4', name: 'Restored',
      chapters: [
        { id: 200, path: '/ch/10', name: 'Chapter', progress: 34, isDownloaded: false },
        { id: 201, path: '/ch/11', name: 'Another', progress: 12, isDownloaded: false },
      ],
    }], files: {},
  }));
  assert.equal(result.next.novels.length, 1);
  assert.equal(result.next.novels[0].id, 4);
  assert.equal(result.next.novels[0].chapters[0].id, 10);
  assert.equal(result.next.novels[0].chapters[0].progress, 34);
  assert.equal(result.next.novels[0].chapters[0].isDownloaded, true);
  assert.equal(result.next.novels[0].chapters[1].path, '/ch/11');
});

test('theme, palette, reader colors and backup destination stay local', () => {
  const current = oldState();
  current.settings = { ...current.settings, desktopPalette: 'lavender',
    desktopReaderTheme: 'app', desktopBackupFrequency: '24',
    desktopBackupDirectory: '/home/user/backups' };
  const incoming = restore({ ...oldState(), settings: {
    desktopTheme: 'light', desktopPalette: 'default',
    desktopReaderTheme: 'red', desktopBackupFrequency: 'off',
    desktopBackupDirectory: '/another/machine', fontSize: 20,
  } });
  const result = planRestore(current, incoming);
  assert.equal(result.next.settings.desktopTheme, 'dark');
  assert.equal(result.next.settings.desktopPalette, 'lavender');
  assert.equal(result.next.settings.desktopReaderTheme, 'app');
  assert.equal(result.next.settings.desktopBackupFrequency, '24');
  assert.equal(result.next.settings.desktopBackupDirectory, '/home/user/backups');
  assert.equal(result.next.settings.fontSize, 20);
});

test('source code, registry and repositories merge without replacing existing source data', () => {
  const current = oldState();
  const result = planRestore(current, restore({
    ...oldState(),
    repositories: ['https://example.org/repository.json', 'https://other.org/repo.json'],
    pluginStorage: { 'plugin_db:site': 'overwritten', 'plugin_db:new_DB_key': 'saved' },
    plugins: [
      { id: 'site', url: 'https://example.org/plugin.js' },
      { id: 'new', url: 'https://other.org/plugin.js' },
    ],
    files: { ...oldState().files, 'Plugins/new/index.js': 'new-code',
      'Plugins/site/index.js': 'do-not-overwrite' },
  }));
  assert.deepEqual(result.next.repositories, [
    'https://example.org/repository.json', 'https://other.org/repo.json',
  ]);
  assert.equal(result.next.pluginStorage['plugin_db:site'], '{}');
  assert.equal(result.next.pluginStorage['plugin_db:new_DB_key'], 'saved');
  assert.equal(result.next.plugins.length, 2);
  assert.equal(result.next.files['Plugins/site/index.js'], current.files['Plugins/site/index.js']);
  assert.equal(result.next.files['Plugins/new/index.js'], 'new-code');
});

test('Android preferences apply only supported values and retain Desktop-only reader controls', () => {
  const current = oldState();
  current.settings = {
    ...current.settings, desktopOnboardingCompleted: false,
    desktopInterfaceLanguage: 'pt-BR', desktopTheme: 'light',
    desktopPalette: 'teal', desktopReaderTheme: 'app',
    desktopReaderAutoHide: false, desktopReaderHideDelay: 8.4,
    desktopBackupDirectory: '/home/user/backups',
  };
  const backup = { ...oldState(), settings: {
    APP_LOCALE: 'ja', THEME_MODE: 'dark', AMOLED_BLACK: true, APP_THEME_ID: 104,
    LIBRARY_SETTINGS: JSON.stringify({ incognitoMode: true }),
    CHAPTER_READER_SETTINGS: JSON.stringify({ theme: '#f5f5fa',
      textColor: '#111111', fontFamily: 'noto-sans' }),
    CHAPTER_GENERAL_SETTINGS: JSON.stringify({ pageReader: true }),
  } };
  const result = planRestore(current, restore(backup, {
    library: false, settings: true, plugins: false, downloadedFiles: false,
  }));
  assert.equal(result.next.settings.desktopInterfaceLanguage, 'ja');
  assert.equal(result.next.settings.desktopTheme, 'oled');
  assert.equal(result.next.settings.desktopPalette, 'lavender');
  assert.equal(result.next.settings.desktopReaderTheme, 'original-light');
  assert.equal(result.next.settings.desktopFontFamily, 'sans');
  assert.equal(result.next.settings.desktopPagination, 'pages');
  assert.equal(result.next.settings.desktopIncognito, true);
  assert.equal(result.next.settings.desktopReaderAutoHide, false);
  assert.equal(result.next.settings.desktopReaderHideDelay, 8.4);
  assert.equal(result.next.settings.desktopBackupDirectory, '/home/user/backups');
  assert.equal(result.next.settings.desktopOnboardingCompleted, false);
  assert.equal(current.settings.desktopInterfaceLanguage, 'pt-BR');
});

test('unsupported Android locale, system AMOLED and custom reader colors cannot reset Desktop', () => {
  const current = oldState();
  current.settings = {
    ...current.settings, desktopInterfaceLanguage: 'pt-BR',
    desktopTheme: 'oled', desktopPalette: 'lavender',
    desktopReaderTheme: 'original-dark', desktopFontFamily: 'serif',
    desktopReaderAutoHide: true, desktopReaderHideDelay: 4.2,
  };
  const incoming = restore({ ...oldState(), settings: {
    APP_LOCALE: 'zh-TW', APP_THEME_ID: -1,
    THEME_MODE: 'system', AMOLED_BLACK: true,
    CUSTOM_ACCENT_COLOR: '#abcdef',
    CHAPTER_READER_SETTINGS: JSON.stringify({
      theme: '#abcdef', textColor: '#123456', fontFamily: 'lora',
    }),
  } }, { library: false, settings: true, plugins: false, downloadedFiles: false });
  const result = planRestore(current, incoming);
  for (const key of [
    'desktopInterfaceLanguage', 'desktopTheme', 'desktopPalette',
    'desktopReaderTheme', 'desktopFontFamily',
    'desktopReaderAutoHide', 'desktopReaderHideDelay',
  ]) assert.equal(result.next.settings[key], current.settings[key], key);
  assert.equal(result.next.settings.APP_LOCALE, 'zh-TW');
  assert.equal(result.next.settings.CUSTOM_ACCENT_COLOR, '#abcdef');
});

test('a Desktop-origin ZIP cannot overwrite local preferences using its Android mirror', () => {
  const current = oldState();
  current.settings = { ...current.settings, desktopInterfaceLanguage: 'pt-BR',
    desktopTheme: 'oled', desktopPalette: 'lavender' };
  const backup = restore({ ...oldState(), settings: {
    desktopInterfaceLanguage: 'en', desktopTheme: 'light',
    APP_LOCALE: 'ja', THEME_MODE: 'light', APP_THEME_ID: 102,
  } }, { library: false, settings: true, plugins: false, downloadedFiles: false });
  backup.isDesktopBackup = true;
  const result = planRestore(current, backup);
  assert.equal(result.next.settings.desktopInterfaceLanguage, 'pt-BR');
  assert.equal(result.next.settings.desktopTheme, 'oled');
  assert.equal(result.next.settings.desktopPalette, 'lavender');
});

test('missing settings section cannot change locale or appearance even if Android keys exist', () => {
  const current = oldState();
  current.settings = { ...current.settings, desktopInterfaceLanguage: 'pt-BR',
    desktopPalette: 'lavender', desktopReaderAutoHide: false };
  const backup = restore({ ...oldState(), settings: {
    APP_LOCALE: 'ja', THEME_MODE: 'light', APP_THEME_ID: 102,
  } }, { library: false, settings: false, plugins: false, downloadedFiles: false });
  const result = planRestore(current, backup);
  assert.equal(result.changed, false);
  assert.deepEqual(result.next.settings, current.settings);
});

test('invalid Android preferences never replace the last user choices', () => {
  const current = oldState();
  current.settings = {
    ...current.settings,
    desktopInterfaceLanguage: 'pt-BR',
    desktopTheme: 'oled',
    desktopPalette: 'lavender',
    desktopReaderTheme: 'original-dark',
    desktopReaderAutoHide: false,
    desktopReaderHideDelay: 8.4,
    desktopDownloadedOnly: true,
    desktopIncognito: false,
    APP_LOCALE: 'pt-BR',
    LIBRARY_SETTINGS: '{"incognitoMode":false}',
  };
  const source = restore({ ...oldState(), settings: {
    APP_LOCALE: 'unsupported-language',
    THEME_MODE: 'invalid',
    APP_THEME_ID: -999,
    AMOLED_BLACK: 'true',
    LIBRARY_SETTINGS: '{"incognitoMode":"false"}',
    CHAPTER_READER_SETTINGS: '{"textAlign":"invalid","lineHeight":-1}',
    desktopTheme: 'light',
    desktopReaderAutoHide: true,
    desktopReaderHideDelay: -1,
  } }, { library: false, settings: true, plugins: false, downloadedFiles: false });
  const next = planRestore(current, source).next.settings;
  for (const key of [
    'desktopInterfaceLanguage', 'desktopTheme', 'desktopPalette',
    'desktopReaderTheme', 'desktopReaderAutoHide',
    'desktopReaderHideDelay', 'desktopDownloadedOnly', 'desktopIncognito',
  ])
    assert.equal(next[key], current.settings[key], key);
  assert.equal(next.APP_LOCALE, 'pt-BR');
  assert.equal(next.LIBRARY_SETTINGS, current.settings.LIBRARY_SETTINGS);
});

test('partial settings import keeps every local preference absent from the backup', () => {
  const current = oldState();
  current.settings = {
    ...current.settings,
    desktopInterfaceLanguage: 'ja', desktopTheme: 'oled',
    desktopPalette: 'catppuccin', desktopReaderAutoHide: false,
    desktopReaderHideDelay: 9, desktopBackupDirectory: '/my/backups',
    customUnknownPreference: 'keep',
  };
  const source = restore({ ...oldState(), settings: {
    CHAPTER_READER_SETTINGS: '{broken json',
  } }, { library: false, settings: true, plugins: false, downloadedFiles: false });
  const next = planRestore(current, source).next.settings;
  for (const [key, value] of Object.entries(current.settings))
    assert.deepEqual(next[key], value, key);
});

test('a restore that fails validation keeps every previous setting and book untouched', () => {
  const current = oldState();
  current.settings = {
    ...current.settings,
    desktopInterfaceLanguage: 'pt-BR', desktopTheme: 'oled',
    desktopPalette: 'lavender', desktopReaderAutoHide: false,
    desktopReaderHideDelay: 8.4, desktopBackupFrequency: '24',
  };
  const before = structuredClone(current);
  const damaged = structuredClone(current);
  damaged.novels.push(structuredClone(damaged.novels[0]));
  damaged.settings = {
    APP_LOCALE: 'en', THEME_MODE: 'light',
  };
  assert.throws(() => planRestore(current, restore(damaged)), /Obras duplicadas/);
  assert.deepEqual(current, before);
});

test('swapped chapter IDs rewrite offline references once, preserving their original image association', () => {
  const current = oldState();
  current.novels[0].chapters = [
    { id: 2, path: '/first', name: 'First' },
    { id: 1, path: '/second', name: 'Second' },
  ];
  current.files = {};
  const incoming = structuredClone(current);
  incoming.novels[0].chapters[0].id = 1;
  incoming.novels[0].chapters[1].id = 2;
  incoming.files = {
    'Novels/site/4/1/index.html': '<img src="file:///Novels/site/4/1/0.png">',
    'Novels/site/4/2/index.html': '<img src="file:///Novels/site/4/2/0.png">',
    'Novels/site/4/1/0.png': 'first image',
    'Novels/site/4/2/0.png': 'second image',
  };
  const result = planRestore(current, restore(incoming), x => x,
    (_name, html, replacements) => rewriteOfflineReferences(html, replacements));
  assert.equal(result.next.files['Novels/site/4/2/index.html'], '<img src="file:///Novels/site/4/2/0.png">');
  assert.equal(result.next.files['Novels/site/4/1/index.html'], '<img src="file:///Novels/site/4/1/0.png">');
  assert.equal(result.next.files['Novels/site/4/2/0.png'], 'first image');
  assert.equal(result.next.files['Novels/site/4/1/0.png'], 'second image');
});

test('one-pass rewrite handles chains, repeated references and unrelated novels', () => {
  const html = '/Novels/site/1/1/a /Novels/site/1/2/b /Novels/site/1/1/c /Novels/other/1/1/d';
  assert.equal(rewriteOfflineReferences(html, [
    { from: '/Novels/site/1/1/', to: '/Novels/site/1/2/' },
    { from: '/Novels/site/1/2/', to: '/Novels/site/1/3/' },
  ]), '/Novels/site/1/2/a /Novels/site/1/3/b /Novels/site/1/2/c /Novels/other/1/1/d');
});

test('restore reuses the same remapping table for every HTML of a novel', () => {
  const current = oldState();
  current.novels[0].chapters = [{ id: 2, path: '/first', name: 'First' }, { id: 1, path: '/second', name: 'Second' }];
  current.files = {};
  const incoming = structuredClone(current);
  incoming.novels[0].chapters[0].id = 1;
  incoming.novels[0].chapters[1].id = 2;
  incoming.files = {
    'Novels/site/4/1/index.html': '<img src="file:///Novels/site/4/1/0.png">',
    'Novels/site/4/2/index.html': '<img src="file:///Novels/site/4/2/0.png">',
  };
  const mappings = [];
  const { next } = planRestore(current, restore(incoming), x => x,
    (_name, html, replacements) => {
      mappings.push(replacements);
      return rewriteOfflineReferences(html, replacements);
    });
  assert.equal(mappings.length, 2);
  assert.equal(mappings[0], mappings[1]);
  assert.equal(next.files['Novels/site/4/2/index.html'], '<img src="file:///Novels/site/4/2/0.png">');
  assert.equal(next.files['Novels/site/4/1/index.html'], '<img src="file:///Novels/site/4/1/0.png">');
});

test('restoring a backup does not claim that retained partial HTML has complete assets', () => {
  const current = oldState();
  const key = 'Novels/site/4/10/index.html';
  current.novels[0].chapters[0].desktopAssetsCached = false;
  const incoming = structuredClone(current);
  incoming.novels[0].chapters[0].desktopAssetsCached = true;
  incoming.files[key] = 'different HTML';
  const { next } = planRestore(current, restore(incoming));
  assert.equal(next.files[key], current.files[key]);
  assert.equal(next.novels[0].chapters[0].desktopAssetsCached, false);
});

test('repairing a corrupt HTML uses the imported matching image even when the ZIP lists it first', () => {
  const current = oldState();
  const key = 'Novels/site/4/10/index.html';
  const image = 'Novels/site/4/10/0.b64.png';
  current.files[image] = 'old image';
  current.novels[0].chapters[0].desktopAssetsCached = false;
  const incoming = structuredClone(current);
  incoming.files = { [image]: 'new image', [key]: 'healthy HTML' };
  incoming.novels[0].chapters[0].desktopAssetsCached = true;
  const { next } = planRestore(current, restore(incoming), x => x, (_name, value) => value,
    name => name !== key);
  assert.equal(next.files[key], 'healthy HTML');
  assert.equal(next.files[image], 'new image');
  assert.equal(next.novels[0].chapters[0].desktopAssetsCached, true);
  assert.equal(current.files[image], 'old image');
});

test('retained complete local assets stay complete on a metadata-only restore', () => {
  const current = oldState();
  current.novels[0].chapters[0].desktopAssetsCached = true;
  const incoming = structuredClone(current);
  incoming.files = {};
  incoming.novels[0].chapters[0].isDownloaded = false;
  incoming.novels[0].chapters[0].desktopAssetsCached = false;
  const { next } = planRestore(current, restore(incoming));
  assert.equal(next.novels[0].chapters[0].isDownloaded, true);
  assert.equal(next.novels[0].chapters[0].desktopAssetsCached, true);
});

test('different retained HTML never gets numbered images from another revision', () => {
  const current = oldState();
  const key = 'Novels/site/4/10/index.html';
  const image = 'Novels/site/4/10/0.b64.png';
  current.novels[0].chapters[0].desktopAssetsCached = false;
  const incoming = structuredClone(current);
  incoming.files[key] = 'different HTML';
  incoming.files[image] = 'different revision image';
  incoming.novels[0].chapters[0].desktopAssetsCached = true;
  const { next } = planRestore(current, restore(incoming));
  assert.equal(next.files[key], current.files[key]);
  assert.equal(Object.hasOwn(next.files, image), false);
  assert.equal(next.novels[0].chapters[0].desktopAssetsCached, false);
});

test('equivalent HTML with remapped Android IDs can recover a missing local image', () => {
  const current = oldState();
  const key = 'Novels/site/4/10/index.html';
  const image = 'Novels/site/4/10/0.b64.png';
  current.files[key] = '<img src="file:///Novels/site/4/10/0.b64.png">';
  const incoming = structuredClone(current);
  incoming.novels[0].id = 44;
  incoming.novels[0].chapters[0].id = 100;
  incoming.files = {
    'Novels/site/44/100/index.html': '<img src="file:///Novels/site/44/100/0.b64.png">',
    'Novels/site/44/100/0.b64.png': 'image bytes',
  };
  const { next } = planRestore(current, restore(incoming), x => x,
    (_name, html, replacements) => rewriteOfflineReferences(html, replacements));
  assert.equal(next.files[key], current.files[key]);
  assert.equal(next.files[image], 'image bytes');
});

test('restore recalculates asset completeness only for chapters whose files changed', () => {
  const current = oldState();
  const key = 'Novels/site/4/10/index.html';
  const image = 'Novels/site/4/10/0.b64.png';
  current.novels[0].chapters[0].desktopAssetsCached = false;
  const incoming = structuredClone(current);
  incoming.files[image] = 'recovered image';
  const inspected = [];
  const inspect = (name, files) => {
    inspected.push(name);
    return Object.hasOwn(files, image);
  };
  const { next } = planRestore(current, restore(incoming), x => x,
    (_name, value) => value, () => true, inspect);
  assert.equal(next.novels[0].chapters[0].desktopAssetsCached, true);
  assert.deepEqual(inspected, [key]);
  inspected.length = 0;
  planRestore(next, restore(next), x => x, (_name, value) => value, () => true, inspect);
  assert.deepEqual(inspected, []);
});

test('restore repairs missing source bundles and covers but retains working local content', () => {
  const current = oldState();
  const incoming = oldState();
  incoming.files['Plugins/site/index.js'] = '@file:' + 'd'.repeat(64);
  incoming.files['Covers/4'] = '@file:' + 'e'.repeat(64);
  const repair = planRestore(current, restore(incoming), files => files,
    (_name, value) => value, name => !name.startsWith('Plugins/') && !name.startsWith('Covers/'));
  assert.equal(repair.next.files['Plugins/site/index.js'], incoming.files['Plugins/site/index.js']);
  assert.equal(repair.next.files['Covers/4'], incoming.files['Covers/4']);
  assert.equal(repair.next.files['Novels/site/4/10/index.html'], current.files['Novels/site/4/10/index.html']);
  assert.deepEqual(planRestore(current, restore(incoming)).next.files, current.files);
});

test('repeated Android imports carry new language back to mobile without resetting PC controls', () => {
  const current = oldState();
  current.settings = { ...current.settings, APP_LOCALE: 'zh-TW',
    desktopInterfaceLanguage: 'pt-BR', desktopReaderAutoHide: false,
    desktopFontFamily: 'serif', desktopBackupDirectory: '/my/drive' };
  current.novels[0].desktopPinned = true;
  const incoming = structuredClone(current);
  delete incoming.novels[0].desktopPinned;
  incoming.settings = { APP_LOCALE: 'en', CHAPTER_READER_SETTINGS: '{"fontFamily":"lora"}' };
  const next = planRestore(current, restore(incoming)).next;
  assert.equal(next.settings.APP_LOCALE, 'en');
  assert.equal(next.settings.desktopInterfaceLanguage, 'en');
  assert.equal(next.settings.desktopFontFamily, 'serif');
  assert.equal(next.settings.desktopBackupDirectory, '/my/drive');
  assert.equal(next.settings.desktopReaderAutoHide, false);
  assert.equal(next.novels[0].desktopPinned, true);
  incoming.settings.APP_LOCALE = 'ar';
  const again = planRestore(next, restore(incoming)).next;
  assert.equal(again.settings.desktopInterfaceLanguage, 'en');
  assert.equal(again.settings.APP_LOCALE, 'ar');
  assert.equal(again.novels[0].desktopPinned, true);
});

test('legacy integer download flags retain real offline data', () => {
  const current = oldState();
  const incoming = structuredClone(current);
  incoming.novels[0].chapters[0].isDownloaded = 1;
  current.novels[0].chapters[0].isDownloaded = 0;
  assert.equal(planRestore(current, restore(incoming)).next.novels[0].chapters[0].isDownloaded, true);
});

test('partial Android appearance import retains the native AMOLED companion and local palette', () => {
  const current = oldState();
  current.settings = { ...current.settings, THEME_MODE: 'dark', AMOLED_BLACK: true,
    CUSTOM_ACCENT_COLOR: '#123456', desktopTheme: 'oled', desktopPalette: 'teal' };
  const incoming = structuredClone(current);
  incoming.settings = { THEME_MODE: 'dark', APP_THEME_ID: 104 };
  const result = planRestore(current, restore(incoming)).next;
  assert.equal(result.settings.desktopTheme, 'oled');
  assert.equal(result.settings.desktopPalette, 'teal');
  assert.equal(result.settings.APP_THEME_ID, 104);
  assert.equal(result.settings.AMOLED_BLACK, true);
});
