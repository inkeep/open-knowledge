import { describe, expect, test } from 'vitest';
import {
  INITIAL_THEME_TOOLS,
  type ThemeToolsEvent,
  type ThemeToolsState,
  themeToolsReducer,
} from './theme-tools-state';

function run(events: readonly ThemeToolsEvent[], from = INITIAL_THEME_TOOLS): ThemeToolsState {
  return events.reduce(themeToolsReducer, from);
}

describe('themeToolsReducer', () => {
  test('starts collapsed with no editor open', () => {
    expect(INITIAL_THEME_TOOLS.expanded).toBe(false);
    expect(INITIAL_THEME_TOOLS.editorOpen).toBe(false);
  });

  test('editing a theme opens the panel and the editor together and bumps the reveal nonce', () => {
    const state = run([{ type: 'edit', id: 'saved-harbor' }]);
    expect(state).toEqual({
      expanded: true,
      editingThemeId: 'saved-harbor',
      editorOpen: true,
      editorOpenNonce: 1,
    });
    expect(run([{ type: 'edit', id: 'saved-reef' }], state).editorOpenNonce).toBe(2);
  });

  test('closing the editor leaves the panel open', () => {
    const state = run([{ type: 'edit', id: 'saved-harbor' }, { type: 'close-editor' }]);
    expect(state.expanded).toBe(true);
    expect(state.editorOpen).toBe(false);
  });

  test('collapsing the panel closes an open editor', () => {
    const state = run([{ type: 'edit', id: 'saved-harbor' }, { type: 'collapse' }]);
    expect(state.expanded).toBe(false);
    expect(state.editorOpen).toBe(false);
  });

  test('leaving the surface collapses a panel with no editor open', () => {
    expect(run([{ type: 'expand' }, { type: 'surface-left' }]).expanded).toBe(false);
  });

  test('leaving the surface keeps the panel and editor open while a theme is being edited', () => {
    const state = run([{ type: 'edit', id: 'saved-harbor' }, { type: 'surface-left' }]);
    expect(state.expanded).toBe(true);
    expect(state.editorOpen).toBe(true);
  });

  test('no sequence of events leaves the editor open in a collapsed panel', () => {
    const events: readonly ThemeToolsEvent[] = [
      { type: 'edit', id: 'saved-harbor' },
      { type: 'close-editor' },
      { type: 'expand' },
      { type: 'collapse' },
      { type: 'surface-left' },
    ];
    let frontier: ThemeToolsState[] = [INITIAL_THEME_TOOLS];
    for (let depth = 0; depth < 4; depth += 1) {
      const next: ThemeToolsState[] = [];
      for (const state of frontier) {
        for (const event of events) {
          const reached = themeToolsReducer(state, event);
          expect(reached.editorOpen && !reached.expanded, JSON.stringify({ state, event })).toBe(
            false,
          );
          next.push(reached);
        }
      }
      frontier = next;
    }
  });
});
