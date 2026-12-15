import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { clampRgb, parse, type Rgb, rgb, wcagContrast } from 'culori';
import { describe, expect, test } from 'vitest';
import { expectKnownBug } from '../../../../test-support/known-bug.vitest.test-helper';
import { findBlockBodies, resolveChromeTokensFromCss } from '../../scripts/chrome-resolver.ts';

const GLOBALS_CSS = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../app/src/globals.css',
);

function declarations(css: string, selector: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const body of findBlockBodies(css, selector)) {
    for (const [, name, value] of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
      if (name !== undefined && value !== undefined) map.set(name, value.trim());
    }
  }
  return map;
}

function color(value: string | undefined): Rgb {
  const parsed = value === undefined ? undefined : parse(value);
  if (parsed === undefined) throw new Error(`not a color literal: ${value}`);
  return clampRgb(rgb(parsed));
}

function tint(surface: Rgb, over: Rgb, amount: number): Rgb {
  return {
    mode: 'rgb',
    r: surface.r + (over.r - surface.r) * amount,
    g: surface.g + (over.g - surface.g) * amount,
    b: surface.b + (over.b - surface.b) * amount,
  };
}

describe('default theme status tokens', () => {
  const css = readFileSync(GLOBALS_CSS, 'utf8');
  const light = declarations(css, ':root');
  const dark = new Map([...light, ...declarations(css, '.dark')]);

  for (const [mode, tokens] of [
    ['light', light],
    ['dark', dark],
  ] as const) {
    test(`${mode}: success, warning, info and destructive read on the page, cards, popovers and a 20% tint of themselves`, () => {
      for (const status of ['--success', '--warning', '--info', '--destructive']) {
        const text = color(tokens.get(status));
        for (const surfaceName of ['--background', '--card', '--popover']) {
          const surface = color(tokens.get(surfaceName));
          expect(wcagContrast(surface, text), `${status} on ${surfaceName}`).toBeGreaterThanOrEqual(
            4.5,
          );
          expect(
            wcagContrast(tint(surface, text, 0.2), text),
            `${status} on its 20% tint over ${surfaceName}`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    });
  }
});

interface Paint {
  readonly token: string;
  readonly alpha: number;
}

interface ComposedPair {
  readonly composed: string;
  readonly minimum: number;
  readonly paint: Paint;
  readonly over: readonly [Paint, ...Paint[]];
}

type Mode = 'light' | 'dark';

const solid = (token: string): Paint => ({ token, alpha: 1 });
const translucent = (token: string, alpha: number): Paint => ({ token, alpha });

const text = (composed: string, paint: Paint, over: ComposedPair['over']): ComposedPair => ({
  composed,
  minimum: 4.5,
  paint,
  over,
});
const nonText = (composed: string, paint: Paint, over: ComposedPair['over']): ComposedPair => ({
  composed,
  minimum: 3,
  paint,
  over,
});

function kitSurfaces(mode: Mode) {
  const page = [solid('--background')] as const;
  return {
    page,
    control:
      mode === 'light' ? page : ([solid('--background'), translucent('--input', 0.3)] as const),
    segmentedGroup: mode === 'light' ? solid('--muted') : solid('--background'),
    segmentedChecked: mode === 'light' ? solid('--background') : solid('--muted'),
    card: [solid('--background'), translucent('--card', 0.5)] as const,
    checkedCard: [solid('--background'), translucent('--primary', 0.05)] as const,
  };
}

function kitPairs(mode: Mode): readonly ComposedPair[] {
  const { page, control, segmentedGroup, segmentedChecked, card, checkedCard } = kitSurfaces(mode);
  return [
    text('section title, field label and a value shown as text', solid('--foreground'), page),
    text(
      'section and field description, the View only line, and the There was a problem status',
      solid('--muted-foreground'),
      page,
    ),
    text(
      'the Not saved status, a field error and an invalid field label',
      solid('--destructive'),
      page,
    ),
    text('text field and select trigger value', solid('--foreground'), control),
    text('select option', solid('--popover-foreground'), [solid('--popover')]),
    text('highlighted select option', solid('--accent-foreground'), [solid('--accent')]),
    text('segmented option', translucent('--foreground', 0.6), [segmentedGroup]),
    text('segmented option under the pointer', solid('--foreground'), [
      segmentedGroup,
      translucent('--muted-foreground', 0.1),
    ]),
    text('checked segmented option', solid('--foreground'), [segmentedChecked]),
    text('card option label', solid('--foreground'), card),
    text('checked card option label', solid('--foreground'), checkedCard),
    nonText('checked card option border', solid('--primary'), checkedCard),
    nonText('check badge on a checked card option', solid('--primary-foreground'), [
      solid('--primary'),
    ]),
    nonText('saved check beside a control', solid('--success'), page),
  ];
}

function controlBoundaryPairs(mode: Mode): readonly ComposedPair[] {
  const { page } = kitSurfaces(mode);
  return [
    nonText('text field and select trigger border', solid('--input'), page),
    nonText(
      'unchecked switch track',
      mode === 'light' ? solid('--input') : translucent('--input', 0.8),
      page,
    ),
    nonText('unchecked card option border', solid('--border'), page),
  ];
}

function focusRingPairs(mode: Mode): readonly ComposedPair[] {
  const { page, segmentedGroup } = kitSurfaces(mode);
  return [
    nonText('focus ring around a segmented option', translucent('--ring', 0.5), [segmentedGroup]),
    nonText(
      'focus ring around a card option, select, switch, text field or view-only row',
      translucent('--ring', 0.5),
      page,
    ),
  ];
}

function tokenColor(tokens: ReadonlyMap<string, string>, name: string): Rgb {
  const value = tokens.get(name);
  const reference = value?.match(/^var\((--[\w-]+)\)$/)?.[1];
  return reference === undefined ? color(value) : tokenColor(tokens, reference);
}

function painted(tokens: ReadonlyMap<string, string>, under: Rgb, paint: Paint): Rgb {
  const top = tokenColor(tokens, paint.token);
  return tint(under, top, (top.alpha ?? 1) * paint.alpha);
}

function contrastOf(tokens: ReadonlyMap<string, string>, pair: ComposedPair): number {
  const [bottom, ...above] = pair.over;
  const surface = above.reduce(
    (under, paint) => painted(tokens, under, paint),
    tokenColor(tokens, bottom.token),
  );
  return wcagContrast(surface, painted(tokens, surface, pair.paint));
}

function expectPairsReadable(
  tokens: ReadonlyMap<string, string>,
  pairs: readonly ComposedPair[],
): void {
  const short = pairs.flatMap((pair) => {
    const ratio = contrastOf(tokens, pair);
    return ratio < pair.minimum ? [`${pair.composed}: ${ratio}:1 below ${pair.minimum}:1`] : [];
  });
  expect(short, short.join('; ')).toEqual([]);
}

describe('the settings kit in the default theme', () => {
  const css = readFileSync(GLOBALS_CSS, 'utf8');
  const theme = declarations(css, '@theme');
  const light = new Map([...theme, ...declarations(css, ':root')]);
  const dark = new Map([...light, ...declarations(css, '.dark')]);

  for (const [mode, tokens] of [
    ['light', light],
    ['dark', dark],
  ] as const) {
    test(`${mode}: the kit's text, its check marks, the saved check beside a control and the checked card's border meet WCAG AA`, () => {
      expectPairsReadable(tokens, kitPairs(mode));
    });
  }

  test('light: the text field and select trigger border, the unchecked switch track and the unchecked card option border stand 3:1 apart from the page', {
    tags: ['known-bug'],
    meta: {
      issue:
        'https://linear.app/inkeep/issue/PRD-10320/focus-ring-and-control-boundaries-below-31-in-oks-default-themes',
      owner: 'get-main-green',
      until: '2027-01-26',
    },
  }, async () => {
    await expectKnownBug(
      /^text field and select trigger border: 1\.259\d*:1 below 3:1; unchecked switch track: 1\.259\d*:1 below 3:1; unchecked card option border: 1\.259\d*:1 below 3:1: expected/,
      () => expectPairsReadable(light, controlBoundaryPairs('light')),
    );
  });

  test('dark: the text field and select trigger border, the unchecked switch track and the unchecked card option border stand 3:1 apart from the page', {
    tags: ['known-bug'],
    meta: {
      issue:
        'https://linear.app/inkeep/issue/PRD-10320/focus-ring-and-control-boundaries-below-31-in-oks-default-themes',
      owner: 'get-main-green',
      until: '2027-01-26',
    },
  }, async () => {
    await expectKnownBug(
      /^text field and select trigger border: 1\.577\d*:1 below 3:1; unchecked switch track: 1\.421\d*:1 below 3:1; unchecked card option border: 1\.329\d*:1 below 3:1: expected/,
      () => expectPairsReadable(dark, controlBoundaryPairs('dark')),
    );
  });

  test('light: the focus ring stands 3:1 apart from every surface it is drawn over', () => {
    expectPairsReadable(light, focusRingPairs('light'));
  });

  test('dark: the focus ring stands 3:1 apart from every surface it is drawn over', () => {
    expectPairsReadable(dark, focusRingPairs('dark'));
  });
});

const SHADCN_FOCUS_RING_OPACITY = 0.5;

describe('default theme focus ring and muted text', () => {
  const css = readFileSync(GLOBALS_CSS, 'utf8');
  const light = declarations(css, ':root');
  const dark = new Map([...light, ...declarations(css, '.dark')]);
  const chrome = resolveChromeTokensFromCss(GLOBALS_CSS);

  for (const [mode, tokens, desk] of [
    ['light', light, chrome.light],
    ['dark', dark, chrome.dark],
  ] as const) {
    const surfaces: [string, Rgb][] = [
      ...[
        '--background',
        '--card',
        '--popover',
        '--muted',
        '--secondary',
        '--accent',
        '--sidebar',
      ].map((name): [string, Rgb] => [name, color(tokens.get(name))]),
      ['--desk', color(desk)],
    ];

    test(`${mode}: muted text reaches 4.5:1 on the default surface tokens`, () => {
      const text = color(tokens.get('--muted-foreground'));
      for (const [name, surface] of surfaces) {
        expect(wcagContrast(text, surface), `--muted-foreground on ${name}`).toBeGreaterThanOrEqual(
          4.5,
        );
      }
    });

    test(`${mode}: the sidebar ring reaches 3:1 over the sidebar and page`, () => {
      const ring = color(tokens.get('--sidebar-ring'));
      for (const name of ['--sidebar', '--background']) {
        expect(
          wcagContrast(ring, color(tokens.get(name))),
          `--sidebar-ring over ${name}`,
        ).toBeGreaterThanOrEqual(3);
      }
    });

    test(`${mode}: the half-opacity ring reaches 3:1 over the default surface tokens`, () => {
      const ring = color(tokens.get('--ring'));
      for (const [name, surface] of surfaces) {
        expect(
          wcagContrast(tint(surface, ring, SHADCN_FOCUS_RING_OPACITY), surface),
          `--ring at ${SHADCN_FOCUS_RING_OPACITY} over ${name}`,
        ).toBeGreaterThanOrEqual(3);
      }
    });
  }
});
