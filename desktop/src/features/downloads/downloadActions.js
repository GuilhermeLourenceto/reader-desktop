import { userMessageForError } from '../../domain/userFacingError.cjs';
// Download orchestration is isolated from the App component.
// Its dependencies are explicit so downloads retain the existing lifecycle and cancellation semantics.
import { t as translateMessage } from '../../i18n.cjs';
import { fileKey } from '../../state/libraryState';
import { errorText } from '../../sourceRuntime';
import { loadPlugin, fetchChapter } from '../../sourceClient';
import { withSourceDeadline } from '../../sourceGuards.cjs';

export function createDownloadActions({
  downloading, cancelDownload, setNotice, setDownloadProgress, changeChapterRows, downloadRevision, offlineActivity,
}) {
  // Only mark the chapter currently being changed. A reader of another
  // chapter must remain free to cache its own source response.
  const beginChapterMutation = key => {
    const activity = offlineActivity?.current;
    if (!activity) return () => {};
    activity.active.add(key);
    if (activity.reader?.key === key) activity.reader.overlapped = true;
    return () => activity.active.delete(key);
  };
  const deleteDownloads = async (book, ids) => {
    if (downloading.current) {
      setNotice(
        translateMessage('Aguarde ou pare a fila de downloads antes de apagar arquivos.'),
      );
      return;
    }
    if (
      !window.confirm(
        translateMessage('Apagar os arquivos baixados destes capítulos? Eles continuarão na lista e poderão ser baixados novamente.'),
      )
    )
      return;
    // Reserve the queue and every selected chapter before the first await.
    // Otherwise a batch download, restore or reader could start between
    // consecutive deletions and publish a new revision into a deleted slot.
    downloading.current = true;
    if (downloadRevision) downloadRevision.current++;
    const selected = [...new Set(ids)];
    const releases = selected.map(id => beginChapterMutation(fileKey(book, { id })));
    try {
      for (const id of selected) {
        await window.desktop.file(
          'removeTree',
          `Novels/${book.pluginId}/${book.id}/${id}`,
        );
        changeChapterRows(book.id, [id], {
          isDownloaded: false,
          desktopAssetsCached: false,
        });
      }
    } finally {
      for (const release of releases) release();
      downloading.current = false;
    }
  };
  const downloadChapters = async (book, ids, preserveCancellation = false, options = {}) => {
    const chosen = new Set(ids);
    const chapters = book.chapters.filter(
      (chapter) =>
        chosen.has(chapter.id) &&
        (typeof options.freshHtml === 'string' || !chapter.isDownloaded || chapter.desktopAssetsCached === false),
    );
    if (!chapters.length) {
      if (!preserveCancellation)
        setNotice(translateMessage('Nenhum capítulo pendente de download nesta seleção.'));
      return { attempted: 0, failures: [] };
    }
    if (!preserveCancellation) cancelDownload.current = false;
    const failures = [];
    let attempted = 0;
    try {
      setDownloadProgress({
        novelId: book.id,
        chapterId: null,
        index: 0,
        total: chapters.length,
        name: book.name,
        phase: 'source',
      });
      // Local text and valid offline images need no source initialization.
      // Resolve the plugin at most once per queue, only when network I/O is needed.
      let pluginPromise, pluginError;
      const getPlugin = () => {
        if (!pluginPromise) pluginPromise = Promise.resolve()
          .then(() => loadPlugin(book.pluginId))
          .catch(error => { pluginError = error; return null; });
        return pluginPromise;
      };
      const fetchFresh = async (chapter) => {
        if (!(await getPlugin())) throw pluginError || new Error('Fonte não instalada');
        return withSourceDeadline(() => fetchChapter(book.pluginId, chapter.path));
      };
      const parseContent = (content) => {
        if (
          typeof content !== 'string' ||
          !content.trim() ||
          content.length >= 20 * 1024 * 1024
        ) throw new Error('Capítulo vazio');
        const doc = new DOMParser().parseFromString(content, 'text/html');
        doc.querySelectorAll('script, style, noscript').forEach((element) => element.remove());
        if (!doc.body.textContent.trim() && !doc.querySelector('img[src]'))
          throw new Error('Capítulo sem conteúdo');
        return doc;
      };
      for (let index = 0; index < chapters.length; index++) {
        if (cancelDownload.current) break;
        const chapter = chapters[index];
        attempted++;
        setDownloadProgress({
          novelId: book.id,
          chapterId: chapter.id,
          index: index + 1,
          total: chapters.length,
          name: chapter.name,
          phase: 'content',
        });
        const endMutation = beginChapterMutation(fileKey(book, chapter));
        const chapterKey = fileKey(book, chapter);
        let stagingToken;
        try {
          let content = options.freshHtml;
          try {
            if (typeof content !== 'string') content = await window.desktop.file('tryRead', fileKey(book, chapter));
          } catch (error) {
            // A missing or corrupted local blob is not a reason to abandon
            // a download when the source can supply a replacement.
            void window.desktop.diagnostics.report({
              level: 'warning', code: 'RDR-CACHE-READ-FAILED', operation: 'reader',
              message: errorText(error),
            }).catch(() => {});
          }
          let doc;
          let reusedCache = false;
          try {
            doc = parseContent(content);
            reusedCache = typeof options.freshHtml !== 'string';
          } catch {
            // A nonempty but invalid cached document also needs a fresh fetch.
            doc = parseContent(await fetchFresh(chapter));
          }
          const prefix = fileKey(book, chapter).replace(/index\.html$/, '');
          const checkedImages = new Map();
          const validLocalImage = async (src) => {
            const marker = src.indexOf('/Novels/');
            const localKey = marker >= 0 ? src.slice(marker + 1) : '';
            if (!localKey.startsWith(prefix)) return false;
            if (!checkedImages.has(localKey)) {
              let valid = false;
              try { valid = (await window.desktop.file('verify', localKey)) === true; }
              catch { /* Missing/corrupt blob. */ }
              checkedImages.set(localKey, valid);
            }
            return checkedImages.get(localKey);
          };
          // Older Android archives may not record data-original-src. If the
          // only local copy of an image is missing, retry the source HTML once.
          // Do this before writing anything so a failed fetch keeps the cache.
          if (reusedCache) {
            for (const image of doc.querySelectorAll('img[src]')) {
              const src = image.getAttribute('src') || '';
              const original = image.getAttribute('data-original-src');
              if (/^file:/i.test(src) && !/^https?:\/\//i.test(original || '') &&
                  !(await validLocalImage(src))) {
                if (!(await getPlugin())) break;
                doc = parseContent(await fetchFresh(chapter));
                checkedImages.clear();
                break;
              }
            }
          }
          let imageFailures = 0;
          const images = [...doc.querySelectorAll('img[src]')];
          let nextImageIndex = images.length;
          // Keep only URLs and logical keys, not image buffers. Repeated
          // image references need one successful fetch and one file write.
          const downloadedUrls = new Map();
          setDownloadProgress((progress) =>
            progress?.novelId === book.id && progress.chapterId === chapter.id
              ? {
                  ...progress,
                  phase: 'images',
                  imageIndex: 0,
                  imageTotal: images.length,
                }
              : progress,
          );
          for (const [imageIndex, image] of images.entries()) {
            try {
              let src = (image.getAttribute('src') || '').trim();
              if (!src) { imageFailures++; continue; }
              if (/^file:/i.test(src)) {
                if (await validLocalImage(src)) continue;
                const original = image.getAttribute('data-original-src');
                if (!original || !/^https?:\/\//i.test(original)) {
                  imageFailures++;
                  continue;
                }
                src = original;
              }
              if (/^data:/i.test(src) && !/^data:image\//i.test(src)) {
                imageFailures++;
                continue;
              }
              if (!/^data:/i.test(src)) {
                try {
                  const plugin = await getPlugin();
                  const url = /^https?:\/\//i.test(src)
                    ? new URL(src).href
                    : new URL(
                        src,
                        new URL(chapter.path, plugin?.site || book.path),
                      ).href;
                  const previousImage = downloadedUrls.get(url);
                  if (previousImage) {
                    image.setAttribute('src', `file:///${previousImage}`);
                    image.setAttribute('data-original-src', url);
                    continue;
                  }
                  const response = await fetch(url, {
                    ...plugin?.imageRequestInit,
                    sourceId: book.pluginId,
                  });
                  if (!response.ok) throw new Error(`HTTP ${response.status}`);
                  const type = response.headers?.get('content-type') || '';
                  const bytes = await response.arrayBuffer();
                  // A login/challenge HTML page (or empty body) is not an
                  // image, even when the server returns HTTP 200.
                  if (!bytes.byteLength || /^(?:text\/html|application\/(?:json|problem\+json))(?:\s*;|$)/i.test(type))
                    throw new Error('Invalid image response');
                  const base64 = Buffer.from(bytes).toString('base64');
                  let imagePath = prefix + `${imageIndex}.b64.png`;
                  let sameImage = false;
                  if (await window.desktop.file('exists', imagePath)) {
                    try {
                      sameImage = await window.desktop.file('readBase64', imagePath) === base64;
                    } catch { /* A damaged blob is not reusable. */ }
                    if (!sameImage) {
                      // The previous HTML may still reference that numbered
                      // image. Allocate another compatible numeric filename.
                      do {
                        imagePath = prefix + `${nextImageIndex++}.b64.png`;
                      } while (await window.desktop.file('exists', imagePath));
                    }
                  }
                  if (!sameImage) {
                    if (!stagingToken) stagingToken = await window.desktop.file('beginChapter', chapterKey);
                    await window.desktop.file('stageImage', imagePath, { token: stagingToken, data: base64 });
                  }
                  downloadedUrls.set(url, imagePath);
                  image.setAttribute('src', `file:///${imagePath}`);
                  image.setAttribute('data-original-src', url);
                } catch {
                  imageFailures++;
                }
              }
            } finally {
              setDownloadProgress((progress) =>
                progress?.novelId === book.id &&
                progress.chapterId === chapter.id
                  ? { ...progress, imageIndex: imageIndex + 1 }
                  : progress,
              );
            }
          }
          // An explicit refresh of a previously complete chapter is all-or-
          // nothing: if one image failed, keep the previous offline revision.
          if (options.requireComplete && imageFailures)
            throw new Error(translateMessage('{v0}: {v1} imagem(ns) não baixada(s)', { v0: chapter.name, v1: imageFailures }));
          if (stagingToken) {
            await window.desktop.file('publishChapter', chapterKey, {
              token: stagingToken, html: doc.body.innerHTML, complete: imageFailures === 0,
            });
            stagingToken = undefined;
          } else {
            await window.desktop.file(
              imageFailures === 0 ? 'writeChapter' : 'write',
              chapterKey,
              doc.body.innerHTML,
            );
          }
          changeChapterRows(book.id, [chapter.id], {
            isDownloaded: true,
            desktopAssetsCached: imageFailures === 0,
          });
          if (imageFailures)
            failures.push(
              translateMessage('{v0}: {v1} imagem(ns) não baixada(s)', {
                v0: chapter.name,
                v1: imageFailures,
              }),
            );
        } catch (error) {
          // Unpublished immutable blobs are not part of the logical library.
          void window.desktop.diagnostics.report({
            level: 'error', code: 'RDR-DOWNLOAD-FAILED', operation: 'reader',
            message: errorText(error),
          }).catch(() => {});
          failures.push(`${chapter.name}: ${translateMessage(userMessageForError(error))}`);
        } finally {
          if (stagingToken) {
            try { await window.desktop.file('abortChapter', chapterKey, stagingToken); }
            catch { /* The next transaction or renderer restart clears staging. */ }
          }
          endMutation();
        }
      }
      if (!preserveCancellation && !options.silent) {
        const interrupted = cancelDownload.current;
        const warnings = failures.length
          ? translateMessage(interrupted ? 'Avisos do download: {v0}' : 'Download concluído com avisos: {v0}', {
              v0: failures.join('; '),
            })
          : '';
        setNotice(interrupted
          ? [translateMessage('Downloads interrompidos após o capítulo atual.'), warnings].filter(Boolean).join(' ')
          : warnings || translateMessage('Downloads concluídos.'));
      }
      return { attempted, failures };
    } finally {
      setDownloadProgress(null);
    }
  };
  const startDownloads = async (book, ids) => {
    if (downloading.current) {
      setNotice(
        translateMessage('Já há um download em andamento. Aguarde ou pare a fila atual.'),
      );
      return;
    }
    downloading.current = true;
    if (downloadRevision) downloadRevision.current++;
    try {
      await downloadChapters(book, ids);
    } catch (error) {
      void window.desktop.diagnostics.report({
        level: 'error', code: 'RDR-DOWNLOAD-FAILED', operation: 'reader',
        message: errorText(error),
      }).catch(() => {});
      setNotice(translateMessage(userMessageForError(error)));
    } finally {
      downloading.current = false;
    }
  };
  const refreshOfflineChapter = async (book, chapter, freshHtml) => {
    if (downloading.current) return false;
    downloading.current = true;
    if (downloadRevision) downloadRevision.current++;
    try {
      const result = await downloadChapters(book, [chapter.id], false, {
        freshHtml, requireComplete: true, silent: true,
      });
      return result.attempted === 1 && result.failures.length === 0;
    } finally { downloading.current = false; }
  };
  return { deleteDownloads, downloadChapters, startDownloads, refreshOfflineChapter };
}
