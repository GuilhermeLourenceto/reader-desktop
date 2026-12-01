import { userMessageForError } from '../../domain/userFacingError.cjs';
// Chapter fetching, offline cache lookup, HTML sanitization and progress transition.
import sanitize from 'sanitize-html';
import { t as translateMessage } from '../../i18n.cjs';
import { fileKey } from '../../state/libraryState';
import { loadPlugin, fetchChapter } from '../../sourceClient';
import { errorText } from '../../sourceRuntime';
import { withSourceDeadline } from '../../sourceGuards.cjs';
import { INSTALLED_PLUGINS_KEY } from '../../../vendor/lnreader/src/plugins/constants';

export function createChapterActions({
  flushProgress, current, chapterLoadId, setReaderError, setChapterLoading,
  restoringScroll, pendingScroll, setHtml, setNovelId, setChapterId, setView,
  setReaderRevision, changeNovel, setNotice, downloading, downloadRevision,
  offlineActivity, refreshOfflineChapter,
}) {
  const loadChapter = async (book, item, force = false) => {
    flushProgress();
    book = current.current.novels.find((value) => value.id === book.id) || book;
    item = book.chapters.find((value) => value.id === item.id) || item;
    const loadId = ++chapterLoadId.current;
    const revision = downloadRevision?.current;
    const wasDownloading = Boolean(downloading?.current);
    const activity = offlineActivity?.current;
    const key = fileKey(book, item);
    const reader = { key, overlapped: !!activity?.active.has(key) };
    if (activity) activity.reader = reader;
    const downloadOverlapped = () => activity
      ? reader.overlapped || activity.active.has(key)
      : wasDownloading || Boolean(downloading?.current) || downloadRevision?.current !== revision;
    setReaderError(null);
    setChapterLoading(true);
    try {
      let content;
      let fetched = false;
      let missingOfflineImage = false;
      let preserveCache = false;
      const parseContent = (html) => {
        if (typeof html !== 'string' || !html.trim() || html.length >= 20 * 1024 * 1024)
          throw new Error('A fonte retornou um capítulo vazio. Atualize a fonte ou tente novamente.');
        const doc = new DOMParser().parseFromString(html, 'text/html');
        doc.querySelectorAll('script, style, noscript').forEach(element => element.remove());
        if (!doc.body.textContent.trim() && !doc.querySelector('img[src]'))
          throw new Error('Este capítulo não contém texto ou imagens. Tente novamente ou atualize a fonte.');
        return doc;
      };
      let document;
      if (!force) {
        try {
          content = await window.desktop.file('tryRead', fileKey(book, item));
          document = parseContent(content);
        } catch { /* Missing, corrupt or unusable cache: ask the source. */ }
      }
      if (!document) {
        const plugin = await loadPlugin(book.pluginId);
        if (!plugin)
          throw new Error('Este capítulo não está disponível offline e a fonte não está instalada.');
        content = await withSourceDeadline(() => fetchChapter(book.pluginId, item.path));
        document = parseContent(content);
        fetched = true;
      }
      // Refreshing text online must not replace a working offline revision
      // with HTML that still depends on remote images. Keep that revision
      // until a complete new offline copy can be downloaded.
      const hasExternalImages = [...document.querySelectorAll('img[src]')].some(image =>
        !/^data:/i.test(image.getAttribute('src') || ''));
      if (force && item.isDownloaded && item.desktopAssetsCached !== false && hasExternalImages) {
        try {
          const old = parseContent(await window.desktop.file('tryRead', fileKey(book, item)));
          preserveCache = true;
          const verified = new Set();
          for (const image of old.querySelectorAll('img[src]')) {
            const src = image.getAttribute('src') || '';
            if (/^data:/i.test(src)) continue;
            const marker = src.indexOf('/Novels/');
            if (!/^file:/i.test(src) || marker < 0) {
              preserveCache = false;
              break;
            }
            const imageKey = src.slice(marker + 1);
            if (verified.has(imageKey)) continue;
            if (!(await window.desktop.file('verify', imageKey))) {
              preserveCache = false;
              break;
            }
            verified.add(imageKey);
          }
        } catch { preserveCache = false; }
      }
      for (const image of document.querySelectorAll('img')) {
        const src = image.getAttribute('src') || '';
        const marker = src.indexOf('/Novels/');
        const key =
          marker >= 0
            ? src.slice(marker + 1)
            : `${fileKey(book, item).replace(/index\.html$/, '')}${src}`;
        let stored = current.current.files?.[key];
        if (!stored && /^file:/i.test(src)) {
          try {
            stored = await window.desktop.file('readBase64', key);
          } catch {}
        }
        if (stored)
          image.setAttribute('src', `data:image/png;base64,${stored}`);
        else if (/^file:/i.test(src)) {
          missingOfflineImage = true;
          const original = image.getAttribute('data-original-src');
          if (original && /^https?:\/\//i.test(original))
            image.setAttribute('src', original);
          else image.removeAttribute('src');
        } else if (src && !/^data:/i.test(src)) {
          try {
            if (/^https?:\/\//i.test(src)) image.setAttribute('src', src);
            else {
              const metadata = JSON.parse(
                localStorage.getItem(INSTALLED_PLUGINS_KEY) || '[]',
              ).find((value) => value.id === book.pluginId);
              const site =
                metadata?.site ||
                (await loadPlugin(book.pluginId))?.site ||
                book.path;
              image.setAttribute(
                'src',
                new URL(src, new URL(item.path, site)).href,
              );
            }
          } catch {
            image.removeAttribute('src');
          }
        }
      }
      const rendered = sanitize(document.body.innerHTML, {
        allowedTags: sanitize.defaults.allowedTags.concat([
          'img',
          'h1',
          'h2',
          'del',
          'ins',
          'details',
          'summary',
        ]),
        allowedAttributes: {
          ...sanitize.defaults.allowedAttributes,
          '*': ['lang', 'dir', 'title'],
          img: ['src', 'alt', 'width', 'height'],
        },
        allowedSchemes: ['http', 'https', 'data'],
      });
      if (loadId !== chapterLoadId.current) return;
      let cached = !fetched;
      // Downloads and the reader can run concurrently. Do not replace a
      // download's HTML or its flags with the reader's raw source response.
      const needsOfflineRefresh = fetched && preserveCache && force && item.isDownloaded;
      let refreshedOffline = false;
      if (needsOfflineRefresh && !downloadOverlapped() && refreshOfflineChapter) {
        try {
          refreshedOffline = await refreshOfflineChapter(book, item, content);
        } catch (error) {
          void window.desktop.diagnostics.report({
            level: 'warning', code: 'RDR-CACHE-READ-FAILED', operation: 'reader',
            message: errorText(error),
          }).catch(() => {});
        }
      }
      if (loadId !== chapterLoadId.current) return;
      preserveCache ||= fetched && downloadOverlapped();
      if (fetched && preserveCache && force && item.isDownloaded && !refreshedOffline)
        setNotice(translateMessage('Capítulo atualizado na tela; a cópia offline anterior foi mantida.'));
      if (fetched && !preserveCache) {
        try {
          await window.desktop.file('write', fileKey(book, item), content);
          cached = true;
        } catch (error) {
          // A failed forced refresh did not replace the previous cache.
          if (force) preserveCache = true;
          setNotice(
            translateMessage(
              'Capítulo aberto, mas não foi possível salvá-lo offline: {v0}',
              { v0: translateMessage(userMessageForError(error)) },
            ),
          );
        }
      }
      if (loadId !== chapterLoadId.current) return;
      restoringScroll.current = true;
      pendingScroll.current = { loadId, bookId: book.id, item };
      setHtml(rendered);
      setNovelId(book.id);
      setChapterId(item.id);
      setView('reader');
      setReaderRevision((value) => value + 1);
      const latest = current.current.novels.find((n) => n.id === book.id);
      if (!latest) return;
      changeNovel({
        ...latest,
        chapters: latest.chapters.map((c) =>
          c.id === item.id
            ? {
                ...c,
                ...(!current.current.settings.desktopIncognito
                  ? { readTime: new Date().toISOString() }
                  : {}),
                ...(!preserveCache && !downloadOverlapped() ? {
                  isDownloaded: cached,
                  ...(fetched && cached
                    ? { desktopAssetsCached: !hasExternalImages && !missingOfflineImage }
                    : missingOfflineImage ? { desktopAssetsCached: false } : {}),
                } : {}),
              }
            : c,
        ),
      });
    } catch (error) {
      if (loadId === chapterLoadId.current) {
        void window.desktop.diagnostics.report({
          level: 'error', code: 'RDR-CHAPTER-FAILED', operation: 'reader',
          message: errorText(error),
        }).catch(() => {});
        setReaderError({
          bookId: book.id,
          chapterId: item.id,
          force,
          message: translateMessage(userMessageForError(error)),
        });
      }
    } finally {
      if (activity?.reader === reader) activity.reader = null;
      if (loadId === chapterLoadId.current) setChapterLoading(false);
    }
  };
  return { loadChapter };
}
