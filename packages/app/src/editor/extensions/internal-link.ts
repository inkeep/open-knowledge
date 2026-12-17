/** Schema unchanged (precedent #schema-is-add-only add-only). */

import { LinkFidelity } from '@inkeep/openknowledge-core/extensions/link-fidelity';
import type { LoneFileLinkRequest } from '@inkeep/openknowledge-core/shell-bridge';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { classifyMarkdownHref } from '@inkeep/openknowledge-core/utils/link-targets';
import { type Editor, getMarkRange, mergeAttributes } from '@tiptap/core';
import { createElement } from 'react';
import { claimFileUrlLinkClick, isFileUrlHref } from '../file-url-link-click';
import { openMarkdownLink, resolveMarkdownLink } from '../markdown-link-destination';
import { getPageListCache } from '../page-list-cache';
import { createAssetContextMenuPlugin } from '../plugins/asset-context-menu';
import { claimSingleFileLinkClick } from '../single-file-link-click';
import { resolveUnresolvedWikiEmbedHref } from '../wiki-embed-target';
import { InternalLinkPropPanel } from './InternalLinkPropPanel';
import { makeLinkResolutionAttrsComputer } from './link-resolution';
import { linkResolutionDecorationPlugin } from './link-resolution-decoration';
import { createMarkInteractionBridgePlugin, getCurrentMarkInfo } from './mark-interaction-bridge';

export interface InternalLinkOptions {
  documentPath: string;
  opensFileUrlLinks: boolean;
}

function linkAsWritten(attrs: Record<string, unknown>, href: string): LoneFileLinkRequest {
  const wikiTarget = attrs.sourceForm === 'wikiembed' ? attrs.target : undefined;
  return typeof wikiTarget === 'string' && wikiTarget !== ''
    ? { text: wikiTarget, kind: 'wiki' }
    : { text: href, kind: 'markdown' };
}

export const InternalLink = LinkFidelity.extend<InternalLinkOptions>({
  addOptions() {
    return {
      ...this.parent?.(),
      documentPath: '',
      opensFileUrlLinks: true,
    };
  },

  renderHTML({ HTMLAttributes }) {
    const href = typeof HTMLAttributes.href === 'string' ? HTMLAttributes.href : '';
    const ariaLabel = href ? `Link: ${escapeNameForDisplay(href)}` : 'Link';
    return [
      'span',
      mergeAttributes(HTMLAttributes, {
        'data-link': '',
        role: 'link',
        tabindex: '0',
        'aria-label': ariaLabel,
        style: 'touch-action: manipulation;',
      }),
      0,
    ];
  },

  addKeyboardShortcuts() {
    const deleteAdjacentInternalLink = (direction: 'backward' | 'forward'): boolean => {
      const { state, view } = this.editor;
      const { selection } = state;
      if (!selection.empty) return false;

      const adjacentNode =
        direction === 'backward' ? selection.$from.nodeBefore : selection.$from.nodeAfter;
      const link = adjacentNode?.marks.find((mark) => mark.type.name === 'link');
      const href = link?.attrs.href;
      if (
        !link ||
        typeof href !== 'string' ||
        classifyMarkdownHref(href, this.options.documentPath)?.kind !== 'doc'
      ) {
        return false;
      }

      const range = getMarkRange(selection.$from, link.type, link.attrs);
      if (!range) return false;
      const touchesExpectedEdge =
        direction === 'backward' ? range.to === selection.from : range.from === selection.from;
      if (!touchesExpectedEdge) return false;

      view.dispatch(state.tr.delete(range.from, range.to));
      return true;
    };

    return {
      ...this.parent?.(),
      Backspace: () => deleteAdjacentInternalLink('backward'),
      Delete: () => deleteAdjacentInternalLink('forward'),
    };
  },

  addProseMirrorPlugins() {
    const documentPath = this.options.documentPath ?? '';
    const opensFileUrlLinks = this.options.opensFileUrlLinks;
    const handlePrimary = ({
      editor,
      nodeId,
      newTab,
      newWindow = newTab,
      repeat,
    }: {
      editor: Editor;
      nodeId: string;
      newTab: boolean;
      newWindow?: boolean;
      repeat: boolean;
    }): boolean => {
      const info = getCurrentMarkInfo(editor.state, nodeId);
      const storedHref = info?.attrs?.href;
      if (typeof storedHref !== 'string' || !storedHref) return false;
      if (!opensFileUrlLinks && isFileUrlHref(storedHref)) return false;
      const fileUrlClick = claimFileUrlLinkClick(storedHref, { repeat });
      if (fileUrlClick !== null) return fileUrlClick;
      const singleFileClick = claimSingleFileLinkClick(
        linkAsWritten(info?.attrs ?? {}, storedHref),
        documentPath,
        { repeat },
      );
      if (singleFileClick !== null) return singleFileClick;
      const href =
        resolveUnresolvedWikiEmbedHref(info?.attrs, documentPath, getPageListCache()) ?? storedHref;

      const destination = resolveMarkdownLink({
        href,
        sourceForm: info?.attrs?.sourceForm,
        documentPath,
        cache: getPageListCache(),
      });
      return (
        destination !== null && openMarkdownLink(destination, { documentPath, newTab, newWindow })
      );
    };
    return [
      createMarkInteractionBridgePlugin({
        editor: this.editor,
        markTypes: ['link'],
        renderPropPanel: ({ editor, nodeId, deactivate }) =>
          createElement(InternalLinkPropPanel, {
            editor,
            nodeId,
            sourceDocumentPath: documentPath,
            onClose: deactivate,
            onNavigate: (newTab: boolean, repeat: boolean, newWindow?: boolean) =>
              handlePrimary({ editor, nodeId, newTab, newWindow, repeat }),
          }),
        handlePrimary,
      }),
      linkResolutionDecorationPlugin({
        markTypes: ['link'],
        computeAttrs: makeLinkResolutionAttrsComputer(documentPath),
      }),
      createAssetContextMenuPlugin({ editor: this.editor, sourceDocumentPath: documentPath }),
    ];
  },
});
