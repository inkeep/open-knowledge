import { type ComponentType, createContext } from 'react';

export interface PaletteSettingsProps {
  readonly query: string;
  readonly brainPages?: boolean;
  readonly onChosen: () => void;
  readonly onCount: (count: number) => void;
}

export const PaletteSettingsContext = createContext<ComponentType<PaletteSettingsProps> | null>(
  null,
);
