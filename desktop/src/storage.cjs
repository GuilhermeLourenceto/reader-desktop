const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const {
  READER_HIDE_DELAY_MIN,
  READER_HIDE_DELAY_MAX,
} = require('./domain/readerChromeDelay.cjs');

const isReference = value =>
  typeof value === 'string' && /^@file:[a-f0-9]{64}$/.test(value);

class DiskFiles {
  constructor(directory) {
    this.directory = directory;
    fs.mkdirSync(directory, { recursive: true });
  }
  write(buffer) {
    const hash = createHash('sha256').update(buffer).digest('hex');
    const target = path.join(this.directory, hash);
    // The incoming buffer was already SHA-256 hashed to name the immutable
    // blob. Comparing the existing bytes directly avoids re-hashing large
    // downloaded chapters on every restore, while still repairing corruption.
    const matchesStored = () => {
      try {
        return fs.readFileSync(target).equals(buffer);
      } catch (error) {
        if (error.code === 'ENOENT') return false;
        throw error;
      }
    };
    if (!matchesStored()) {
      const temporary = target + '.' + randomUUID() + '.tmp';
      try {
        const handle = fs.openSync(temporary, 'wx');
        try {
          fs.writeFileSync(handle, buffer);
          fs.fsyncSync(handle);
        } finally {
          fs.closeSync(handle);
        }
        try {
          fs.renameSync(temporary, target);
        } catch (error) {
          // Another writer may already have published this immutable blob.
          // Windows can reject replacing it while that writer is reading it.
          if (!matchesStored()) throw error;
        }
      } finally {
        if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
      }
    }
    return '@file:' + hash;
  }
  read(value) {
    if (!isReference(value)) return Buffer.from(value, 'base64');
    const buffer = fs.readFileSync(path.join(this.directory, value.slice(6)));
    if (createHash('sha256').update(buffer).digest('hex') !== value.slice(6)) {
      const error = new Error(
        'Arquivo baixado corrompido. Baixe o capítulo novamente.',
      );
      error.code = 'CORRUPT_FILE';
      throw error;
    }
    return buffer;
  }
  import(files) {
    return Object.fromEntries(
      Object.entries(files).map(([name, value]) => [
        name,
        isReference(value) ? value : this.write(Buffer.from(value, 'base64')),
      ]),
    );
  }
  size(value) {
    return isReference(value)
      ? fs.statSync(path.join(this.directory, value.slice(6))).size
      : Buffer.byteLength(value, 'base64');
  }
  export(files, select = () => true, ignoreMissing = false) {
    const output = {};
    for (const [name, value] of Object.entries(files)) {
      if (!select(name)) continue;
      try {
        output[name] = this.read(value).toString('base64');
      } catch (error) {
        if (!ignoreMissing || error.code !== 'ENOENT') throw error;
      }
    }
    return output;
  }
  // Clean only blobs first created by the cancelled import, never the
  // existing library or unrelated files. Hashes are not filesystem paths.
  async cleanupImported(hashes, retainedFiles = {}) {
    const retained = new Set(Object.values(retainedFiles)
      .filter(isReference).map(value => value.slice(6)));
    const pending = [...new Set(hashes || [])].filter(hash =>
      typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash) &&
      !retained.has(hash),
    );
    // Limit filesystem concurrency rather than blocking Electron's main thread.
    let index = 0;
    const remove = async () => {
      while (index < pending.length) {
        const hash = pending[index++];
        try {
          await fs.promises.unlink(path.join(this.directory, hash));
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(8, pending.length) }, remove));
  }
  // Only detach numbered image references when a new chapter revision is
  // complete. Keep physical blobs for the current backup and recovery
  // indexes; the existing startup pruning handles their eventual lifetime.
  retireChapterImages(files, chapterKey, html) {
    if (!/^Novels\/[^/]+\/\d+\/\d+\/index\.html$/.test(chapterKey)) return;
    const prefix = chapterKey.slice(0, -'index.html'.length);
    const candidates = new Set(Object.keys(files).filter(name =>
      name.startsWith(prefix) &&
      /^\d+\.b64\.png$/.test(name.slice(prefix.length)) &&
      !html.includes(name.slice(prefix.length))));
    if (!candidates.size) return;
    // Do not hash the images themselves. Even a corrupt logical slot may
    // still be needed by another chapter and repaired later by an import.
    // Check references before detaching any slot. Bound synchronous work;
    // on large or damaged libraries conservatively leave slots alone.
    // Reject an oversized scan before opening any HTML. The former loop
    // read up to 512 chapters on every refresh only to abandon the result.
    const chapters = [];
    for (const name in files) {
      if (!Object.hasOwn(files, name) || name === chapterKey || !name.endsWith('/index.html')) continue;
      if (chapters.length === 512) return;
      chapters.push(files[name]);
    }
    let bytes = 0;
    for (const reference of chapters) {
      try {
        bytes += this.size(reference);
        if (bytes > 8 * 1024 * 1024) return;
      } catch { return; }
    }
    for (const reference of chapters) {
      try {
        const other = this.read(reference).toString('utf8');
        for (const candidate of candidates)
          if (other.includes(candidate) || other.includes(encodeURI(candidate)))
            candidates.delete(candidate);
        if (!candidates.size) return;
      } catch { return; }
    }
    for (const name of candidates) delete files[name];
  }
  prune(files, ...recoveryFiles) {
    // Recovery snapshots can refer to different versions of the same
    // logical chapter. Union the hashes, never merge their path keys.
    const retained = new Set();
    for (const snapshot of [files, ...recoveryFiles])
      for (const reference of Object.values(snapshot))
        if (isReference(reference)) retained.add(reference.slice(6));
    for (const name of fs.readdirSync(this.directory)) {
      if (/^[a-f0-9]{64}(?:\.tmp)?$/.test(name) && !retained.has(name))
        fs.unlinkSync(path.join(this.directory, name));
    }
  }
}

function validateState(input) {
  if (
    !input ||
    typeof input !== 'object' ||
    !Array.isArray(input.novels) ||
    !Array.isArray(input.plugins)
  )
    throw new Error('Biblioteca inválida');
  const state = {
    categories: [],
    settings: {},
    repositories: [],
    pluginStorage: {},
    files: {},
    ...input,
  };
  for (const key of ['categories', 'repositories'])
    if (!Array.isArray(state[key])) throw new Error(`Dados inválidos: ${key}`);
  for (const key of ['settings', 'files', 'pluginStorage'])
    if (
      !state[key] ||
      typeof state[key] !== 'object' ||
      Array.isArray(state[key])
    )
      throw new Error(`Dados inválidos: ${key}`);
  const ids = new Set();
  for (const novel of state.novels) {
    if (
      !novel ||
      !Number.isSafeInteger(novel.id) ||
      novel.id < 0 ||
      ids.has(novel.id) ||
      typeof novel.name !== 'string' ||
      typeof novel.path !== 'string' ||
      typeof novel.pluginId !== 'string' ||
      !Array.isArray(novel.chapters)
    )
      throw new Error('Obra inválida na biblioteca');
    ids.add(novel.id);
    for (const field of ['author', 'status', 'summary', 'cover'])
      if (novel[field] != null && typeof novel[field] !== 'string')
        throw new Error(`Metadado inválido na biblioteca: ${field}`);
    if (
      novel.genres != null &&
      typeof novel.genres !== 'string' &&
      (!Array.isArray(novel.genres) ||
        novel.genres.some(value => typeof value !== 'string'))
    )
      throw new Error('Gêneros inválidos na biblioteca');
    if (
      novel.totalPages != null &&
      (!Number.isSafeInteger(Number(novel.totalPages)) ||
        Number(novel.totalPages) < 0 ||
        Number(novel.totalPages) > 10000)
    )
      throw new Error('Paginação inválida na biblioteca');
    const chapterIds = new Set();
    for (const chapter of novel.chapters) {
      if (
        !chapter ||
        !Number.isSafeInteger(chapter.id) ||
        chapter.id < 0 ||
        chapterIds.has(chapter.id) ||
        typeof chapter.path !== 'string' ||
        typeof chapter.name !== 'string'
      )
        throw new Error('Capítulo inválido na biblioteca');
      chapterIds.add(chapter.id);
    }
  }
  if (
    state.plugins.some(
      plugin =>
        !plugin ||
        typeof plugin.id !== 'string' ||
        typeof plugin.url !== 'string' ||
        ['name', 'lang', 'version', 'site', 'iconUrl'].some(
          key => plugin[key] != null && typeof plugin[key] !== 'string',
        ),
    )
  )
    throw new Error('Fonte inválida na biblioteca');
  if (
    state.categories.some(
      category =>
        !category ||
        typeof category.name !== 'string' ||
        !Array.isArray(category.novelIds),
    )
  )
    throw new Error('Categoria inválida na biblioteca');
  if (Object.values(state.files).some(value => typeof value !== 'string'))
    throw new Error('Arquivos inválidos na biblioteca');
  if (state.repositories.some(value => typeof value !== 'string'))
    throw new Error('Repositórios inválidos');
  if (
    Object.entries(state.pluginStorage).some(
      ([key, value]) =>
        !key.startsWith('plugin_db:') || typeof value !== 'string',
    )
  )
    throw new Error('Cache das fontes inválido');
  for (const [key, minimum, maximum] of [
    ['desktopFontSize', 14, 40],
    ['desktopLineHeight', 1.2, 2.6],
    ['desktopReaderWidth', 500, 1200],
    ['desktopPageStep', 0, 100],
    ['desktopReaderHideDelay', READER_HIDE_DELAY_MIN, READER_HIDE_DELAY_MAX],
  ]) {
    const value = state.settings[key];
    if (
      value != null &&
      (!Number.isFinite(value) || value < minimum || value > maximum)
    )
      throw new Error(`Configuração inválida: ${key}`);
  }
  for (const key of [
    'desktopFontFamily',
    'desktopReaderTheme',
    'desktopTheme',
    'desktopTextAlign',
    'desktopCoverSize',
    'desktopPalette',
    'desktopPagination',
  ])
    if (state.settings[key] != null && typeof state.settings[key] !== 'string')
      throw new Error(`Configuração inválida: ${key}`);
  if (
    state.settings.desktopPagination != null &&
    !['scroll', 'pages'].includes(state.settings.desktopPagination)
  )
    throw new Error('Configuração inválida: desktopPagination');
  return state;
}

function writeState(filename, state) {
  const temporary = filename + '.tmp';
  const handle = fs.openSync(temporary, 'w');
  try {
    fs.writeFileSync(handle, JSON.stringify(state));
    fs.fsyncSync(handle);
  } finally {
    fs.closeSync(handle);
  }
  if (fs.existsSync(filename)) fs.copyFileSync(filename, filename + '.bak');
  fs.renameSync(temporary, filename);
}

function readState(filename, fallback) {
  const candidates = [filename, filename + '.bak', filename + '.tmp'];
  let failure;
  for (const candidate of candidates) {
    let bytes;
    try {
      bytes = fs.readFileSync(candidate, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      // An offline drive, permissions failure or I/O error is not a
      // missing library. Never initialize an empty profile or replace
      // its current index with a possibly stale recovery snapshot.
      throw new Error(
        'Não foi possível acessar a biblioteca. Os arquivos foram preservados.',
        { cause: error },
      );
    }
    try {
      const state = validateState(JSON.parse(bytes));
      if (candidate !== filename) {
        if (fs.existsSync(filename))
          fs.copyFileSync(filename, filename + `.corrupt-${Date.now()}`);
        fs.copyFileSync(candidate, filename);
      }
      return { state, recovered: candidate !== filename };
    } catch (error) {
      failure = error;
    }
  }
  if (failure)
    throw new Error(
      'Não foi possível ler a biblioteca nem sua cópia de recuperação. Os arquivos foram preservados.',
      { cause: failure },
    );
  return { state: fallback(), recovered: false };
}
// One chapter transaction at a time (the download queue is sequential).
// Only immutable blob references are staged; image bytes never accumulate
// in memory and no incomplete logical image slot enters library.json.
function createChapterStaging({ diskFiles, getState, commit }) {
  let pending = null;
  const validChapter = name => /^Novels\/[^/]+\/\d+\/\d+\/index\.html$/.test(name);
  const requireStage = (token, name) => {
    if (!pending || pending.token !== token || pending.name !== name)
      throw new Error('Invalid chapter transaction');
    return pending;
  };
  return {
    begin(name) {
      if (!validChapter(name)) throw new Error('Invalid chapter path');
      // A restarted renderer can abandon a previous transaction. Immutable
      // unreferenced blobs are retained until safe startup pruning.
      pending = { token: randomUUID(), name, previous: getState().files[name], images: new Map() };
      return pending.token;
    },
    stage(name, { token, data } = {}) {
      const chapter = name.slice(0, name.lastIndexOf('/') + 1) + 'index.html';
      const transaction = requireStage(token, chapter);
      if (!/^\d+\.b64\.png$/.test(name.slice(name.lastIndexOf('/') + 1)) ||
          typeof data !== 'string' || !data.length || data.length >= 28 * 1024 * 1024 ||
          !/^[A-Za-z0-9+/]*={0,2}$/.test(data) ||
          Object.hasOwn(getState().files, name) || transaction.images.has(name) ||
          transaction.images.size >= 10000)
        throw new Error('Invalid staged image');
      transaction.images.set(name, diskFiles.write(Buffer.from(data, 'base64')));
    },
    publish(name, { token, html, complete } = {}) {
      const transaction = requireStage(token, name);
      if (typeof html !== 'string' || html.length >= 20 * 1024 * 1024 ||
          typeof complete !== 'boolean') throw new Error('Invalid chapter content');
      const current = getState();
      if (current.files[name] !== transaction.previous)
        throw new Error('Chapter changed during download');
      const files = { ...current.files };
      for (const [key, reference] of transaction.images) {
        if (Object.hasOwn(files, key)) throw new Error('Image slot changed during download');
        files[key] = reference;
      }
      files[name] = diskFiles.write(Buffer.from(html));
      if (complete) diskFiles.retireChapterImages(files, name, html);
      commit({ ...current, files });
      pending = null;
    },
    abort(name, token) {
      if (pending?.token === token && pending.name === name) pending = null;
    },
    clear() { pending = null; },
  };
}

module.exports = { DiskFiles, validateState, writeState, readState, createChapterStaging };
