import { EditorState, StateEffect, StateField } from '@codemirror/state';
import { EditorView } from '@codemirror/view';

const setSourceReadOnly = StateEffect.define<boolean>();

export const sourceReadOnly = StateField.define<boolean>({
  create: () => true,
  update: (readOnly, transaction) =>
    transaction.effects.reduce(
      (value, effect) => (effect.is(setSourceReadOnly) ? effect.value : value),
      readOnly,
    ),
  provide: (field) => [
    EditorState.readOnly.from(field),
    EditorView.editable.from(field, (readOnly) => !readOnly),
  ],
});

export function applySourceReadOnly(view: EditorView, readOnly: boolean): void {
  if (view.state.field(sourceReadOnly) === readOnly) return;
  view.dispatch({ effects: setSourceReadOnly.of(readOnly) });
}
