export const SAVED_THEME_SUFFIX_CONTEXT = 'saved theme name suffix';

export const SAVED_THEME_SUFFIX_TEXT = {
  device: 'this computer',
  account: 'account',
} as const satisfies Record<'device' | 'account', string>;
