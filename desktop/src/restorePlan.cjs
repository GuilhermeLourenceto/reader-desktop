// Non-destructive restore for LNReader Android and Reader Desktop archives.
const { isDeepStrictEqual } = require('node:util');
const { validateState } = require('./storage.cjs');
const { fromAndroidPreferences, mergeAndroidPreferences } = require('./state/backupPreferences.cjs');
const { preserveDesktopPreferences } = require('./state/preserveDesktopPreferences.cjs');

// A replacement's destination may itself be another original path. Apply
// the mapping to original matches only; never scan generated output again.
function rewriteOfflineReferences(html, replacements) {
  const targets = replacements instanceof Map
    ? replacements : new Map(replacements.map(({ from, to }) => [from, to]));
  return html.replace(/\/Novels\/[^/]+\/\d+\/\d+\//g, original =>
    targets.get(original) ?? original);
}

function allocateIds(existing, incoming) {
  const used = new Set();
  let next = 1;
  for (const id of existing) {
    if (!Number.isSafeInteger(id)) continue;
    used.add(id);
    next = Math.max(next, id + 1);
  }
  for (const id of incoming)
    if (Number.isSafeInteger(id)) next = Math.max(next, id + 1);
  return preferred => {
    if (Number.isSafeInteger(preferred) && preferred >= 0 && !used.has(preferred)) {
      used.add(preferred);
      return preferred;
    }
    while (used.has(next)) next++;
    if (!Number.isSafeInteger(next)) throw new Error('Não há IDs disponíveis');
    used.add(next);
    return next++;
  };
}

function* chapterIdsOf(novels) {
  for (const novel of novels)
    for (const chapter of novel.chapters) yield chapter.id;
}

function planRestore(current, restored, importFiles = files => files,
  rewriteHtml = (_name, value) => value, canKeepLocal = () => true,
  inspectAssets = () => undefined) {
  const { state: backup, sections } = restored;
  const missing = new Set(restored.missingSections || []);
  const restoreLibrary = sections.library && !missing.has('library');
  const restorePlugins = sections.plugins && !missing.has('plugins');
  const next = { ...current, files: { ...current.files } };
  const sourceBooks = new Map();
  const sourceIds = new Map();
  const localChapters = new Map();
  const replacedHtml = new Set();
  const differentLocalHtml = new Set();
  const changedAssets = new Set();

  if (restoreLibrary) {
    const allocateNovel = allocateIds(
      current.novels.map(n => n.id), backup.novels.map(n => n.id));
    const allocateChapter = allocateIds(
      chapterIdsOf(current.novels), chapterIdsOf(backup.novels));
    const novels = [...current.novels];
    const positions = new Map(novels.map((novel, i) => [novel.id, i]));
    const bySource = new Map(novels.map(n => [JSON.stringify([n.pluginId, n.path]), n]));
    const seen = new Set();

    for (const novel of backup.novels) {
      const identity = JSON.stringify([novel.pluginId, novel.path]);
      if (seen.has(identity)) throw new Error('Obras duplicadas no backup');
      seen.add(identity);
      const previous = bySource.get(identity);
      const id = previous ? previous.id : allocateNovel(novel.id);
      const oldChapters = new Map((previous?.chapters || []).map(c => [c.path, c]));
      const chapters = [], chapterIds = new Map(), chapterPaths = new Set();
      for (const chapter of novel.chapters) {
        if (chapterPaths.has(chapter.path)) throw new Error('Capítulos duplicados no backup');
        chapterPaths.add(chapter.path);
        const old = oldChapters.get(chapter.path);
        const chapterId = old ? old.id : allocateChapter(chapter.id);
        const merged = { ...old, ...chapter, id: chapterId };
        if (old) {
          const key = `Novels/${novel.pluginId}/${id}/${chapterId}/index.html`;
          if (old.isDownloaded === true || old.isDownloaded === 1 || Object.hasOwn(current.files, key))
            localChapters.set(key, old);
        }
        if (old?.novelId != null || chapter.novelId != null) merged.novelId = id;
        chapters.push(merged);
        chapterIds.set(chapter.id, chapterId);
      }
      for (const old of previous?.chapters || [])
        if (!chapterPaths.has(old.path)) chapters.push(old);
      const merged = { ...previous, ...novel, id, chapters };
      // Fixation is a Desktop feature, not a field owned by Android.
      // Existing explicit choices survive both Android and Desktop imports.
      if (previous && typeof previous.desktopPinned === 'boolean')
        merged.desktopPinned = previous.desktopPinned;
      else if (!restored.isDesktopBackup || typeof merged.desktopPinned !== 'boolean')
        delete merged.desktopPinned;
      if (previous) novels[positions.get(previous.id)] = merged;
      else {
        positions.set(id, novels.length);
        novels.push(merged);
      }
      bySource.set(identity, merged);
      sourceBooks.set(novel.pluginId + '/' + novel.id, {
        oldNovelId: novel.id, novelId: id, chapterIds,
      });
      sourceIds.set(novel.id, id);
    }
    next.novels = novels;

    if (!missing.has('categories')) {
      const categories = [...current.categories];
      const allocateCategory = allocateIds(
        current.categories.map(c => c.id), backup.categories.map(c => c.id));
      for (const category of backup.categories) {
        const ids = [...new Set(category.novelIds.map(id => sourceIds.get(id))
          .filter(id => id !== undefined))];
        const position = categories.findIndex(c => c.name === category.name);
        if (position < 0) {
          categories.push({ ...category, id: allocateCategory(category.id), novelIds: ids });
        } else {
          categories[position] = {
            ...categories[position],
            novelIds: [...new Set([...categories[position].novelIds, ...ids])],
          };
        }
      }
      next.categories = categories;
    }
  }

  if (sections.settings && !missing.has('settings')) {
    // Keep local PC preferences, but refresh valid native Android values
    // so the next export cannot resurrect an older mobile preference.
    const settings = restored.isDesktopBackup
      ? { ...backup.settings, ...current.settings }
      : mergeAndroidPreferences(current.settings, backup.settings);
    // Desktop options are local to this installation; Android does not own them.
    for (const key of Object.keys(settings)) {
      if (!key.startsWith('desktop')) continue;
      if (Object.hasOwn(current.settings, key)) settings[key] = current.settings[key];
      else delete settings[key];
    }
    // Apply only exact Android equivalents. Unavailable or unknown values
    // must never reset local Desktop choices such as auto-hide controls.
    if (!restored.isDesktopBackup)
      Object.assign(settings, fromAndroidPreferences(backup.settings, current.settings));
    // Onboarding completion belongs to this installation, not the archive.
    next.settings = preserveDesktopPreferences(current.settings, settings);
  }

  if (restorePlugins) {
    const plugins = [...current.plugins];
    const installed = new Set(plugins.map(plugin => plugin.id));
    for (const plugin of backup.plugins) {
      if (!installed.has(plugin.id)) {
        plugins.push(plugin);
        installed.add(plugin.id);
      }
    }
    next.plugins = plugins;
  }
  next.repositories = [...new Set([...current.repositories, ...backup.repositories])];
  next.pluginStorage = { ...backup.pluginStorage, ...current.pluginStorage };

  const imported = importFiles(backup.files);
  const candidates = [];
  for (const [name, value] of Object.entries(imported)) {
    if (restorePlugins && name.startsWith('Plugins/')) {
      if (!Object.hasOwn(next.files, name) ||
          (next.files[name] !== value && !canKeepLocal(name, next.files[name])))
        next.files[name] = value;
      continue;
    }
    if (!restoreLibrary) continue;
    if (name.startsWith('Covers/')) {
      const oldId = Number(name.slice(7));
      if (sourceIds.has(oldId)) {
        const target = 'Covers/' + sourceIds.get(oldId);
        if (!Object.hasOwn(next.files, target) ||
            (next.files[target] !== value && !canKeepLocal(target, next.files[target])))
          next.files[target] = value;
      }
      continue;
    }
    const match = /^Novels\/([^/]+)\/(\d+)\/(.*)$/.exec(name);
    if (!match) continue;
    const [, pluginId, sourceNovelId, remainder] = match;
    const mapping = sourceBooks.get(pluginId + '/' + sourceNovelId);
    if (!mapping) continue;
    let translated = remainder;
    const chapterFile = /^(\d+)\/(.*)$/.exec(remainder);
    if (chapterFile) {
      const newId = mapping.chapterIds.get(Number(chapterFile[1]));
      if (newId === undefined) continue;
      translated = newId + '/' + chapterFile[2];
    }
    const target = 'Novels/' + pluginId + '/' + mapping.novelId + '/' + translated;
    candidates.push({ name, value, target, mapping, chapterFile, pluginId });
  }

  // Select the HTML revision before its images, regardless of ZIP entry order.
  for (const { name, value, target, mapping, pluginId } of candidates) {
    if (!name.endsWith('/index.html')) continue;
    let content = value;
    {
      // Build a novel's mapping once, not once per downloaded chapter.
      // The same mapping is passed to every HTML belonging to that novel.
      if (!mapping.replacements) {
        mapping.replacements = new Map();
        for (const [oldId, newId] of mapping.chapterIds)
          if (mapping.oldNovelId !== mapping.novelId || oldId !== newId)
            mapping.replacements.set(
              '/Novels/' + pluginId + '/' + mapping.oldNovelId + '/' + oldId + '/',
              '/Novels/' + pluginId + '/' + mapping.novelId + '/' + newId + '/',
            );
      }
      if (mapping.replacements.size) content = rewriteHtml(name, value, mapping.replacements);
    }
    // Compare after rewriting paths: equivalent Android and Desktop HTML
    // may use different numeric IDs. Do not mistake that for a new revision.
    if (Object.hasOwn(next.files, target)) {
      if (next.files[target] === content) continue;
      if (canKeepLocal(target, next.files[target])) {
        differentLocalHtml.add(target);
        continue;
      }
    }
    next.files[target] = content;
    replacedHtml.add(target);
  }
  for (const { name, value, target, chapterFile } of candidates) {
    if (name.endsWith('/index.html')) continue;
    const htmlKey = chapterFile ? target.split('/').slice(0, 4).join('/') + '/index.html' : null;
    // Numbered image names can refer to different content in different
    // revisions. Never fill a retained different HTML with imported images.
    if (differentLocalHtml.has(htmlKey)) continue;
    // A repaired HTML must use the imported revision's matching assets.
    if (Object.hasOwn(next.files, target) && !replacedHtml.has(htmlKey) &&
        (next.files[target] === value || canKeepLocal(target, next.files[target]))) continue;
    next.files[target] = value;
    if (htmlKey) changedAssets.add(htmlKey);
  }

  if (restoreLibrary) {
    // Only matched chapters with a local download/file need an old
    // metadata reference. Unmatched local chapters already carry their flags.
    next.novels = next.novels.map(novel => ({
      ...novel,
      chapters: novel.chapters.map(chapter => {
        const key = 'Novels/' + novel.pluginId + '/' + novel.id + '/' +
          chapter.id + '/index.html';
        const present = Object.hasOwn(next.files, key);
        const local = localChapters.get(key);
        // Legacy SQLite backups can encode booleans as integers.
        const downloaded = present && (chapter.isDownloaded === true ||
          chapter.isDownloaded === 1 || local?.isDownloaded === true ||
          local?.isDownloaded === 1);
        const result = { ...chapter, isDownloaded: downloaded };
        // Completeness belongs to the HTML actually retained, not the
        // metadata of another revision. Preserve the legacy absent flag.
        if (local && present && !replacedHtml.has(key)) {
          if (Object.hasOwn(local, 'desktopAssetsCached'))
            result.desktopAssetsCached = local.desktopAssetsCached;
          else delete result.desktopAssetsCached;
        } else if (!present && Object.hasOwn(result, 'desktopAssetsCached')) {
          result.desktopAssetsCached = false;
        }
        // Inspect only chapters whose HTML or asset slots actually changed.
        // A metadata-only restore must not trigger a library-wide disk scan.
        if (downloaded && (replacedHtml.has(key) || changedAssets.has(key))) {
          const complete = inspectAssets(key, next.files);
          if (typeof complete === 'boolean') result.desktopAssetsCached = complete;
        }
        return result;
      }),
    }));
  }
  const validated = validateState(next);
  return { next: validated, changed: !isDeepStrictEqual(current, validated) };
}

module.exports = { planRestore, rewriteOfflineReferences };
