import {
  sharedExtensions as coreExtensions,
  type ListItemOptions,
} from '@inkeep/openknowledge-core/extensions/shared';
import { type AnyExtension, Extension, type Node as TiptapNode } from '@tiptap/core';
import FileHandler from '@tiptap/extension-file-handler';
import { KeyboardNav } from '../block-ux/keyboard-nav';
import { TiptapFindReplace } from '../find-replace/tiptap-find-replace-extension';
import { GfmAutolink } from '../gfm-autolink-plugin';
import { admitAssetUpload, uploadAndInsert } from '../image-upload/index.ts';
import { uploadTransferBreadcrumbs } from '../image-upload/upload-breadcrumbs.ts';
import { InlineLinkInputRule } from '../inline-link-input-rule';
import { MathInputRule } from '../math-input-rule';
import { LandingFlash } from '../plugins/landing-flash-wysiwyg';
import { getComponentItems, getInlineComponentItems } from '../slash-command/component-items';
import { getEmbedStarterItems } from '../slash-command/embed-starter-items';
import { getSlashCommandItems } from '../slash-command/items';
import { getSkillReferenceItems } from '../slash-command/skill-reference-items';
import { dispatchAsOwnUndoStep } from '../undo-isolation';

import { ArrivingAssetLinks } from './arriving-asset-links';
import { BlockMover } from './block-mover';
import { BridgeIdPlugin } from './bridge-id-plugin';
import { CellInsertionGate } from './cell-insertion-gate';
import { chunkWrapperDecorationPlugin } from './chunk-wrapper-decoration';
import { DocumentCodeBlockFidelity } from './code-block';
import { CodeExitCaret } from './code-exit-caret';
import { BlockDragHandle } from './drag-handle';
import { FootnoteAnchorScroll } from './footnote-anchor-scroll';
import { FormattingShortcuts } from './formatting-shortcuts';
import { HardBreakArrowDown } from './hard-break-arrow-down';
import { HeadingAnchors } from './heading-anchors';
import { HeadingCopyLink } from './heading-copy-link';
import { ImageInlineZoom } from './image-inline-zoom';
import { ImageReference } from './image-reference';
import { InternalLink } from './internal-link';
import { JsxComponent } from './jsx-component';
import { JsxInline } from './jsx-inline';
import { LocalRenderDrag } from './local-render-drag';
import { MarkdownCheckboxes } from './markdown-checkboxes';
import { MathInline } from './math-inline';
import { MentionSuggestionExtension } from './mention-suggestion';
import { PastedFileUpload } from './pasted-file-upload';
import { RawMdxFallback } from './raw-mdx-fallback';
import { ReadOnlyPointerSelection } from './read-only-pointer-selection';
import { RetargetedPressCaret } from './retargeted-press-caret';
import { SelectionStatePlugin } from './selection-state-plugin';
import { positionOutsideSelfClosingComponent } from './self-closing-component-selection';
import { SlashCommand } from './slash-command';
import { SourceDirtyObserver } from './source-dirty-observer';
import { SuggestionCompositionEnd } from './suggestion-ime';
import { TabFocusTrap } from './tab-focus-trap';
import { TableInsertControls } from './table-insert-controls';
import { TableLayout } from './table-layout';
import { TableRowEdges } from './table-row-edges';
import { TableRowEnter } from './table-row-enter';
import { keepingSyncedTableShape } from './table-synced-shape';
import { TagClickPlugin } from './tag-click-plugin';
import { Tag } from './tag-view';
import { TrailingAffordance } from './trailing-affordance';
import { UserMention } from './user-mention';
import { WikiLink } from './wiki-link';
import { WikiLinkEmbed } from './wiki-link-embed';

export const SLASH_ITEM_SOURCES = [
  getSlashCommandItems,
  getComponentItems,
  getEmbedStarterItems,
  getInlineComponentItems,
] as const;

export const sharedExtensions = [
  ...coreExtensions.map((ext) => {
    if (ext.name === 'jsxComponent') return JsxComponent;
    if (ext.name === 'jsxInline') return JsxInline;
    if (ext.name === 'image') {
      const coreOptions = (ext as unknown as { options?: Record<string, unknown> }).options ?? {};
      return ImageInlineZoom.configure({ ...coreOptions, inline: true });
    }
    if (ext.name === 'imageReference') return ImageReference;
    if (ext.name === 'rawMdxFallback') return RawMdxFallback;
    if (ext.name === 'userMention') return UserMention;
    if (ext.name === 'wikiLink') return WikiLink;
    if (ext.name === 'wikiLinkEmbed') return WikiLinkEmbed;
    if (ext.name === 'link') return InternalLink;
    if (ext.name === 'mathInline') return MathInline;
    if (ext.name === 'tag') return Tag;
    if (ext.name === 'codeBlock') return DocumentCodeBlockFidelity;
    if (ext.name === 'table') return keepingSyncedTableShape(ext as TiptapNode);
    if (ext.name === 'listItem') {
      return (ext as TiptapNode<ListItemOptions>).configure({
        dispatchToggle: dispatchAsOwnUndoStep,
      });
    }
    return ext;
  }),
  MentionSuggestionExtension,
  CellInsertionGate,
  SlashCommand.configure({
    itemsSources: [...SLASH_ITEM_SOURCES, getSkillReferenceItems],
    categoryLabels: {
      skills: 'Skills',
      content: 'Components',
      layout: 'Layout',
      media: 'Media',
      data: 'Data',
      embed: 'Embeds',
    },
  }),
  SuggestionCompositionEnd,
  FormattingShortcuts,
  TabFocusTrap,
  Extension.create({
    name: 'uploadTransferBreadcrumbs',
    addProseMirrorPlugins() {
      return [uploadTransferBreadcrumbs()];
    },
  }),
  FileHandler.configure({
    onDrop(editor, files, pos) {
      if (!admitAssetUpload(editor, files)) return;
      const insertPos = positionOutsideSelfClosingComponent(editor.state.doc, pos);
      for (const file of files) {
        uploadAndInsert(file, editor, insertPos, { entry: 'drop' });
      }
    },
  }),
  PastedFileUpload,
  HeadingAnchors,
  HeadingCopyLink,
  TiptapFindReplace,
  TagClickPlugin,
  FootnoteAnchorScroll,
  BlockDragHandle,
  LocalRenderDrag,
  RetargetedPressCaret,
  ReadOnlyPointerSelection,
  CodeExitCaret,
  BlockMover,
  TrailingAffordance,
  MarkdownCheckboxes,
  TableInsertControls,
  TableLayout,
  TableRowEdges,
  TableRowEnter,
  HardBreakArrowDown,
  SourceDirtyObserver,
  GfmAutolink,
  InlineLinkInputRule,
  MathInputRule,
  KeyboardNav,
  BridgeIdPlugin,
  SelectionStatePlugin,
  LandingFlash,
  ArrivingAssetLinks,
  Extension.create({
    name: 'chunkWrapperDecoration',
    addProseMirrorPlugins() {
      return [chunkWrapperDecorationPlugin()];
    },
  }),
];

const DOCUMENT_SCOPED_EXTENSION_NAMES: ReadonlySet<string> = new Set([
  'link',
  'wikiLink',
  'wikiLinkEmbed',
  'jsxComponent',
  'jsxInline',
  'imageReference',
  'headingCopyLink',
]);

export function scopeExtensionsToDocument(
  extensions: readonly AnyExtension[],
  documentPath: string,
): AnyExtension[] {
  return extensions.map((ext) =>
    DOCUMENT_SCOPED_EXTENSION_NAMES.has(ext.name) ? ext.configure({ documentPath }) : ext,
  );
}
