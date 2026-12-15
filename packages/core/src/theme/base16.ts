import { parse as parseYaml } from 'yaml';

export const BASE16_SLOTS = [
  'base00',
  'base01',
  'base02',
  'base03',
  'base04',
  'base05',
  'base06',
  'base07',
  'base08',
  'base09',
  'base0A',
  'base0B',
  'base0C',
  'base0D',
  'base0E',
  'base0F',
] as const;

export type Base16Slot = (typeof BASE16_SLOTS)[number];

export const BASE16_SLOT_ROLES: Record<Base16Slot, string> = {
  base00: 'default background',
  base01: 'alt background — cards, popovers, sidebar',
  base02: 'selection background, borders',
  base03: 'comments, invisibles',
  base04: 'secondary text',
  base05: 'default foreground',
  base06: 'light foreground',
  base07: 'lightest foreground',
  base08: 'red — variables, tags, diff deleted',
  base09: 'orange — numbers, constants',
  base0A: 'yellow — classes, search highlight',
  base0B: 'green — strings, diff inserted',
  base0C: 'cyan — support, escapes, quotes',
  base0D: 'blue — functions, headings, accent',
  base0E: 'magenta — keywords, storage',
  base0F: 'deprecated markers, embedded tags',
};

export type Base16Palette = Record<Base16Slot, string>;

export interface Base16Scheme {
  name: string;
  author?: string;
  variant: 'dark' | 'light';
  palette: Base16Palette;
}

const HEX_RE = /^#[0-9a-fA-F]{6}$/;
const HAS_NON_WHITESPACE_RE = /\P{White_Space}/u;
type EndpointSearchContrastFloor = 3 | 4.5;

export const MINIMUM_CONTRAST_RATIO = {
  graphical: 3,
  text: 4.5,
} as const satisfies Record<'graphical' | 'text', EndpointSearchContrastFloor>;

export function containsNonWhitespace(value: string): boolean {
  return HAS_NON_WHITESPACE_RE.test(value);
}

export function isBase16Hex(value: unknown): value is string {
  return typeof value === 'string' && HEX_RE.test(value);
}

export function contrastRatio(a: string, b: string): number {
  const aLuminance = relativeLuminance(a);
  const bLuminance = relativeLuminance(b);
  return (Math.max(aLuminance, bLuminance) + 0.05) / (Math.min(aLuminance, bLuminance) + 0.05);
}

function highestContrast(background: string, candidates: readonly string[]): string {
  return candidates.reduce((best, candidate) =>
    contrastRatio(background, candidate) > contrastRatio(background, best) ? candidate : best,
  );
}

function readableForeground(background: string, paletteCandidates: readonly string[]): string {
  const paletteForeground = highestContrast(background, paletteCandidates);
  return contrastRatio(background, paletteForeground) >= MINIMUM_CONTRAST_RATIO.text
    ? paletteForeground
    : highestContrast(background, ['#000000', '#ffffff']);
}

export function nearestReading(
  preferred: string,
  endpoint: string,
  reads: (candidate: string) => boolean,
): string | null {
  for (let step = 0; step <= 255; step += 1) {
    const candidate = step === 0 ? preferred : mixHex(preferred, endpoint, step / 255);
    if (reads(candidate)) return candidate;
  }
  return null;
}

function channelDistance(a: string, b: string): number {
  let sum = 0;
  for (let i = 0; i < 3; i++) {
    const delta =
      Number.parseInt(a.slice(1 + i * 2, 3 + i * 2), 16) -
      Number.parseInt(b.slice(1 + i * 2, 3 + i * 2), 16);
    sum += delta * delta;
  }
  return sum;
}

function nearestReadingEitherWay(
  preferred: string,
  reads: (candidate: string) => boolean,
): string | null {
  const darker = nearestReading(preferred, '#000000', reads);
  const lighter = nearestReading(preferred, '#ffffff', reads);
  if (darker === null || lighter === null) return darker ?? lighter;
  return channelDistance(preferred, lighter) < channelDistance(preferred, darker)
    ? lighter
    : darker;
}

const reportedUnreachableFloors = new Set<string>();
const MAX_REPORTED_UNREACHABLE_FLOORS = 16;

function readingOrEndpoint(found: string | null, endpoint: string, unreachable: string): string {
  if (found !== null) return found;
  if (
    reportedUnreachableFloors.size < MAX_REPORTED_UNREACHABLE_FLOORS &&
    !reportedUnreachableFloors.has(unreachable)
  ) {
    reportedUnreachableFloors.add(unreachable);
    console.warn(`[base16] ${unreachable}; using the highest-contrast endpoint`);
  }
  return endpoint;
}

function minimumContrastForeground(
  surfaces: readonly string[],
  preferred: string,
  minimum: EndpointSearchContrastFloor,
  endpoint = highestContrast(surfaces[0] ?? '#ffffff', ['#000000', '#ffffff']),
): string {
  const onSurfaces = (candidate: string) =>
    surfaces.every((surface) => contrastRatio(surface, candidate) >= minimum);
  return readingOrEndpoint(
    nearestReading(preferred, endpoint, onSurfaces),
    endpoint,
    `No foreground reaches a ${minimum}:1 contrast ratio against ${surfaces.join(', ')}`,
  );
}

const AVATAR_ACCENTS = [
  'base0D',
  'base0E',
  'base0B',
  'base09',
  'base0C',
  'base08',
] as const satisfies readonly Base16Slot[];

const AVATAR_TINT = { light: 0.22, dark: 0.4 } as const satisfies Record<
  Base16Scheme['variant'],
  number
>;

function avatarTokens(scheme: Base16Scheme): Record<string, string> {
  const p = scheme.palette;
  const ink = highestContrast(p.base00, ['#000000', '#ffffff']);
  const fills = AVATAR_ACCENTS.map((slot) =>
    minimumContrastForeground(
      [ink],
      mixHex(p.base00, p[slot], AVATAR_TINT[scheme.variant]),
      MINIMUM_CONTRAST_RATIO.text,
    ),
  );
  return {
    ...Object.fromEntries(fills.map((fill, index) => [`avatar-${index + 1}`, fill])),
    'avatar-foreground': minimumContrastForeground(
      fills,
      p.base05,
      MINIMUM_CONTRAST_RATIO.text,
      ink,
    ),
  };
}

const CODEBLOCK_TITLE_STEP = 0.5;

const TABLE_SELECTION_TINT = 0.3;

export const DIFF_DELETION_TINT = 0.1;

export const DIFF_DELETION_OPACITY = 0.85;

export const EDITOR_FIND_TINT = 0.28;

export const EDITOR_FIND_ACTIVE_TINT = 0.34;

export const VIEWER_FIND_TINT = 0.3;

export const VIEWER_FIND_ACTIVE_TINT = 0.6;

export const CALLOUT_WASH_TINT = 0.06;

export const COMMENT_RESTING_LINE_ALPHA = 0.7;

function commentHue(surface: string, preferred: string): string {
  const endpoint = highestContrast(surface, ['#000000', '#ffffff']);
  const restingLineReads = (candidate: string) =>
    contrastRatio(surface, mixHex(surface, candidate, COMMENT_RESTING_LINE_ALPHA)) >=
    MINIMUM_CONTRAST_RATIO.graphical;
  return readingOrEndpoint(
    nearestReading(preferred, endpoint, restingLineReads),
    endpoint,
    `No comment hue keeps a ${MINIMUM_CONTRAST_RATIO.graphical}:1 resting underline against ${surface}`,
  );
}

function fadedForeground(
  surface: string,
  fill: string,
  preferred: string,
  opacity: number,
): string {
  const endpoint = highestContrast(fill, ['#000000', '#ffffff']);
  const faded = (color: string) => mixHex(surface, color, opacity);
  const fadedTextReads = (candidate: string) =>
    contrastRatio(faded(candidate), faded(fill)) >= MINIMUM_CONTRAST_RATIO.text;
  return readingOrEndpoint(
    nearestReading(preferred, endpoint, fadedTextReads),
    endpoint,
    `No foreground faded to ${opacity} reaches a ${MINIMUM_CONTRAST_RATIO.text}:1 contrast ratio against ${fill} over ${surface}`,
  );
}

function highlightBehindText(
  surface: string,
  text: string,
  preferred: string,
  tints: readonly number[],
): string {
  const endpoint = relativeLuminance(surface) > relativeLuminance(text) ? '#ffffff' : '#000000';
  const textReads = (candidate: string) =>
    tints.every(
      (tint) =>
        contrastRatio(text, mixHex(surface, candidate, tint)) >= MINIMUM_CONTRAST_RATIO.text,
    );
  return readingOrEndpoint(
    nearestReading(preferred, endpoint, textReads),
    endpoint,
    `No highlight keeps ${text} text at a ${MINIMUM_CONTRAST_RATIO.text}:1 contrast ratio over ${surface} at ${tints.map((tint) => `${Math.round(tint * 100)}%`).join(', ')}`,
  );
}

export function base16ToTokens(scheme: Base16Scheme): Record<string, string> {
  const p = scheme.palette;
  const personalWorkspace = mixHex(p.base01, p.base0D, 0.08);
  const teamWorkspace = mixHex(p.base01, p.base0E, 0.08);
  const ink = scheme.variant === 'dark' ? '#ffffff' : '#000000';
  const sidebarSelected = mixHex(p.base02, ink, 0.04);
  const popoverCurrentHighlight = mixHex(p.base02, ink, 0.08);
  const popoverCurrentSurfaces = [sidebarSelected, popoverCurrentHighlight];
  const callouts = {
    'callout-note-color': p.base0D,
    'callout-info-color': p.base0D,
    'callout-todo-color': p.base0D,
    'callout-abstract-color': p.base0C,
    'callout-tip-color': p.base0B,
    'callout-success-color': p.base0B,
    'callout-important-color': p.base0E,
    'callout-example-color': p.base0E,
    'callout-question-color': p.base0E,
    'callout-warning-color': p.base0A,
    'callout-caution-color': p.base09,
    'callout-danger-color': p.base09,
    'callout-failure-color': p.base08,
    'callout-bug-color': p.base08,
    'callout-quote-color': p.base03,
  };
  const calloutWashes = Object.values(callouts).map((accent) =>
    mixHex(p.base00, accent, CALLOUT_WASH_TINT),
  );
  const documentTextSurfaces = [p.base00, p.base01, ...new Set(calloutWashes)];
  const brokenLink = minimumContrastForeground(
    documentTextSurfaces,
    p.base08,
    MINIMUM_CONTRAST_RATIO.text,
  );
  const codeblockTitle = mixHex(p.base01, p.base02, CODEBLOCK_TITLE_STEP);
  const deletionTint = mixHex(p.base00, p.base08, DIFF_DELETION_TINT);
  const findHighlight = (tints: readonly number[]) =>
    highlightBehindText(p.base00, p.base05, p.base0A, tints);
  const visibleOnPageAndCard = (candidate: string) =>
    [p.base00, p.base01].every(
      (surface) => contrastRatio(surface, candidate) >= MINIMUM_CONTRAST_RATIO.graphical,
    );
  const status = (preferred: string) =>
    nearestReadingEitherWay(preferred, visibleOnPageAndCard) ??
    minimumContrastForeground([p.base01], preferred, MINIMUM_CONTRAST_RATIO.graphical);
  return {
    background: p.base00,
    foreground: p.base05,
    card: p.base01,
    'card-foreground': p.base05,
    popover: p.base01,
    'popover-foreground': p.base05,
    primary: p.base0D,
    'primary-foreground': p.base00,
    secondary: p.base01,
    'secondary-foreground': p.base05,
    'palette-purple': p.base0E,
    'decorative-accent': p.base0E,
    'workspace-personal': personalWorkspace,
    'workspace-personal-foreground': minimumContrastForeground(
      [personalWorkspace],
      p.base0D,
      MINIMUM_CONTRAST_RATIO.text,
    ),
    'workspace-team': teamWorkspace,
    'workspace-team-foreground': minimumContrastForeground(
      [teamWorkspace],
      p.base0E,
      MINIMUM_CONTRAST_RATIO.text,
    ),
    muted: p.base01,
    'muted-foreground': minimumContrastForeground(
      [p.base00, p.base01],
      p.base04,
      MINIMUM_CONTRAST_RATIO.text,
    ),
    accent: p.base02,
    'accent-foreground': p.base05,
    destructive: status(p.base08),
    success: status(p.base0B),
    warning: status(p.base0A),
    info: status(p.base0D),
    border: p.base02,
    input: p.base02,
    ring: p.base0D,
    'selection-soft': p.base02,

    'chart-1': p.base0D,
    'chart-2': p.base0B,
    'chart-3': p.base0A,
    'chart-4': p.base0E,
    'chart-5': p.base08,

    'identity-1': p.base0E,
    'identity-2': p.base0C,
    'identity-3': p.base09,
    'identity-4': p.base0F,

    sidebar: p.base01,
    'desk-muted-foreground': p.base04,
    'sidebar-inactive-foreground': p.base05,
    'sidebar-foreground': p.base05,
    'sidebar-primary': p.base0D,
    'sidebar-primary-foreground': p.base00,
    'sidebar-accent': p.base02,
    'sidebar-accent-foreground': p.base0D,
    'sidebar-hover': p.base02,
    'sidebar-hover-foreground': readableForeground(p.base02, [p.base00, p.base05, p.base07]),
    'sidebar-hover-muted-foreground': minimumContrastForeground(
      [p.base02],
      p.base04,
      MINIMUM_CONTRAST_RATIO.text,
    ),
    'sidebar-hover-destructive-foreground': minimumContrastForeground(
      [p.base02],
      p.base08,
      MINIMUM_CONTRAST_RATIO.graphical,
    ),
    'sidebar-selected': sidebarSelected,
    'sidebar-selected-foreground': readableForeground(sidebarSelected, [
      p.base00,
      p.base05,
      p.base07,
    ]),
    'sidebar-selected-muted-foreground': minimumContrastForeground(
      [sidebarSelected],
      p.base04,
      MINIMUM_CONTRAST_RATIO.text,
    ),
    'sidebar-selected-destructive-foreground': minimumContrastForeground(
      [sidebarSelected],
      p.base08,
      MINIMUM_CONTRAST_RATIO.graphical,
    ),
    'popover-current': sidebarSelected,
    'popover-current-highlight': popoverCurrentHighlight,
    'popover-current-foreground': minimumContrastForeground(
      popoverCurrentSurfaces,
      readableForeground(popoverCurrentHighlight, [p.base00, p.base05, p.base07]),
      MINIMUM_CONTRAST_RATIO.text,
    ),
    'popover-current-muted-foreground': minimumContrastForeground(
      popoverCurrentSurfaces,
      p.base04,
      MINIMUM_CONTRAST_RATIO.text,
    ),
    'sidebar-border': p.base02,
    'sidebar-ring': p.base0D,

    'syntax-keyword': p.base0E,
    'syntax-tag': p.base08,
    'syntax-attr': p.base0D,
    'syntax-string': p.base0B,
    'syntax-number': p.base09,
    'syntax-atom': p.base0C,
    'syntax-comment': p.base03,
    'syntax-func': p.base0D,
    'syntax-var': p.base08,
    'syntax-type': p.base0A,
    'syntax-operator': p.base05,
    'syntax-meta': p.base0F,
    'syntax-bg': p.base01,

    'link-color': minimumContrastForeground(
      documentTextSurfaces,
      p.base0D,
      MINIMUM_CONTRAST_RATIO.text,
    ),
    'broken-link-color': brokenLink,
    'lint-warning-color': p.base0A,
    'lint-error-color': p.base08,
    'diff-added': p.base0B,
    'diff-removed': p.base08,
    'diff-modified': p.base0D,

    'ok-editor-text': p.base05,
    'ok-codeblock-title-bg': codeblockTitle,
    'ok-codeblock-title-foreground': minimumContrastForeground(
      [codeblockTitle],
      p.base04,
      MINIMUM_CONTRAST_RATIO.text,
    ),
    'ok-comment-hue': commentHue(p.base00, p.base0D),
    'ok-find-match': findHighlight([EDITOR_FIND_TINT]),
    'ok-find-match-active': highlightBehindText(p.base00, p.base05, p.base0D, [
      EDITOR_FIND_ACTIVE_TINT,
    ]),
    'ok-viewer-find-match': findHighlight([
      VIEWER_FIND_TINT,
      1 - (1 - VIEWER_FIND_TINT) * (1 - VIEWER_FIND_ACTIVE_TINT),
    ]),
    'ok-unresolved-link': brokenLink,
    'ok-table-cell-selected': mixHex(p.base00, p.base0D, TABLE_SELECTION_TINT),
    'ok-table-resize-handle': p.base0D,
    'ok-diff-ins': p.base0B,
    'ok-diff-del': p.base08,
    'ok-diff-del-foreground': fadedForeground(
      p.base00,
      deletionTint,
      p.base08,
      DIFF_DELETION_OPACITY,
    ),
    'ok-agent-thread-text': p.base05,
    'ok-tree-muted': minimumContrastForeground(
      [p.base01],
      p.base03,
      MINIMUM_CONTRAST_RATIO.graphical,
    ),

    ...callouts,

    ...avatarTokens(scheme),
    ...ansiTokens(p),
  };
}

const ANSI_BY_SLOT = {
  black: 'base00',
  red: 'base08',
  green: 'base0B',
  yellow: 'base0A',
  blue: 'base0D',
  magenta: 'base0E',
  cyan: 'base0C',
  white: 'base05',
  brightBlack: 'base03',
  brightRed: 'base08',
  brightGreen: 'base0B',
  brightYellow: 'base0A',
  brightBlue: 'base0D',
  brightMagenta: 'base0E',
  brightCyan: 'base0C',
  brightWhite: 'base07',
} as const satisfies Record<string, Base16Slot>;

export type AnsiSlotName = keyof typeof ANSI_BY_SLOT;

const ANSI_SLOT_NAMES = Object.keys(ANSI_BY_SLOT) as AnsiSlotName[];

function ansiTokens(p: Base16Palette): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of ANSI_SLOT_NAMES) out[`ansi-${kebab(name)}`] = p[ANSI_BY_SLOT[name]];
  return out;
}

function kebab(name: string): string {
  return name.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase();
}

function yamlString(value: string): string {
  return JSON.stringify(value).replace(
    /[\u007f-\u009f\u2028\u2029\ufffe\uffff]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

export function base16ToYaml(scheme: Base16Scheme): string {
  const lines = [
    'system: "base16"',
    `name: ${yamlString(scheme.name)}`,
    ...(scheme.author ? [`author: ${yamlString(scheme.author)}`] : []),
    `variant: ${yamlString(scheme.variant)}`,
    'palette:',
    ...BASE16_SLOTS.map((slot) => `  ${slot}: ${yamlString(scheme.palette[slot])}`),
  ];
  return `${lines.join('\n')}\n`;
}

export type Base16ParseError =
  | { kind: 'unparseable'; line?: number }
  | { kind: 'not-a-scheme' }
  | { kind: 'missing-slots'; slots: Base16Slot[] }
  | { kind: 'bad-hex'; slots: Base16Slot[] };

export type Base16ParseResult =
  | { ok: true; scheme: Base16Scheme }
  | { ok: false; error: Base16ParseError };

export function parseBase16Scheme(text: string): Base16ParseResult {
  let raw: unknown;
  try {
    raw = parseYaml(text, { schema: 'failsafe' });
  } catch (error) {
    const linePos = (error as { linePos?: [{ line?: number }] })?.linePos;
    const line = typeof linePos?.[0]?.line === 'number' ? linePos[0].line : undefined;
    return { ok: false, error: { kind: 'unparseable', line } };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: { kind: 'not-a-scheme' } };
  }

  const doc = raw as Record<string, unknown>;
  const nested = doc.palette;
  const source: Record<string, unknown> =
    nested && typeof nested === 'object' && !Array.isArray(nested)
      ? (nested as Record<string, unknown>)
      : doc;

  const palette = {} as Base16Palette;
  const missing: Base16Slot[] = [];
  const badHex: Base16Slot[] = [];
  for (const slot of BASE16_SLOTS) {
    const value = source[slot] ?? source[slot.toLowerCase()];
    if (value === undefined || value === null) {
      missing.push(slot);
      continue;
    }
    const hex = normalizeHex(value);
    if (!hex) {
      badHex.push(slot);
      continue;
    }
    palette[slot] = hex;
  }
  if (missing.length) return { ok: false, error: { kind: 'missing-slots', slots: missing } };
  if (badHex.length) return { ok: false, error: { kind: 'bad-hex', slots: badHex } };
  if (
    (typeof doc.name === 'string' && !containsNonWhitespace(doc.name)) ||
    (typeof doc.author === 'string' && !containsNonWhitespace(doc.author))
  ) {
    return { ok: false, error: { kind: 'not-a-scheme' } };
  }

  return {
    ok: true,
    scheme: {
      name: typeof doc.name === 'string' ? doc.name : 'Imported',
      author: typeof doc.author === 'string' ? doc.author : undefined,
      variant: knownVariantOf({ variant: doc.variant, palette }),
      palette,
    },
  };
}

function normalizeHex(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  let s = value.trim();
  if (!s.startsWith('#')) s = `#${s}`;
  if (/^#[0-9a-fA-F]{3}$/.test(s)) {
    s = `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`;
  }
  return HEX_RE.test(s) ? s.toLowerCase() : null;
}

export function mixHex(a: string, b: string, t: number): string {
  const ca = isBase16Hex(a) ? a : '#000000';
  const cb = isBase16Hex(b) ? b : '#000000';
  const k = Math.min(1, Math.max(0, t));
  let out = '#';
  for (let i = 0; i < 3; i++) {
    const va = Number.parseInt(ca.slice(1 + i * 2, 3 + i * 2), 16);
    const vb = Number.parseInt(cb.slice(1 + i * 2, 3 + i * 2), 16);
    out += Math.round(va + (vb - va) * k)
      .toString(16)
      .padStart(2, '0');
  }
  return out;
}

export function relativeLuminance(hex: string): number {
  const h = isBase16Hex(hex) ? hex : '#000000';
  const channel = (i: number) => {
    const c = Number.parseInt(h.slice(1 + i * 2, 3 + i * 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(0) + 0.7152 * channel(1) + 0.0722 * channel(2);
}

function inferVariant(p: Base16Palette): 'dark' | 'light' {
  return relativeLuminance(p.base00) < relativeLuminance(p.base05) ? 'dark' : 'light';
}

export function knownVariantOf(scheme: {
  readonly variant: unknown;
  readonly palette: Base16Palette;
}): 'dark' | 'light' {
  return scheme.variant === 'light' || scheme.variant === 'dark'
    ? scheme.variant
    : inferVariant(scheme.palette);
}
