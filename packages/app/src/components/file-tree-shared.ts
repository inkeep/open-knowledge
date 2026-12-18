import type {
  FileTreeInitialExpansion,
  FileTreeOptions,
  FileTreeRowDecorationRenderer,
} from '@pierre/trees';
import { MARKDOWN_FILE_ICON_BODY, MARKDOWN_FILE_ICON_VIEWBOX } from '@/components/file-entry-icon';
import {
  FILE_TREE_DENSITY_OPTIONS,
  FILE_TREE_INDENT_GUIDE_CSS,
  FILE_TREE_STICKY_HEADER_CSS,
} from '@/components/file-tree-density';
import { FILE_TREE_EXT_BADGE_CSS } from '@/components/file-tree-extension-badge';
import { FILE_TREE_TOUCH_CSS, fileTreeRowMenuComposition } from '@/components/file-tree-touch';

export const MARKDOWN_FILE_ICON_ID = 'ok-file-tree-markdown';

export const MARKDOWN_FILE_ICON_SYMBOL = `<symbol id="${MARKDOWN_FILE_ICON_ID}" viewBox="${MARKDOWN_FILE_ICON_VIEWBOX}" fill="currentColor">${MARKDOWN_FILE_ICON_BODY}</symbol>`;

type IconNode = [string, Record<string, string>][];

function iconNodeToSvg(iconNode: IconNode): string {
  return iconNode
    .map(([tag, { key: _, ...attrs }]) => {
      const attrString = Object.entries(attrs)
        .map(([k, v]) => `${k}="${v}"`)
        .join(' ');
      return `<${tag} ${attrString} />`;
    })
    .join('');
}

export function lucideMaskDataUri(iconNode: IconNode): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${iconNodeToSvg(iconNode)}</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

export function createLucideSpriteSymbol(id: string, iconNode: IconNode): string {
  const symbolContent = iconNodeToSvg(iconNode);
  return `<symbol id="${id}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${symbolContent}</symbol>`;
}

export const FILE_TREE_USER_NAME_DIRECTION_CSS = `
  [data-item-section='content'],
  [data-item-section='content'] [data-truncate-content],
  [data-item-section='content'] [data-truncate-content] > span {
    unicode-bidi: plaintext;
  }
`;

export const FILE_TREE_FRACTIONAL_ZOOM_TRUNCATION_GUARD_CSS = `
  @container measure (height <= 1.5lh) {
    [data-truncate-marker] {
      opacity: 0;
    }
  }
`;

export const FILE_TREE_DECORATION_LANE_CSS = `
  [data-item-section='decoration'] {
    flex: 1 0 auto;
  }
`;

export const FILE_TREE_FOCUS_RING_CSS = `
  [role='tree']:not(:has([data-file-tree-search-input]:focus:not(:placeholder-shown)))
    [data-type='item'][data-item-focused='true']:not(:focus-within)::before {
    outline-color: transparent;
  }
`;

export function fileTreeCaretHitAreaCss(selector: string): string {
  return `
  ${selector} {
    align-self: stretch;
    box-sizing: content-box;
    padding-inline-start: 8px;
    margin-inline-start: -8px;
    padding-inline-end: 2px;
    margin-inline-end: -2px;
  }
  @media (hover: hover) {
    ${selector}:hover {
      color: var(--sidebar-foreground);
    }
  }
`;
}

export function stampRowTitles(
  shadow: ShadowRoot,
  toTitle: (treePath: string) => string,
  toMenuButtonTitle: (treePath: string) => string = toTitle,
): void {
  const editing = shadow.querySelector('[data-item-rename-input]')?.closest('[data-item-path]');
  for (const row of shadow.querySelectorAll<HTMLElement>('[data-item-path]')) {
    const treePath = row.dataset.itemPath;
    if (!treePath) continue;
    if (row === editing) {
      row.removeAttribute('title');
      continue;
    }
    const title = toTitle(treePath);
    if (row.title !== title) row.title = title;
  }
  const anchor = shadow.querySelector<HTMLElement>('[data-type="context-menu-anchor"]');
  if (!anchor) return;
  const hoveredPath = shadow.querySelector<HTMLElement>(
    '[data-item-context-hover="true"][data-item-path]',
  )?.dataset.itemPath;
  const title = hoveredPath ? toMenuButtonTitle(hoveredPath) : '';
  if (anchor.title !== title) anchor.title = title;
}

export const OK_FILE_TREE_READONLY_UNSAFE_CSS = [
  FILE_TREE_EXT_BADGE_CSS,
  FILE_TREE_INDENT_GUIDE_CSS,
  FILE_TREE_STICKY_HEADER_CSS,
  FILE_TREE_USER_NAME_DIRECTION_CSS,
  FILE_TREE_FRACTIONAL_ZOOM_TRUNCATION_GUARD_CSS,
  FILE_TREE_DECORATION_LANE_CSS,
  FILE_TREE_FOCUS_RING_CSS,
  FILE_TREE_TOUCH_CSS,
].join('\n');

export interface OkFileTreeOptionsInput {
  readonly paths: readonly string[];
  readonly initialExpansion?: FileTreeInitialExpansion;
  readonly initialVisibleRowCount?: number;
  readonly stickyFolders?: boolean;
  readonly initialExpandedPaths?: readonly string[];
  readonly initialSelectedPaths?: readonly string[];
  readonly onSelectionChange?: (paths: readonly string[]) => void;
  readonly renderRowDecoration?: FileTreeRowDecorationRenderer;
  readonly extraSpriteSymbols?: string;
  readonly enableContextMenu?: boolean;
  readonly unsafeCSS?: string;
}

export function buildOkFileTreeOptions(input: OkFileTreeOptionsInput): FileTreeOptions {
  const spriteSheet = `<svg data-icon-sprite aria-hidden="true" width="0" height="0">${input.extraSpriteSymbols ?? ''}${MARKDOWN_FILE_ICON_SYMBOL}</svg>`;
  const markdownIcon = { name: MARKDOWN_FILE_ICON_ID, viewBox: MARKDOWN_FILE_ICON_VIEWBOX };
  return {
    paths: input.paths,
    initialExpansion: input.initialExpansion ?? 'closed',
    fileTreeSearchMode: 'hide-non-matches',
    initialVisibleRowCount: input.initialVisibleRowCount,
    stickyFolders: input.stickyFolders ?? false,
    ...FILE_TREE_DENSITY_OPTIONS,
    icons: {
      set: 'complete',
      spriteSheet,
      byFileExtension: { md: markdownIcon, mdx: markdownIcon },
    },
    unsafeCSS: input.unsafeCSS ?? OK_FILE_TREE_READONLY_UNSAFE_CSS,
    composition: input.enableContextMenu ? fileTreeRowMenuComposition() : undefined,
    onSelectionChange: input.onSelectionChange,
    initialSelectedPaths: input.initialSelectedPaths,
    initialExpandedPaths: input.initialExpandedPaths,
    renderRowDecoration: input.renderRowDecoration,
  };
}
