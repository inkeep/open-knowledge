export interface ThemeToolsState {
  readonly expanded: boolean;
  readonly editingThemeId: string | null;
  readonly editorOpen: boolean;
  readonly editorOpenNonce: number;
}

export type ThemeToolsEvent =
  | { readonly type: 'edit'; readonly id: string }
  | { readonly type: 'close-editor' }
  | { readonly type: 'expand' }
  | { readonly type: 'collapse' }
  | { readonly type: 'surface-left' };

export const INITIAL_THEME_TOOLS: ThemeToolsState = {
  expanded: false,
  editingThemeId: null,
  editorOpen: false,
  editorOpenNonce: 0,
};

export function themeToolsReducer(state: ThemeToolsState, event: ThemeToolsEvent): ThemeToolsState {
  switch (event.type) {
    case 'edit':
      return {
        expanded: true,
        editingThemeId: event.id,
        editorOpen: true,
        editorOpenNonce: state.editorOpenNonce + 1,
      };
    case 'close-editor':
      return state.editorOpen ? { ...state, editorOpen: false } : state;
    case 'expand':
      return state.expanded ? state : { ...state, expanded: true };
    case 'collapse':
      return state.expanded || state.editorOpen
        ? { ...state, expanded: false, editorOpen: false }
        : state;
    case 'surface-left':
      return state.expanded && !state.editorOpen ? { ...state, expanded: false } : state;
    default: {
      const unreachable: never = event;
      return unreachable;
    }
  }
}
