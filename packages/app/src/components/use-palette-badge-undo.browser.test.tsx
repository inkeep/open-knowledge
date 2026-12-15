import { renderHook } from '@testing-library/react';
import type { KeyboardEvent } from 'react';
import { expect, test, vi } from 'vitest';
import { matchesPrimaryModifier } from '@/lib/keyboard-shortcuts';
import { usePaletteBadgeUndo } from './use-palette-badge-undo';

function undoKey(): KeyboardEvent<HTMLInputElement> {
  const meta = matchesPrimaryModifier({ metaKey: true, ctrlKey: false });
  const event = new KeyboardEvent('keydown', {
    key: 'z',
    metaKey: meta,
    ctrlKey: !meta,
    cancelable: true,
  });
  return Object.assign(event, { nativeEvent: event }) as unknown as KeyboardEvent<HTMLInputElement>;
}

function mountUndo(restore: (badges: string) => void) {
  return renderHook(({ historyKey }) => usePaletteBadgeUndo(historyKey, restore), {
    initialProps: { historyKey: 'workspace-a' },
  });
}

test('undo restores the badge that was removed last under the same key', () => {
  const restore = vi.fn();
  const view = mountUndo(restore);

  view.result.current.remember('tag: plan');
  view.result.current.undo(undoKey());

  expect(restore).toHaveBeenCalledExactlyOnceWith('tag: plan');
});

test('a switch to another workspace and back does not bring an old badge back', () => {
  const restore = vi.fn();
  const view = mountUndo(restore);
  view.result.current.remember('tag: plan');

  view.rerender({ historyKey: 'workspace-b' });
  view.rerender({ historyKey: 'workspace-a' });
  view.result.current.undo(undoKey());

  expect(restore).not.toHaveBeenCalled();
});
