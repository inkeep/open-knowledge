import type { FileTreeSearchSessionHandle } from '@pierre/trees';

export const FILE_TREE_SEARCH_EMPTY_ATTR = 'data-ok-search-empty';

export const FILE_TREE_SEARCH_LOADING_ATTR = 'data-ok-search-loading';

const SEARCH_INPUT_HEIGHT = '2rem';
const SEARCH_INPUT_PADDING_BLOCK_PX = 1;
const SEARCH_INPUT_BORDER_BLOCK_PX = 1;
const SEARCH_INPUT_MARGIN_BLOCK_PX = 1;
const SEARCH_CONTAINER_PADDING_BLOCK_PX = 3;
const SEARCH_CONTAINER_MARGIN_BLOCK_END_PX = 4;

const SEARCH_INPUT_BORDER_BOX_HEIGHT = `calc(${SEARCH_INPUT_HEIGHT} + ${2 * (SEARCH_INPUT_PADDING_BLOCK_PX + SEARCH_INPUT_BORDER_BLOCK_PX)}px)`;

const SEARCH_FIELD_FRAME_PX =
  2 * (SEARCH_INPUT_MARGIN_BLOCK_PX + SEARCH_CONTAINER_PADDING_BLOCK_PX) +
  SEARCH_CONTAINER_MARGIN_BLOCK_END_PX;

export const FILE_TREE_SEARCH_FIELD_BLOCK_SIZE = `calc(${SEARCH_INPUT_BORDER_BOX_HEIGHT} + ${SEARCH_FIELD_FRAME_PX}px)`;

export const FILE_TREE_SEARCH_CSS = `
  :host([${FILE_TREE_SEARCH_EMPTY_ATTR}]) [data-file-tree-virtualized-scroll],
  :host([${FILE_TREE_SEARCH_EMPTY_ATTR}]) [data-type='context-menu-anchor'] {
    display: none;
  }
  :host([${FILE_TREE_SEARCH_EMPTY_ATTR}]) {
    flex: none;
    height: auto;
  }
  [data-file-tree-search-container] {
    position: relative;
  }
  :host([${FILE_TREE_SEARCH_LOADING_ATTR}]) [data-file-tree-search-input] {
    padding-inline-end: 2rem;
  }
  :host([${FILE_TREE_SEARCH_LOADING_ATTR}]) [data-file-tree-search-container][data-open='true']::after {
    content: '';
    position: absolute;
    inset-block-start: calc(50% - 0.4375rem);
    inset-inline-end: 1.25rem;
    width: 0.875rem;
    height: 0.875rem;
    box-sizing: border-box;
    border: 2px solid color-mix(in oklab, var(--muted-foreground) 30%, transparent);
    border-block-start-color: var(--muted-foreground);
    border-radius: 9999px;
    animation: ok-file-tree-search-spin 0.8s linear infinite;
    pointer-events: none;
  }
  @keyframes ok-file-tree-search-spin {
    to {
      transform: rotate(360deg);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    :host([${FILE_TREE_SEARCH_LOADING_ATTR}]) [data-file-tree-search-container][data-open='true']::after {
      animation: none;
    }
  }
  [data-file-tree-search-container][data-open='false'] {
    display: none;
  }
  [data-file-tree-search-container] {
    padding-block: ${SEARCH_CONTAINER_PADDING_BLOCK_PX}px;
    margin-block: 0 ${SEARCH_CONTAINER_MARGIN_BLOCK_END_PX}px;
  }
  [data-file-tree-search-input] {
    box-sizing: border-box;
    min-width: 0;
    height: ${SEARCH_INPUT_BORDER_BOX_HEIGHT};
    padding-block: ${SEARCH_INPUT_PADDING_BLOCK_PX}px;
    border-block-width: ${SEARCH_INPUT_BORDER_BLOCK_PX}px;
    margin-block: ${SEARCH_INPUT_MARGIN_BLOCK_PX}px;
    border-color: var(--input);
    border-radius: var(--radius-lg);
    background-color: transparent;
    color: var(--foreground);
  }
  @media (pointer: coarse) {
    [data-file-tree-search-input] {
      font-size: 1rem;
    }
  }
  [data-file-tree-search-input]::placeholder {
    color: var(--muted-foreground);
  }
  [data-file-tree-search-input]:focus-visible {
    outline: 2px solid transparent;
    border-color: var(--color-primary);
    box-shadow: 0 0 0 3px color-mix(in oklab, var(--color-primary) 25%, transparent);
  }
`;

export function keepFileTreeSearchInputLabeled(shadow: ShadowRoot, label: string): () => void {
  const applyLabel = () => {
    const input = shadow.querySelector('[data-file-tree-search-input]');
    if (input === null || input.getAttribute('aria-label') === label) return;
    input.setAttribute('aria-label', label);
    input.setAttribute('placeholder', label);
  };
  applyLabel();
  const observer = new MutationObserver(applyLabel);
  observer.observe(shadow, { subtree: true, childList: true });
  return () => observer.disconnect();
}

export function refreshFileTreeSearch(model: FileTreeSearchSessionHandle): void {
  if (!model.isSearchOpen()) return;
  const value = model.getSearchValue();
  if (value === '') return;
  model.setSearch('');
  model.setSearch(value);
}
