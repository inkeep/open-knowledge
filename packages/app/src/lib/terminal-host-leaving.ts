import { createContext } from 'react';

export interface TerminalHostLeaving {
  readonly current: boolean;
}

export const TerminalHostLeavingContext = createContext<TerminalHostLeaving>({ current: false });
