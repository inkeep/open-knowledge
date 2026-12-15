import type { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { CellSelection } from '@tiptap/pm/tables';
import type { EditorView } from '@tiptap/pm/view';
import { OK_INTERNAL_CLIPBOARD_MIME, sliceContainsClipboardOmitted } from './comment-scrub.ts';
import { logSerializeFail } from './instrument.ts';
import {
  createClipboardTextSerializer,
  sliceToDocJson,
  stripEnclosingMarkerWrappers,
} from './serialize.ts';
import {
  sliceContainsUserMention,
  type UserMentionNameResolver,
} from './user-mention-clipboard.ts';

interface CopyCutHandlerDeps {
  mdManager: MarkdownManager;
  resolveUserMentionName?: UserMentionNameResolver;
  serializeComponentSelection?: (
    view: EditorView,
  ) => ReturnType<EditorView['serializeForClipboard']> | undefined;
}

export function createCopyCutHandler(deps: CopyCutHandlerDeps) {
  const serializeText = createClipboardTextSerializer(deps);
  return (view: EditorView, event: ClipboardEvent, isCut: boolean): boolean => {
    try {
      const { selection, schema } = view.state;
      if (selection.empty) return false;
      const data = event.clipboardData;
      if (!data) return false;
      const slice = selection.content();
      const carriesUserMention =
        deps.resolveUserMentionName !== undefined && sliceContainsUserMention(slice);
      const carriesInternal = carriesUserMention || sliceContainsClipboardOmitted(slice, schema);
      const projected =
        !carriesInternal && view.editable ? deps.serializeComponentSelection?.(view) : undefined;
      if (!carriesInternal && !projected) return false;

      const { dom, text: nativeText } = projected ?? view.serializeForClipboard(slice);
      const text = carriesInternal ? serializeText(slice, view) : nativeText;

      event.preventDefault();
      data.clearData();
      data.setData('text/html', dom.innerHTML);
      data.setData('text/plain', text);

      if (carriesInternal && !(selection instanceof CellSelection)) {
        const internalSlice = stripEnclosingMarkerWrappers(slice, view.state);
        const internalMarkdown = deps.mdManager.serialize(sliceToDocJson(internalSlice, schema));
        data.setData(OK_INTERNAL_CLIPBOARD_MIME, internalMarkdown);
      }

      if (isCut && view.editable) {
        const transaction = view.state.tr.deleteSelection().scrollIntoView();
        if (!carriesInternal) transaction.setMeta('uiEvent', 'cut');
        view.dispatch(transaction);
      }
      return true;
    } catch (err) {
      logSerializeFail({
        view: 'wysiwyg',
        kind: 'html',
        reason: `copy-intercept:${(err as Error)?.message ?? 'unknown'}`,
      });
      return false;
    }
  };
}
