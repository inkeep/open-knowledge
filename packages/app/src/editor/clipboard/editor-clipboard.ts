import { sharedExtensions as coreExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import type { Slice } from '@tiptap/pm/model';
import type { EditorProps, EditorView } from '@tiptap/pm/view';
import { createCopyCutHandler } from './handle-copy.ts';
import { createHandleDrop, createHandlePaste } from './handle-paste.ts';
import { detectLoneTrustedUrl } from './lone-url.ts';
import {
  createClipboardHtmlSerializer,
  createClipboardTextSerializer,
  projectComponentCopySlice,
} from './serialize.ts';
import type { UserMentionNameResolver } from './user-mention-clipboard.ts';

type EditorClipboardProps = Pick<
  EditorProps,
  | 'clipboardTextParser'
  | 'clipboardTextSerializer'
  | 'clipboardSerializer'
  | 'handlePaste'
  | 'handleDrop'
  | 'handleDOMEvents'
>;

export interface EditorClipboard {
  readonly attach: (view: EditorView) => void;
  readonly editorProps: EditorClipboardProps;
}

function hasDifferentLinkTarget(slice: Slice, pasteHref: string): boolean {
  let differs = false;
  slice.content.descendants((node) => {
    if (differs) return false;
    differs = node.marks.some(({ type, attrs }) => {
      const href: unknown = attrs.href;
      return type.name === 'link' && typeof href === 'string' && href !== '' && href !== pasteHref;
    });
    return !differs;
  });
  return differs;
}

export function createEditorClipboard(deps: {
  readonly resolveUserMentionName?: UserMentionNameResolver;
  readonly takePastedImageFiles?: (view: EditorView, files: readonly File[]) => boolean;
}): EditorClipboard {
  const mdManager = new MarkdownManager({
    extensions: coreExtensions,
    unknownComponents: 'source',
  });
  let activeCopy: { view: EditorView; slice: Slice } | undefined;
  const text = createClipboardTextSerializer({ mdManager });
  const html = createClipboardHtmlSerializer({
    mdManager,
    resolveUserMentionName: deps.resolveUserMentionName,
    getProjectedCopySlice: (view) => (activeCopy?.view === view ? activeCopy.slice : undefined),
  });
  const paste = createHandlePaste({ mdManager, takePastedImageFiles: deps.takePastedImageFiles });
  const copy = createCopyCutHandler({
    mdManager,
    resolveUserMentionName: deps.resolveUserMentionName,
    serializeComponentSelection: (view) => {
      const slice = projectComponentCopySlice(view.state.selection);
      if (!slice) return undefined;
      const previousCopy = activeCopy;
      activeCopy = { view, slice };
      try {
        const payload = view.serializeForClipboard(slice);
        const pasteHref = detectLoneTrustedUrl(payload.text);
        if (pasteHref && hasDifferentLinkTarget(payload.slice, pasteHref)) return undefined;
        return payload;
      } finally {
        activeCopy = previousCopy;
      }
    },
  });
  return {
    attach: (view) => html.setView(view),
    editorProps: {
      clipboardTextParser: (pasted, _context, _plain, view) => {
        const json = mdManager.parse(pasted);
        const node = view.state.schema.nodeFromJSON(json);
        // biome-ignore lint/suspicious/noExplicitAny: TipTap's clipboardTextParser expects a Slice-like return but ProseMirror Fragment works at runtime; no public type expresses the union
        return node.content as any;
      },
      clipboardTextSerializer: (slice, view) => text(slice, view),
      clipboardSerializer: html.serializer,
      handlePaste: (view, event) => paste(view, event),
      handleDrop: createHandleDrop({ mdManager }),
      handleDOMEvents: {
        copy: (view, event) => copy(view, event, false),
        cut: (view, event) => copy(view, event, true),
      },
    },
  };
}
