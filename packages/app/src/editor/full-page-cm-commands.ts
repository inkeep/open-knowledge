import { indentUnit } from '@codemirror/language';
import { openSearchPanel } from '@codemirror/search';
import { EditorView, runScopeHandlers } from '@codemirror/view';
import { jsonFormattingEdits } from '@/lib/format-json';
import type { FullPageCmCommands } from './full-page-cm-views';
import { type HeldInput, keyboardEventFor } from './rename-focus-held-input';

function replayHeldInput(view: EditorView, input: readonly HeldInput[]): void {
  if (view.state.readOnly || !view.state.facet(EditorView.editable)) return;
  for (const item of input) {
    if (item.kind === 'key') {
      runScopeHandlers(view, keyboardEventFor(item), 'editor');
      continue;
    }
    if (item.kind === 'paste') {
      view.dispatch(view.state.replaceSelection(item.text), {
        userEvent: 'input.paste',
        scrollIntoView: true,
      });
      continue;
    }
    const { from, to } = view.state.selection.main;
    const insert = () =>
      view.state.update(view.state.replaceSelection(item.text), {
        userEvent: 'input.type',
        scrollIntoView: true,
      });
    const handled = view.state
      .facet(EditorView.inputHandler)
      .some((handler) => handler(view, from, to, item.text, insert));
    if (!handled) view.dispatch(insert());
  }
}

function revealRange(view: EditorView, range: { from: number; to: number } | null): void {
  view.dispatch(
    range === null
      ? { effects: EditorView.scrollIntoView(0, { y: 'start' }) }
      : {
          selection: { anchor: range.from, head: range.to },
          effects: EditorView.scrollIntoView(range.from, { y: 'center' }),
        },
  );
}

function formatJson(view: EditorView): 'formatted' | 'invalid' {
  const edits = jsonFormattingEdits(view.state.doc.toString(), view.state.facet(indentUnit));
  if (edits === null) return 'invalid';
  if (edits.length > 0) view.dispatch({ changes: edits });
  view.focus();
  return 'formatted';
}

export const fullPageCmCommands: FullPageCmCommands = {
  replayHeldInput,
  revealRange,
  formatJson,
  openFind: openSearchPanel,
};
