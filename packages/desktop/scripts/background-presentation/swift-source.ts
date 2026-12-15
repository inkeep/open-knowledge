import {
  AGENT_MARKS,
  BACKGROUND_COPY,
  BACKGROUND_COPY_TEMPLATES,
  type BackgroundCopyParam,
  GATEWAY_DISCOVERY_VERSION,
  type HostDownMode,
  hostDownMode,
  hostDownState,
  ICON_CLOSE_ASK,
  ICON_QUIT_ARGUMENT,
  ICON_QUIT_STAYED_SUFFIX,
  MENU_ICONS,
  MENU_SETTINGS_SECTIONS,
  MENU_STATE_NAMES,
  type MenuAction,
  type MenuHost,
  type MenuItem,
  type MenuLine,
  type MenuSeparator,
  type MenuState,
  menuAccessibilityLabel,
  menuGlyph,
  menuLayout,
  STATUS_GLYPH,
  STATUS_GLYPH_STATES,
  type StatusGlyphState,
} from '@inkeep/openknowledge-core/server';
import { SYNC_DOT_COLORS, SYNC_DOT_RING_OPACITY } from '@inkeep/openknowledge-core/sync-tone';
import { TOKEN_TOLERANCE_MS } from '@inkeep/openknowledge-server';
import { menuIconFiles } from '../../src/main/background/tray/icons/menu-icons.ts';

export const SWIFT_PRESENTATION_PATH =
  'menubar/Sources/OKMenuBarCore/Generated/SharedPresentation.swift';
export const SWIFT_AGENT_MARKS_PATH = 'menubar/Sources/OKMenuBarCore/Generated/AgentMarks.swift';

const SWIFT_TYPES: Record<BackgroundCopyParam, string> = { string: 'String', int: 'Int' };

const PRODUCT_TOKEN = '\u0001product\u0001';
const LOG_PATH_TOKEN = '\u0001logPath\u0001';

const swiftEscaped = (text: string): string =>
  text.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n');

const swiftString = (text: string): string => `"${swiftEscaped(text)}"`;

const swiftTemplate = (text: string): string =>
  swiftString(text).replace(/\{(\w+)\}/g, (_, name: string) => `\\(${name})`);

const swiftLabel = (text: string): string =>
  `"${text.split(PRODUCT_TOKEN).map(swiftEscaped).join('\\(product)')}"`;

const swiftCase = (raw: string): string =>
  raw.replace(/-(\w)/g, (_, letter: string) => letter.toUpperCase());

const swiftCaseDeclaration = (raw: string): string =>
  swiftCase(raw) === raw ? `  case ${raw}` : `  case ${swiftCase(raw)} = ${swiftString(raw)}`;

const SWIFT_COPY = [
  'quitTryAgain',
  'quitPostponed',
  'activeNow',
] as const satisfies readonly (keyof typeof BACKGROUND_COPY)[];

const SWIFT_COPY_TEMPLATES = [
  'quitFailedTitle',
  'minutesAgo',
  'hoursAgo',
  'daysAgo',
  'runsIn',
  'rowLine',
] as const satisfies readonly (keyof typeof BACKGROUND_COPY_TEMPLATES)[];

function copyEnum(): string[] {
  const constants = SWIFT_COPY.map(
    (name) => `  public static let ${name} = ${swiftString(BACKGROUND_COPY[name])}`,
  );
  const templates = SWIFT_COPY_TEMPLATES.flatMap((name) => {
    const template = BACKGROUND_COPY_TEMPLATES[name];
    const params = Object.entries(template.params as Record<string, BackgroundCopyParam>)
      .map(([param, type]) => `${param}: ${SWIFT_TYPES[type]}`)
      .join(', ');
    return [
      '',
      `  public static func ${name}(${params}) -> String {`,
      `    ${swiftTemplate(template.text)}`,
      '  }',
    ];
  });
  return ['public enum SharedCopy {', ...constants, ...templates, '}'];
}

const SWIFT_GLYPH_CASES: Readonly<Record<StatusGlyphState, string>> = {
  none: 'clear',
  gray: 'gray',
  green: 'green',
  red: 'red',
};

const swiftGlyphCase = (state: StatusGlyphState): string => SWIFT_GLYPH_CASES[state];

const swiftCircle = (cx: number, cy: number, r: number): string =>
  `CGRect(x: ${cx - r}, y: ${cy - r}, width: ${r * 2}, height: ${r * 2})`;

function glyphEnum(): string[] {
  const { cx, cy, r } = STATUS_GLYPH.cutout;
  return [
    'public enum StatusGlyphState: String, CaseIterable {',
    ...STATUS_GLYPH_STATES.map((state) =>
      swiftGlyphCase(state) === state
        ? `  case ${state}`
        : `  case ${swiftGlyphCase(state)} = ${swiftString(state)}`,
    ),
    '}',
    '',
    'public enum SharedGlyph {',
    `  public static let size: CGFloat = ${STATUS_GLYPH.size}`,
    `  public static let bubble = ${swiftString(STATUS_GLYPH.bubble)}`,
    `  public static let chevron = ${swiftString(STATUS_GLYPH.chevron)}`,
    `  public static let cutout = ${swiftCircle(cx, cy, r)}`,
    `  public static let dot = ${swiftCircle(cx, cy, STATUS_GLYPH.dotRadius)}`,
    `  public static let ring = ${swiftCircle(cx, cy, STATUS_GLYPH.ring.r)}`,
    `  public static let ringWidth: CGFloat = ${STATUS_GLYPH.ring.width}`,
    `  public static let ringOpacity: CGFloat = ${SYNC_DOT_RING_OPACITY}`,
    '',
    '  public static func dotColor(_ state: StatusGlyphState) -> UInt32? {',
    '    switch state {',
    ...STATUS_GLYPH_STATES.map(
      (state) =>
        `    case .${swiftGlyphCase(state)}: return ${state === 'none' ? 'nil' : `0x${SYNC_DOT_COLORS[state].slice(1)}`}`,
    ),
    '    }',
    '  }',
    '}',
  ];
}

const MENU_STATES = Object.keys(MENU_STATE_NAMES) as MenuState[];

const HOST_DOWN_FACTS = ([null, 'kept-stopping', 'never-started'] as const).flatMap((launchLimit) =>
  (['none', 'version-mismatch', 'unverified'] as const).map((owner) => ({
    launchLimit,
    owner,
  })),
);

export const HOST_DOWN_MODES: readonly HostDownMode[] = [
  ...new Set(HOST_DOWN_FACTS.map(hostDownMode)),
];

export const HOST_DOWN_TRUTH_TABLE = HOST_DOWN_FACTS.map((facts) => ({
  ...facts,
  mode: hostDownMode(facts),
}));

function swiftAction(action: MenuAction): string {
  switch (action.kind) {
    case 'open-link':
      return `.openLink(${swiftString(action.link)})`;
    case 'open-app':
      return '.openApp';
    case 'open-settings':
      return `.openSettings(.${swiftCase(action.section)})`;
    case 'try-again':
      return '.tryAgain';
    case 'sign-in':
      return '.signIn';
    case 'show-log':
      return '.showLog';
    case 'report-problem':
      return '.reportProblem';
    case 'reopen-client':
      return '.reopenClient';
    case 'copy':
      return `.copy(${swiftString(action.text)})`;
    case 'quit':
      return '.quit';
  }
}

function lineItem(item: MenuItem): MenuSeparator | MenuLine {
  if (item.kind === 'heading' || item.kind === 'project' || item.kind === 'agent')
    throw new Error(`a generated menu gained a ${item.kind} row, which only the host lays out`);
  return item;
}

function swiftItem(item: MenuSeparator | MenuLine): string {
  if (item.kind === 'separator') return 'MenuLayoutItem.separator';
  const args = [`.${item.kind}`, swiftLabel(item.label), `enabled: ${item.enabled}`];
  if (item.action !== null) args.push(`action: ${swiftAction(item.action)}`);
  if (item.submenu !== null) args.push(`submenu: .${item.submenu}`);
  if (item.icon !== null) args.push(`icon: .${swiftCase(item.icon)}`);
  if (item.tone !== null) args.push(`tone: .${item.tone}`);
  return `MenuLayoutItem(${args.join(', ')})`;
}

const swiftReturn = (items: readonly string[], indent: string): string[] => [
  `${indent}return [`,
  ...items.map((item) => `${indent}  ${item},`),
  `${indent}]`,
];

const darwinItems = (host: MenuHost) =>
  menuLayout(host, {
    product: PRODUCT_TOKEN,
    platform: 'darwin',
    logPath: LOG_PATH_TOKEN,
    now: 0,
  }).items.map(lineItem);

function hostDownCase(mode: HostDownMode): string[] {
  return [
    `    case .${swiftCase(mode)}:`,
    ...swiftReturn(darwinItems({ kind: 'down', mode }).map(swiftItem), '      '),
  ];
}

function layoutEnums(): string[] {
  return [
    'public enum MenuState: String, CaseIterable {',
    ...MENU_STATES.map(swiftCaseDeclaration),
    '',
    '  public var glyph: StatusGlyphState {',
    '    switch self {',
    ...MENU_STATES.map(
      (state) => `    case .${swiftCase(state)}: return .${swiftGlyphCase(menuGlyph(state))}`,
    ),
    '    }',
    '  }',
    '',
    '  public func accessibilityLabel(product: String) -> String {',
    '    switch self {',
    ...MENU_STATES.map(
      (state) =>
        `    case .${swiftCase(state)}: return ${swiftLabel(menuAccessibilityLabel(state, PRODUCT_TOKEN))}`,
    ),
    '    }',
    '  }',
    '}',
    '',
    'public enum MenuIcon: String, CaseIterable {',
    ...MENU_ICONS.map(swiftCaseDeclaration),
    '}',
    '',
    'public enum MenuSettingsSection: String, CaseIterable {',
    ...MENU_SETTINGS_SECTIONS.map(swiftCaseDeclaration),
    '}',
    '',
    'public enum HostDownMode: String, CaseIterable {',
    ...HOST_DOWN_MODES.map(swiftCaseDeclaration),
    '',
    '  public var state: MenuState {',
    '    switch self {',
    ...HOST_DOWN_MODES.map(
      (mode) => `    case .${swiftCase(mode)}: return .${swiftCase(hostDownState(mode))}`,
    ),
    '    }',
    '  }',
    '}',
    '',
    'public enum SharedLayout {',
    '  public static func hostDown(',
    '    _ mode: HostDownMode, product: String',
    '  ) -> [MenuLayoutItem] {',
    '    switch mode {',
    ...HOST_DOWN_MODES.flatMap(hostDownCase),
    '    }',
    '  }',
    '}',
  ];
}

function hostEnum(): string[] {
  return [
    'public enum SharedHost {',
    `  public static let discoveryVersion = ${GATEWAY_DISCOVERY_VERSION}`,
    `  public static let processStartToleranceMs = ${TOKEN_TOLERANCE_MS}`,
    `  public static let iconQuitArgument = ${swiftString(ICON_QUIT_ARGUMENT)}`,
    `  public static let iconQuitStayedSuffix = ${swiftString(ICON_QUIT_STAYED_SUFFIX)}`,
    `  public static let iconCloseAsk = ${swiftString(ICON_CLOSE_ASK)}`,
    '}',
  ];
}

export function renderSwiftPresentation(): string {
  const source = [
    'import CoreGraphics',
    '',
    ...copyEnum(),
    '',
    ...glyphEnum(),
    '',
    ...layoutEnums(),
    '',
    ...hostEnum(),
    '',
  ].join('\n');
  if (source.includes('\u0001'))
    throw new Error('a menu layout placeholder reached the Swift source unsubstituted');
  return source;
}

export function renderAgentMarksSwift(menuIconPng: (file: string) => Buffer): string {
  const cases = [
    ...AGENT_MARKS.map((mark) => `agent-${mark}` as const),
    'folder-pause' as const,
  ].map((icon) => {
    const { retina } = menuIconFiles(icon, false);
    if (retina === null) throw new Error(`the ${icon} menu icon has no 2x image`);
    return `    case "${icon}": return "${menuIconPng(retina).toString('base64')}"`;
  });
  return [
    'import Foundation',
    '',
    'public enum SharedAgentMarks {',
    '  public static func png(_ icon: String) -> Data? {',
    '    guard let encoded = base64(icon) else { return nil }',
    '    return Data(base64Encoded: encoded)',
    '  }',
    '',
    '  static func base64(_ icon: String) -> String? {',
    '    switch icon {',
    ...cases,
    '    default: return nil',
    '    }',
    '  }',
    '}',
    '',
  ].join('\n');
}
