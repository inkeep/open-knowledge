import { createContext } from 'react';

export const OpenHomeAgentSetupContext = createContext<(() => void) | null>(null);
