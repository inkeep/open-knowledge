import type { OkDesktopWindowKind } from '@inkeep/openknowledge-core/desktop-bridge';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  __resetNoteWindowFocusClaimForTests,
  claimNoteWindowInitialFocus,
} from './note-window-focus.ts';

function inDesktopWindow(windowKind: OkDesktopWindowKind): void {
  vi.stubGlobal('window', { okDesktop: { windowKind, config: {} } });
}

beforeEach(() => {
  __resetNoteWindowFocusClaimForTests();
});

afterEach(() => {
  vi.unstubAllGlobals();
  __resetNoteWindowFocusClaimForTests();
});

describe('claimNoteWindowInitialFocus', () => {
  test('the first editor surface in a note window takes the caret', () => {
    inDesktopWindow('note');
    expect(claimNoteWindowInitialFocus()).toBe(true);
  });

  test('a later mount finds the claim spent, so focus is never yanked back', () => {
    inDesktopWindow('note');
    expect(claimNoteWindowInitialFocus()).toBe(true);

    expect(claimNoteWindowInitialFocus()).toBe(false);
    expect(claimNoteWindowInitialFocus()).toBe(false);
  });

  test.each<OkDesktopWindowKind>(['main', 'lone-file', 'terminal'])(
    'a desktop %s window never autofocuses',
    (windowKind) => {
      inDesktopWindow(windowKind);
      expect(claimNoteWindowInitialFocus()).toBe(false);
    },
  );

  test('the web host never autofocuses', () => {
    vi.stubGlobal('window', {});
    expect(claimNoteWindowInitialFocus()).toBe(false);
  });

  test('a non-note window does not spend the claim a later note window would need', () => {
    inDesktopWindow('main');
    expect(claimNoteWindowInitialFocus()).toBe(false);

    inDesktopWindow('note');
    expect(claimNoteWindowInitialFocus()).toBe(true);
  });
});
