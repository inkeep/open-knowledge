import { language } from '@codemirror/language';
import { EditorView, runScopeHandlers } from '@codemirror/view';
import type { HocuspocusProvider } from '@hocuspocus/provider';
import {
  codeLanguageForExtension,
  EDITABLE_TEXT_EXTRA_LANGUAGE,
} from '@inkeep/openknowledge-core/constants/code-languages';
import { extensionOf } from '@inkeep/openknowledge-core/utils/extension';
import { act } from 'react';
import { expect } from 'vitest';

interface MountedTextDocEditor {
  readonly view: EditorView;
  readonly unmount: () => void;
}

const reactActEnvironment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };

export async function mountTextDocEditor(
  documentPath: string,
  provider: HocuspocusProvider,
): Promise<MountedTextDocEditor> {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  const [{ createRoot }, { TextDocEditor }, { getFullPageCmEntryForDoc }, languages] =
    await Promise.all([
      import('react-dom/client'),
      import('../../src/components/TextDocEditor'),
      import('../../src/editor/full-page-cm-views'),
      import('../../src/components/text-viewer-languages'),
    ]);
  const parent = globalThis.document.createElement('div');
  globalThis.document.body.appendChild(parent);
  const root = createRoot(parent);
  await act(async () => {
    root.render(<TextDocEditor documentPath={documentPath} provider={provider} />);
  });
  const view = getFullPageCmEntryForDoc(documentPath)?.view;
  if (!view) throw new Error(`TextDocEditor registered no CodeMirror view for ${documentPath}`);
  const extension = extensionOf(documentPath);
  const grammar = extension
    ? await languages.loadCodeMirrorLanguageForExtension(
        extension,
        EDITABLE_TEXT_EXTRA_LANGUAGE[extension] ?? codeLanguageForExtension(extension),
      )
    : null;
  if (grammar) await expect.poll(() => view.state.facet(language)).not.toBeNull();
  return {
    view,
    unmount: () => {
      act(() => root.unmount());
      parent.remove();
    },
  };
}

export function pressKey(view: EditorView, key: string): void {
  const event = new globalThis.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
  if (!runScopeHandlers(view, event, 'editor')) {
    throw new Error(`the editor's keymap has no binding for ${key}`);
  }
}

export function typeText(view: EditorView, text: string): void {
  for (const character of text) {
    const { from, to } = view.state.selection.main;
    const insert = () =>
      view.state.update({
        changes: { from, to, insert: character },
        selection: { anchor: from + character.length },
        userEvent: 'input.type',
        scrollIntoView: true,
      });
    const handled = view.state
      .facet(EditorView.inputHandler)
      .some((handler) => handler(view, from, to, character, insert));
    if (!handled) view.dispatch(insert());
  }
}
