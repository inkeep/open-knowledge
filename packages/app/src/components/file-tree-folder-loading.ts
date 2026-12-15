import { HOVER_INTENT_MS } from './sidebar-hover-prewarm';

const FOLDER_ROW_SELECTOR = '[data-type="item"][data-item-type="folder"][data-item-path]';

export function watchFolderPrefetchIntent(
  root: ShadowRoot,
  prefetch: (folderTreePath: string) => void,
): () => void {
  let pending: string | undefined;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const cancel = () => {
    pending = undefined;
    if (timer === null) return;
    clearTimeout(timer);
    timer = null;
  };
  const onPointerOver = (event: Event) => {
    const row =
      event.target instanceof Element
        ? event.target.closest<HTMLElement>(FOLDER_ROW_SELECTOR)
        : null;
    const treePath =
      row === null || row.getAttribute('aria-expanded') === 'true'
        ? undefined
        : row.dataset.itemPath;
    if (treePath === pending) return;
    cancel();
    if (treePath === undefined) return;
    pending = treePath;
    timer = setTimeout(() => {
      timer = null;
      pending = undefined;
      prefetch(treePath);
    }, HOVER_INTENT_MS);
  };
  root.addEventListener('pointerover', onPointerOver);
  root.host.addEventListener('pointerleave', cancel);
  return () => {
    cancel();
    root.removeEventListener('pointerover', onPointerOver);
    root.host.removeEventListener('pointerleave', cancel);
  };
}
