import {
  normalizeTheme,
  type ThemeRegistrationAny,
  type ThemeRegistrationResolved,
} from 'shiki/core';

export interface ThemeDescriptor {
  readonly name: string;
  readonly load: () => Promise<ThemeRegistrationResolved>;
}

export interface ThemeCollection {
  getThemes(): readonly ThemeDescriptor[];
  getTheme(name: string): ThemeDescriptor | undefined;
}

type LoadedTheme = ThemeRegistrationAny | { default: ThemeRegistrationAny };

function isDefaultExport(value: LoadedTheme): value is { default: ThemeRegistrationAny } {
  return 'default' in value;
}

export function createTheme({
  name,
  load,
}: {
  readonly name: string;
  readonly load: () => Promise<LoadedTheme>;
}): ThemeDescriptor {
  return {
    name,
    load: async () => {
      const loaded = await load();
      return normalizeTheme(isDefaultExport(loaded) ? loaded.default : loaded);
    },
  };
}

const NO_THEMES: ThemeCollection = {
  getThemes: () => [],
  getTheme: () => undefined,
};

export const pierreThemes: ThemeCollection = NO_THEMES;
export const shikiThemes: ThemeCollection = NO_THEMES;
