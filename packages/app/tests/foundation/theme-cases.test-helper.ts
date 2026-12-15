import { THEME_PLUGINS } from '@inkeep/openknowledge-core/theme/theme-plugins';
import { afterAll, afterEach, beforeAll } from 'vitest';
import { commands } from 'vitest/browser';

export const THEME_CASES = [
  { id: 'default', kind: 'light' },
  { id: 'default', kind: 'dark' },
  ...THEME_PLUGINS.filter((theme) => theme.toTokens).map(({ id, kind }) => ({ id, kind })),
];

export function withAppStylesheet() {
  let stylesheet: HTMLStyleElement | undefined;

  beforeAll(async () => {
    stylesheet = document.createElement('style');
    stylesheet.textContent = await commands.buildAppStylesheet();
    document.head.append(stylesheet);
  });

  afterAll(() => stylesheet?.remove());

  afterEach(() => {
    delete document.documentElement.dataset.colorTheme;
    document.documentElement.classList.remove('dark');
  });
}

export function applyTheme(theme: (typeof THEME_CASES)[number]) {
  if (theme.id !== 'default') document.documentElement.dataset.colorTheme = theme.id;
  document.documentElement.classList.toggle('dark', theme.kind === 'dark');
}
