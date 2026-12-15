import type { OkDesktopWindowKind } from '@inkeep/openknowledge-core/desktop-bridge';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { isNoteWindow } from './note-window-mode.ts';

function inDesktopWindow(windowKind: OkDesktopWindowKind): void {
  vi.stubGlobal('window', { okDesktop: { windowKind, config: {} } });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('isNoteWindow', () => {
  test('is true for a popped-out note window', () => {
    inDesktopWindow('note');
    expect(isNoteWindow()).toBe(true);
  });

  test.each<OkDesktopWindowKind>(['main', 'lone-file', 'terminal'])(
    'is false for a desktop %s window',
    (windowKind) => {
      inDesktopWindow(windowKind);
      expect(isNoteWindow()).toBe(false);
    },
  );

  test('is false on the web host, which has no desktop bridge', () => {
    vi.stubGlobal('window', {});
    expect(isNoteWindow()).toBe(false);
  });
});
