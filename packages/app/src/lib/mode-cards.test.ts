import { SIDEBAR_BG_DARK, SIDEBAR_BG_LIGHT } from '@inkeep/openknowledge-core';
import { describe, expect, test } from 'vitest';
import { type Base16Scheme, base16ToTokens, COLOR_THEMES, type ColorTheme } from './color-themes';
import {
  buildModeCards,
  type ModeCardCopy,
  type ModeCards,
  resolveSlotPalette,
  type SlotInput,
  type SlotPalette,
} from './mode-cards';

const COPY: ModeCardCopy = {
  defaultName: 'Default',
  unresolved: (stem) =>
    stem === null ? 'Theme unavailable, showing Default' : `${stem} unavailable, showing Default`,
  split: (light, dark) => `${light} / ${dark}`,
  splitSpoken: (light, dark) => `Light: ${light}. Dark: ${dark}.`,
};

const HARBOR_BACKGROUND = '#123456';
const HARBOR_SCHEME: Base16Scheme = {
  name: 'Harbor',
  variant: 'light',
  palette: {
    base00: HARBOR_BACKGROUND,
    base01: '#223344',
    base02: '#334455',
    base03: '#445566',
    base04: '#556677',
    base05: '#667788',
    base06: '#778899',
    base07: '#8899aa',
    base08: '#99aabb',
    base09: '#aabbcc',
    base0A: '#bbccdd',
    base0B: '#ccddee',
    base0C: '#ddeeff',
    base0D: '#eeff00',
    base0E: '#ff0011',
    base0F: '#001122',
  },
};
const HARBOR: ColorTheme = {
  id: 'saved-harbor',
  label: 'Harbor',
  kind: 'light',
  scheme: HARBOR_SCHEME,
  toTokens: () => base16ToTokens(HARBOR_SCHEME),
};

function input(overrides: Partial<SlotInput>): SlotInput {
  return {
    appearance: undefined,
    themes: COLOR_THEMES,
    savedThemes: 'listed',
    ...overrides,
  };
}

function cardsFor(overrides: Partial<SlotInput>, context: { copy?: ModeCardCopy } = {}): ModeCards {
  const slots = input(overrides);
  return buildModeCards(
    { light: resolveSlotPalette('light', slots), dark: resolveSlotPalette('dark', slots) },
    { copy: context.copy ?? COPY },
  );
}

function singlePaint(cards: ModeCards, mode: 'light' | 'dark') {
  const { art } = cards[mode];
  if (art.kind !== 'single' || art.paint === null) throw new Error(`expected ${mode} paint`);
  return art.paint;
}

describe('resolveSlotPalette', () => {
  test('a built-in palette resolves to its theme', () => {
    const slot = resolveSlotPalette('dark', input({ appearance: { colorThemeDark: 'dracula' } }));
    expect(slot.status === 'ready' ? slot.theme.id : slot.status).toBe('dracula');
  });

  test.each([
    ['loading', { status: 'pending' }],
    ['unlisted', { status: 'unlisted', stem: 'harbor' }],
    ['listed', { status: 'unresolved', stem: 'harbor' }],
  ] as const)('a saved id missing from a %s list resolves to %o', (savedThemes, expected) => {
    expect(
      resolveSlotPalette(
        'dark',
        input({ appearance: { colorThemeDark: 'saved-harbor' }, savedThemes }),
      ),
    ).toEqual(expected satisfies SlotPalette);
  });

  test('an id no palette matches is unresolved without a stem, whatever the list', () => {
    for (const savedThemes of ['loading', 'unlisted', 'listed'] as const) {
      expect(
        resolveSlotPalette(
          'light',
          input({ appearance: { colorThemeLight: 'nord' }, savedThemes }),
        ),
      ).toEqual({ status: 'unresolved', stem: null });
    }
  });
});

describe('buildModeCards', () => {
  test('an unset appearance draws and names Default in each mode', () => {
    const cards = cardsFor({});
    expect(cards.light.caption).toBe('Default');
    expect(singlePaint(cards, 'light').chrome).toBe(SIDEBAR_BG_LIGHT);
    expect(cards.dark.caption).toBe('Default');
    expect(singlePaint(cards, 'dark').chrome).toBe(SIDEBAR_BG_DARK);
  });

  test('a built-in palette is named and painted from its own scheme', () => {
    const cards = cardsFor({ appearance: { colorThemeDark: 'dracula' } });
    expect(cards.dark.caption).toBe('Dracula');
    expect(cards.dark.description).toBe('Dracula');
    expect(singlePaint(cards, 'dark').surface).toBe('#282a36');
  });

  test('a dark palette in the light slot paints dark, as the app does', () => {
    const cards = cardsFor({ appearance: { colorThemeLight: 'dracula' } });
    expect(singlePaint(cards, 'light').surface).toBe('#282a36');
  });

  test('the Default name comes from the copy, not the English registry label', () => {
    expect(cardsFor({}, { copy: { ...COPY, defaultName: 'Par défaut' } }).light.caption).toBe(
      'Par défaut',
    );
  });

  test('a saved palette that loaded is named and painted from its scheme', () => {
    const cards = cardsFor({
      appearance: { colorThemeDark: 'saved-harbor' },
      themes: [...COLOR_THEMES, HARBOR],
    });
    expect(cards.dark.caption).toBe('Harbor');
    expect(singlePaint(cards, 'dark').surface).toBe(HARBOR_BACKGROUND);
  });

  test('the System card splits the two palettes and names both', () => {
    const cards = cardsFor({ appearance: { colorThemeDark: 'dracula' } });
    expect(cards.system.art).toEqual({
      kind: 'split',
      light: singlePaint(cards, 'light'),
      dark: singlePaint(cards, 'dark'),
    });
    expect(cards.system.caption).toBe('Default / Dracula');
    expect(cards.system.description).toBe('Light: Default. Dark: Dracula.');
    expect(cards.system.notices).toEqual([]);
  });

  test('a saved palette missing from a loaded list shows Default and says it is unavailable', () => {
    const cards = cardsFor({ appearance: { colorThemeDark: 'saved-harbor' } });
    expect(cards.dark.caption).toBe('Default');
    expect(singlePaint(cards, 'dark').chrome).toBe(SIDEBAR_BG_DARK);
    expect(cards.dark.description).toBe('harbor unavailable, showing Default');
    expect(cards.dark.notices).toEqual(['harbor unavailable, showing Default']);
    expect(cards.system.notices).toEqual(['harbor unavailable, showing Default']);
    expect(cards.system.description).toBe(
      'Light: Default. Dark: harbor unavailable, showing Default.',
    );
  });

  test('one missing saved palette in both slots gives the System card one notice', () => {
    const cards = cardsFor({
      appearance: { colorThemeLight: 'saved-harbor', colorThemeDark: 'saved-harbor' },
    });
    expect(cards.system.notices).toEqual(['harbor unavailable, showing Default']);
    expect(cards.system.description).toBe(
      'Light: harbor unavailable, showing Default. Dark: harbor unavailable, showing Default.',
    );
  });

  test('a saved palette the host cannot list names its stem over neutral art, unflagged', () => {
    const cards = cardsFor({
      appearance: { colorThemeDark: 'saved-harbor' },
      savedThemes: 'unlisted',
    });
    expect(cards.dark).toEqual({
      art: { kind: 'single', paint: null },
      caption: 'harbor',
      description: 'harbor',
      notices: [],
    });
    expect(cards.system.caption).toBe('Default / harbor');
    expect(cards.system.description).toBe('Light: Default. Dark: harbor.');
    expect(cards.system.notices).toEqual([]);
  });

  test('a pending slot draws skeleton art and says nothing yet', () => {
    const cards = cardsFor({
      appearance: { colorThemeDark: 'saved-harbor' },
      savedThemes: 'loading',
    });
    expect(cards.dark).toEqual({
      art: { kind: 'single', paint: null },
      caption: null,
      description: null,
      notices: [],
    });
    expect(cards.system.art).toEqual({
      kind: 'split',
      light: singlePaint(cards, 'light'),
      dark: null,
    });
    expect(cards.system.caption).toBeNull();
    expect(cards.system.description).toBeNull();
  });
});
