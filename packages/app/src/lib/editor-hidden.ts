import { createContext } from 'react';

export interface EditorHidden {
  readonly current: boolean;
}

export const EditorHiddenContext = createContext<EditorHidden>({ current: false });
