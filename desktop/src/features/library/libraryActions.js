import { userMessageForError } from '../../domain/userFacingError.cjs';
// Multi-book actions and batch downloads without UI rendering code.
import { t as translateMessage } from '../../i18n.cjs';
import { errorText } from '../../sourceRuntime';

export function createLibraryActions({
  current, update, downloading, cancelDownload, setNotice, downloadChapters, downloadRevision,
}) {
  const libraryAction = async (action, ids) => {
    const chosen = new Set(ids);
    const books = current.current.novels.filter(
      (book) => chosen.has(book.id) && (book.inLibrary ||
        (action !== 'remove' && book.chapters.some(chapter => chapter.isDownloaded))),
    );
    const eligible = new Set(books.map(book => book.id));
    if (!books.length) return;
    if (action === 'pin' || action === 'unpin') {
      const pinned = action === 'pin';
      update({
        ...current.current,
        novels: current.current.novels.map(book =>
          eligible.has(book.id) ? { ...book, desktopPinned: pinned } : book),
      });
    } else if (action === 'remove') {
      if (
        !window.confirm(
          translateMessage(
            'Remover {v0} obra(s) da biblioteca? Histórico e downloads serão mantidos.',
            { v0: books.length },
          ),
        )
      )
        return;
      update({
        ...current.current,
        novels: current.current.novels.map((book) =>
          eligible.has(book.id) ? { ...book, inLibrary: false } : book,
        ),
      });
    } else if (action === 'reset') {
      if (
        !window.confirm(
          translateMessage(
            'Resetar a leitura de {v0} obra(s)? O progresso e o histórico serão zerados e os capítulos ficarão não lidos. Downloads e marcadores serão mantidos.',
            { v0: books.length },
          ),
        )
      )
        return;
      update({
        ...current.current,
        novels: current.current.novels.map((book) =>
          eligible.has(book.id)
            ? {
                ...book,
                chapters: book.chapters.map((chapter) => ({
                  ...chapter,
                  unread: true,
                  progress: 0,
                  desktopProgressUnit: 'percent',
                  readTime: null,
                })),
              }
            : book,
        ),
      });
    } else if (action === 'download') {
      if (downloading.current) {
        setNotice(
          translateMessage('Já há um download em andamento. Aguarde ou pare a fila atual.'),
        );
        return;
      }
      downloading.current = true;
      if (downloadRevision) downloadRevision.current++;
      cancelDownload.current = false;
      const failures = [];
      let attempted = 0;
      try {
        for (const book of books) {
          if (cancelDownload.current) break;
          const result = await downloadChapters(
            book,
            book.chapters
              .filter(
                (chapter) =>
                  !chapter.isDownloaded ||
                  chapter.desktopAssetsCached === false,
              )
              .map((chapter) => chapter.id),
            true,
          );
          attempted += result.attempted;
          for (const failure of result.failures)
            failures.push(`${book.name}: ${failure}`);
        }
        const interrupted = cancelDownload.current;
        const warnings = failures.length
          ? translateMessage(interrupted ? 'Avisos do download: {v0}' : 'Download concluído com avisos: {v0}', { v0: failures.join('; ') })
          : '';
        setNotice(interrupted
          ? [translateMessage('Downloads interrompidos após o capítulo atual.'), warnings].filter(Boolean).join(' ')
          : warnings || translateMessage(attempted
            ? 'Downloads concluídos.'
            : 'Nenhum capítulo pendente de download nesta seleção.'));
      } catch (error) {
        void window.desktop.diagnostics.report({
          level: 'error', code: 'RDR-DOWNLOAD-FAILED', operation: 'reader',
          message: errorText(error),
        }).catch(() => {});
        const message = translateMessage(userMessageForError(error));
        setNotice(failures.length
          ? message + ' ' + translateMessage('Avisos do download: {v0}', { v0: failures.join('; ') })
          : message);
      } finally {
        downloading.current = false;
      }
    }
  };
  return { libraryAction };
}
