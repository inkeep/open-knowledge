import { Annotation, Transaction as CMTransaction, EditorState } from '@codemirror/state';
import type { ViewUpdate } from '@codemirror/view';
import { describe, expect, test } from 'vitest';
import { isUserIntentCmUpdate } from './source-user-intent';

function cmUpdate(docChanged: boolean, userEvents: (string | undefined)[]): ViewUpdate {
  return {
    docChanged,
    transactions: userEvents.map((userEvent) => ({
      annotation: (type: unknown) => (type === CMTransaction.userEvent ? userEvent : undefined),
    })),
  } as unknown as ViewUpdate;
}

describe('isUserIntentCmUpdate', () => {
  test('a typed character is a user edit', () => {
    expect(isUserIntentCmUpdate(cmUpdate(true, ['input.type']))).toBe(true);
  });

  test('paste and delete are user edits', () => {
    expect(isUserIntentCmUpdate(cmUpdate(true, ['input.paste']))).toBe(true);
    expect(isUserIntentCmUpdate(cmUpdate(true, ['delete.backward']))).toBe(true);
  });

  test('a y-codemirror sync dispatch carries no userEvent, so it is not', () => {
    expect(isUserIntentCmUpdate(cmUpdate(true, [undefined]))).toBe(false);
  });

  test('selection-only updates are not edits', () => {
    expect(isUserIntentCmUpdate(cmUpdate(false, ['select.pointer']))).toBe(false);
  });

  test('a mixed update promotes when any transaction is user-driven', () => {
    expect(isUserIntentCmUpdate(cmUpdate(true, [undefined, 'input.type']))).toBe(true);
  });
});

describe('isUserIntentCmUpdate against real CodeMirror transactions', () => {
  const state = EditorState.create({ doc: 'hello' });

  test('a userEvent-annotated change is detected', () => {
    const transaction = state.update({
      changes: { from: 5, insert: '!' },
      userEvent: 'input.type',
    });
    expect(isUserIntentCmUpdate(cmUpdateFrom(transaction))).toBe(true);
  });

  test('a programmatic change with a foreign annotation is not', () => {
    const foreign = Annotation.define<string>();
    const transaction = state.update({
      changes: { from: 5, insert: '!' },
      annotations: foreign.of('sync'),
    });
    expect(isUserIntentCmUpdate(cmUpdateFrom(transaction))).toBe(false);
  });

  function cmUpdateFrom(transaction: ReturnType<typeof state.update>): ViewUpdate {
    return {
      docChanged: transaction.docChanged,
      transactions: [transaction],
    } as unknown as ViewUpdate;
  }
});
