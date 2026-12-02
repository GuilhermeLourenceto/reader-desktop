// Extreme renderer test: large synthetic library in a disposable Electron
// userData directory, using the REAL application bundle and navigation.
// This must never touch the actual user profile, networks, or release files.
const { app } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const { captureMemoryMetrics } = require('./linux-memory-metrics.cjs');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lnreader-huge-ui-'));
const bookCount = 10000;
const chapterCount = 20;
const state = {
  novels: Array.from({ length: bookCount }, (_, i) => ({
    id: i + 1,
    name: 'Synthetic Library Entry ' + String(i + 1).padStart(5, '0'),
    pluginId: 'stress',
    path: '/stress/' + (i + 1),
    inLibrary: true,
    chapters: Array.from({ length: chapterCount }, (_, j) => ({
      id: i * chapterCount + j + 1,
      novelId: i + 1,
      name: 'Chapter ' + (j + 1),
      path: '/stress/' + (i + 1) + '/' + (j + 1),
      progress: (i + j) % 4 === 0 ? 100 : 0,
      bookmark: j === 1,
      unread: (i + j) % 4 !== 0,
      isDownloaded: i % 5 === 0 && j === 0,
      readTime: i < 1500 && j === 0
        ? new Date(Date.UTC(2026, 0, 1) + i * 60000).toISOString()
        : undefined,
    })),
  })),
  categories: [
    { id: 1, name: 'Stress Selection',
      novelIds: Array.from({ length: 2500 }, (_, i) => i * 4 + 1) },
  ],
  files: {}, settings: { desktopInterfaceLanguage: 'pt-BR' }, plugins: [], repositories: [], pluginStorage: {},
};
fs.writeFileSync(path.join(root, 'library.json'), JSON.stringify(state));
app.setPath('userData', root);
app.commandLine.appendSwitch('disable-gpu');
const started = performance.now();
let finished = false;
let window;
const deadline = setTimeout(() => {
  console.error('Giant library UI timed out after 150 seconds');
  finish(1);
}, 150000);
function finish(code) {
  if (finished) return;
  finished = true;
  clearTimeout(deadline);
  if (window && !window.isDestroyed()) window.destroy();
  try { fs.rmSync(root, { recursive: true, force: true }); } catch (error) {
    console.warn('Unable to delete disposable stress profile:', error.message);
  }
  app.exit(code);
}
app.on('browser-window-created', (_event, win) => {
  if (window) return;
  window = win;
  win.webContents.setBackgroundThrottling(false);
  win.webContents.once('did-finish-load', async () => {
    // Compare Xvfb's regular on-screen window against the offscreen test mode.
    // This is only for diagnostics, not a production Electron flag.
    if (process.argv.includes('--windowed-memory-profile')) win.showInactive();
    const js = source => win.webContents.executeJavaScript(source, true);
    const wait = async (predicate, label, timeout = 120000) => {
      const began = performance.now();
      while (performance.now() - began < timeout) {
        if (await js(predicate)) return;
        await new Promise(resolve => setTimeout(resolve, 300));
      }
      throw new Error('Timed out: ' + label);
    };
    try {
      await wait("document.querySelector('.grid[data-virtualized=\"true\"]') && document.querySelectorAll('.book').length>0 && !document.querySelector('.busy')", 'virtualized 10,000 book library', 30000);
      const startup = +((performance.now() - started) / 1000).toFixed(2);
      const initialCards = await js("document.querySelectorAll('.book').length");
      const startupMemory = captureMemoryMetrics(app.getAppMetrics());
      assert.ok(initialCards > 0 && initialCards < 100, 'large libraries must not render all cards');
      // Exercise the actual scroll container and prove the LAST book is reachable.
      await js("(()=>{const main=document.querySelector('main');main.scrollTop=main.scrollHeight;main.dispatchEvent(new Event('scroll'));return true})()");
      await wait("Array.from(document.querySelectorAll('.book strong')).some(node=>node.textContent.includes('10000'))", 'end of 10k book library');
      const endCards = await js("document.querySelectorAll('.book').length");
      assert.ok(endCards > 0 && endCards < 100, 'deep scroll must remain bounded');
      await js("(()=>{const main=document.querySelector('main');main.scrollTop=0;main.dispatchEvent(new Event('scroll'));return true})()");
      await wait("Array.from(document.querySelectorAll('.book strong')).some(node=>node.textContent.includes('00001'))", 'top book after deep scroll');
      const nav = async label => js(`(()=>{let b=[...document.querySelectorAll('button')].find(x=>(x.getAttribute('aria-label')||x.textContent.trim())===${JSON.stringify(label)});if(!b)throw Error('Missing nav '+${JSON.stringify(label)});b.click();return true})()`);
      await nav('Atualizações');
      await wait("Boolean(document.querySelector('.updates-page'))", 'Updates');
      await nav('Biblioteca');
      await wait("document.querySelector('.grid[data-virtualized=\"true\"]') && document.querySelectorAll('.book').length>0 && document.querySelectorAll('.book').length<100", 'Virtualized Library re-entry');
      // Search must filter the full 10k metadata collection, not just DOM items.
      await js("(()=>{const input=document.querySelector('input[aria-label=\"Pesquisar na biblioteca\"]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'Synthetic Library Entry 10000');input.dispatchEvent(new Event('input',{bubbles:true}));return true})()");
      await wait("document.querySelectorAll('.book').length===1 && document.querySelector('.book strong').textContent.includes('10000')", 'filtered last book');
      await js("(()=>{const input=document.querySelector('input[aria-label=\"Pesquisar na biblioteca\"]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'');input.dispatchEvent(new Event('input',{bubbles:true}));return true})()");
      await wait("document.querySelector('.grid[data-virtualized=\"true\"]') && document.querySelectorAll('.book').length>1", 'restore virtualized grid');
      // Test the real context-menu pin, ordering, persistence and unpin;
      // then continue the existing navigation/filter/download checks.
      await js("(()=>{const card=document.querySelectorAll('.book-card')[2];card.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:100,clientY:100}));return true})()");
      await nav('Fixar obra no topo');
      await wait("document.querySelector('.book strong')?.textContent.includes('00003') && !!document.querySelector('.book-card .pin-badge')", 'pinned book first');
      await wait("window.desktop.load({metadataOnly:true}).then(s=>s.novels[2].desktopPinned===true)", 'pin persisted');
      await js("(()=>{document.querySelector('.book-card').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:100,clientY:100}));return true})()");
      await nav('Desafixar obra do topo');
      await wait("document.querySelector('.book strong')?.textContent.includes('00001')", 'original ordering restored');
      // Exercise combined filters and order on a huge library without
      // mounting thousands of cards. Category 1 is every fourth novel;
      // downloaded novels are every fifth => precisely 500 matches.
      await nav('Filtrar biblioteca');
      await js("(()=>{const field=document.querySelector('#library-category');field.value='1';field.dispatchEvent(new Event('change',{bubbles:true}));return true})()");
      await wait("document.querySelector('.library-selection').textContent.includes('2500')", 'category covers 2500 books');
      await js("(()=>{const button=[...document.querySelectorAll('.library-status-options button')].find(node=>node.textContent.trim()==='Baixadas');button.click();return true})()");
      await wait("document.querySelector('.library-selection').textContent.includes('500')", 'combined category+downloads covers 500 books');
      await js("(()=>{const field=document.querySelector('#library-sort');field.value='name-desc';field.dispatchEvent(new Event('change',{bubbles:true}));return true})()");
      await wait("document.querySelector('.book strong')?.textContent.includes('09981')", 'descending sort on 500 filtered books');
      await js("(()=>{const button=[...document.querySelectorAll('.library-selection button')].find(node=>node.textContent.trim()==='Selecionar todos');button.click();return true})()");
      await wait("document.querySelector('.library-selection').dataset.selectedCount==='500'", 'select all 500 filtered books');
      assert.ok(await js("document.querySelectorAll('.book-card').length<100"), 'virtual grid bounded after filtering');
      await js("(()=>{const button=[...document.querySelectorAll('.library-selection button')].find(node=>node.textContent.trim()==='Cancelar seleção');button.click();return true})()");
      await js("(()=>{const button=[...document.querySelector('.filter-panel').querySelectorAll('button')].find(node=>node.textContent.trim()==='Limpar filtros');button.click();return true})()");
      await wait("document.querySelector('.library-selection').textContent.includes('10000')", 'clear filters restores full library');
      await nav('Filtrar biblioteca');
      await wait("document.querySelector('.filter-panel')===null", 'filter panel closed');
      // Select all matching books, not just the few cards currently mounted.
      await js("(()=>{const button=[...document.querySelectorAll('.library-selection button')].find(node=>node.textContent.trim()==='Selecionar todos');if(!button)throw Error('Select all missing');button.click();return true})()");
      await wait("document.querySelector('.library-selection').dataset.selectedCount==='10000'", 'select all 10k books');
      assert.equal(await js("document.querySelectorAll('.book-card.is-selected').length===document.querySelectorAll('.book-card').length"), true);
      await js("(()=>{const button=[...document.querySelectorAll('.library-selection button')].find(node=>node.textContent.trim()==='Cancelar seleção');if(!button)throw Error('Cancel selection missing');button.click();return true})()");
      await wait("document.querySelectorAll('.book-card.is-selected').length===0", 'clear 10k selection');
      // Deep history: only the first page should mount despite 1500 read records.
      await nav('Histórico');
      await wait("document.querySelectorAll('.history-row').length===100", 'history starts with 100 of 1500 records');
      await nav('Mostrar mais histórico');
      await wait("document.querySelectorAll('.history-row').length===200", 'history pages without losing chronology');
      await js("(()=>{const input=document.querySelector('input[aria-label=\"Pesquisar histórico\"]');const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;setter.call(input,'Synthetic Library Entry 01500');input.dispatchEvent(new Event('input',{bubbles:true}));return true})()");
      await wait("document.querySelectorAll('.history-row').length===1", 'history filters beyond initial page');
      await js("(()=>{const input=document.querySelector('input[aria-label=\"Pesquisar histórico\"]');const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;setter.call(input,'');input.dispatchEvent(new Event('input',{bubbles:true}));return true})()");
      await wait("document.querySelectorAll('.history-row').length===100", 'history resets paging after search');
      await nav('Biblioteca');
      await wait("document.querySelector('.grid[data-virtualized=\"true\"]') && document.querySelectorAll('.book').length<100", 'virtualized library after history');
      const persisted = await js('window.desktop.load({metadataOnly:true})');
      assert.equal(persisted.novels.length, bookCount);
      assert.equal(persisted.novels[0].chapters.length, chapterCount);
      assert.equal(persisted.categories[0].novelIds.length, 2500);
      const metrics = {
        pass: true,
        os: process.platform,
        books: bookCount,
        initialRenderedCards: initialCards,
        endRenderedCards: endCards,
        chapters: bookCount * chapterCount,
        syntheticHistoryEntries: 1500,
        historyInitialRenderedRows: 100,
        startupSeconds: startup,
        fullNavigationSeconds: +((performance.now() - started) / 1000).toFixed(2),
        environment: {
          offscreenTestMode: process.argv.includes('--visual-preview'),
          windowedXvfbProfile: process.argv.includes('--windowed-memory-profile'),
          gpuDisabledForTest: true,
        },
        startupMemory,
        finalMemory: captureMemoryMetrics(app.getAppMetrics()),
      };
      console.log('GIANT UI RESULT', JSON.stringify(metrics));
      finish(0);
    } catch (error) {
      try {
        const diagnostic = await js("(()=>{const grid=document.querySelector('.grid');const main=document.querySelector('main');return {cards:document.querySelectorAll('.book').length,virtualized:grid?.dataset.virtualized,gridWidth:grid?.clientWidth,gridHeight:grid?.scrollHeight,mainHeight:main?.clientHeight,mainScroll:main?.scrollTop,visibleText:document.body.innerText.slice(0,600)};})()");
        console.error('GIANT UI DIAGNOSTIC', JSON.stringify(diagnostic));
      } catch (diagnosticError) {
        console.error('GIANT UI diagnostic unavailable:', diagnosticError);
      }
      console.error('GIANT UI FAILURE', error);
      finish(1);
    }
  });
});
require('../dist/main.cjs');
