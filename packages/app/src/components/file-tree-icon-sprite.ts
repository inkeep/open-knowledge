import { __iconNode as botIcon } from 'lucide-react/dist/esm/icons/bot';
import { __iconNode as cloudOffIcon } from 'lucide-react/dist/esm/icons/cloud-off';
import { __iconNode as link2Icon } from 'lucide-react/dist/esm/icons/link-2';
import { __iconNode as link2OffIcon } from 'lucide-react/dist/esm/icons/link-2-off';
import { __iconNode as usersIcon } from 'lucide-react/dist/esm/icons/users';
import {
  EXCALIDRAW_FILE_ICON_BODY,
  EXCALIDRAW_FILE_ICON_VIEWBOX,
  MARKDOWN_FILE_ICON_BODY,
  MARKDOWN_FILE_ICON_VIEWBOX,
} from '@/components/file-entry-icon';

export const LINK_DECORATION_ICON_ID = 'ok-file-tree-link-decoration';
export const BROKEN_LINK_DECORATION_ICON_ID = 'ok-file-tree-broken-link-decoration';
export const AGENT_DECORATION_ICON_ID = 'ok-file-tree-agent-decoration';
export const OFFLINE_UNAVAILABLE_DECORATION_ICON_ID = 'ok-file-tree-offline-unavailable-decoration';
export const BRAIN_SHARED_DECORATION_ICON_ID = 'ok-project-tree-shared-decoration';
export const MARKDOWN_FILE_ICON_ID = 'ok-file-tree-markdown';
export const EXCALIDRAW_FILE_ICON_ID = 'ok-file-tree-excalidraw';
const MARKDOWN_FILE_ICON_SYMBOL = `<symbol id="${MARKDOWN_FILE_ICON_ID}" viewBox="${MARKDOWN_FILE_ICON_VIEWBOX}" fill="currentColor">${MARKDOWN_FILE_ICON_BODY}</symbol>`;
const EXCALIDRAW_FILE_ICON_SYMBOL = `<symbol id="${EXCALIDRAW_FILE_ICON_ID}" viewBox="${EXCALIDRAW_FILE_ICON_VIEWBOX}" fill="currentColor">${EXCALIDRAW_FILE_ICON_BODY}</symbol>`;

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

function createLucideSpriteSymbol(id: string, iconNode: IconNode): string {
  const symbolContent = iconNodeToSvg(iconNode);
  return `<symbol id="${id}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${symbolContent}</symbol>`;
}

export const FILE_TREE_DECORATION_SPRITE_SHEET = `<svg data-icon-sprite aria-hidden="true" width="0" height="0">
  ${createLucideSpriteSymbol(LINK_DECORATION_ICON_ID, link2Icon)}
  ${createLucideSpriteSymbol(BROKEN_LINK_DECORATION_ICON_ID, link2OffIcon)}
  ${createLucideSpriteSymbol(AGENT_DECORATION_ICON_ID, botIcon)}
  ${createLucideSpriteSymbol(OFFLINE_UNAVAILABLE_DECORATION_ICON_ID, cloudOffIcon)}
  ${MARKDOWN_FILE_ICON_SYMBOL}
  ${EXCALIDRAW_FILE_ICON_SYMBOL}
</svg>`;

export const BRAIN_TREE_SPRITE_SHEET = `<svg data-icon-sprite aria-hidden="true" width="0" height="0">
  ${createLucideSpriteSymbol(BRAIN_SHARED_DECORATION_ICON_ID, usersIcon)}
</svg>`;
