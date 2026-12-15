import type { Actor, User, WriterCredit } from '../public-api/schemas.ts';
import type { Identity } from '../types/identity';
import { randomUUID } from './random-uuid.ts';

export const FILE_SYSTEM_WRITER_ID = 'file-system';

export const GIT_UPSTREAM_WRITER_ID = 'git-upstream';

export const OK_GENERATOR_WRITER_ID = 'ok-generator';

export const SERVICE_WRITER_ID = 'openknowledge-service';

export const PRINCIPAL_UNATTRIBUTED_WRITER_ID = 'principal-unattributed';

export const PRINCIPAL_ANONYMOUS_WRITER_ID = 'principal-anonymous';

export const GIT_AUTHOR_WRITER_PREFIX = 'git-author-';

export function isAgentWriterId(id: string): boolean {
  return id.startsWith('agent-');
}

export const SYSTEM_WRITER_DISPLAY_NAMES = {
  fileSystem: 'File System',
  service: 'OpenKnowledge (service)',
} as const;

const SYSTEM_WRITER_IDS: ReadonlySet<string> = new Set([
  FILE_SYSTEM_WRITER_ID,
  PRINCIPAL_UNATTRIBUTED_WRITER_ID,
  PRINCIPAL_ANONYMOUS_WRITER_ID,
  SERVICE_WRITER_ID,
  OK_GENERATOR_WRITER_ID,
]);

export function isSystemWriterId(writerId: string): boolean {
  return writerId.startsWith(GIT_AUTHOR_WRITER_PREFIX) || SYSTEM_WRITER_IDS.has(writerId);
}

export const SERVICE_ACTOR_NAME = 'OpenKnowledge';

export const GENERIC_AGENT_NAME = 'Agent';

export interface AttributedWrite {
  readonly principalId: string;
  readonly actorClientId: string | null;
  readonly actorConnectionType: string | null;
  readonly actorSessionName: string | null;
}

export type StoredCredit =
  | { readonly kind: 'attributed'; readonly write: AttributedWrite }
  | { readonly kind: 'unknown' };

export interface CreditLookups {
  readonly personOf: (userId: string) => User | undefined;
  readonly clientNameOf?: (clientId: string) => string | undefined;
}

export const UNKNOWN_CREDIT: WriterCredit = { createdBy: null, actor: null };

function serviceCredit(): WriterCredit {
  return { createdBy: null, actor: { name: SERVICE_ACTOR_NAME } };
}

const DIRECT_CONNECTION_TYPES: ReadonlySet<string> = new Set(['browser', 'desktop', 'folder_sync']);

const AGENT_CONNECTION_TYPES: ReadonlySet<string> = new Set([
  'cloud_mcp',
  'hosted_mcp',
  'local_mcp',
  'desktop_acp_cli',
  'desktop_acp_mcp',
  'desktop_terminal_cli',
  'desktop_terminal_mcp',
]);

export function presentCredit(stored: StoredCredit, lookups: CreditLookups): WriterCredit {
  switch (stored.kind) {
    case 'attributed':
      return presentAttributedWrite(stored.write, lookups);
    case 'unknown':
      return UNKNOWN_CREDIT;
  }
}

function presentAttributedWrite(write: AttributedWrite, lookups: CreditLookups): WriterCredit {
  if (write.actorConnectionType === 'system' || write.principalId === SERVICE_WRITER_ID)
    return serviceCredit();
  return { createdBy: userOf(write.principalId, lookups), actor: actorOf(write, lookups) };
}

function actorOf(write: AttributedWrite, { clientNameOf }: CreditLookups): Actor | null {
  const type = write.actorConnectionType;
  if (type !== null && DIRECT_CONNECTION_TYPES.has(type)) return null;
  if (type !== null && AGENT_CONNECTION_TYPES.has(type)) {
    const clientName =
      write.actorClientId === null ? undefined : clientNameOf?.(write.actorClientId);
    return { name: write.actorSessionName ?? clientName ?? GENERIC_AGENT_NAME };
  }
  return write.actorSessionName === null ? null : { name: write.actorSessionName };
}

function userOf(userId: string, { personOf }: CreditLookups): User {
  return personOf(userId) ?? { userId, name: '', image: null, email: '' };
}

export interface GroupedWrite extends AttributedWrite {
  readonly actorSessionId: string | null;
}

const NO_PEOPLE: CreditLookups = { personOf: () => undefined };

export function writeGroupKey(write: GroupedWrite): string {
  const { createdBy, actor } = presentCredit({ kind: 'attributed', write }, NO_PEOPLE);
  const person = createdBy?.userId ?? null;
  return write.actorSessionId === null
    ? JSON.stringify([person, 'actor', actor?.name ?? null])
    : JSON.stringify([person, 'session', write.actorSessionId]);
}

export const AGENT_COLORS = [
  '#D97757',
  '#1B1912',
  '#F9F3E9',
  '#7A9DFF',
  '#8534F3',
  '#9663F0',
  '#727CF3',
] as const;

export const AGENT_ICON_COLORS: Record<string, string> = {
  claude: '#D97757',
  cursor: '#1B1912',
  windsurf: '#0B100F',
  openai: '#7A9DFF',
  github: '#8534F3',
  cline: '#9663F0',
  bot: '#727CF3',
};

export const AGENT_ICON_COLORS_DARK: Record<string, string> = {
  cursor: '#FFFFFF',
  windsurf: '#FFFFFF',
};

export const HUMAN_COLORS = [
  '#E5DDD1',
  '#EDDDAF',
  '#FFD2C7',
  '#F8D1E9',
  '#E4D6FF',
  '#C8E0FF',
  '#B7E7F7',
] as const;

export type HumanColor = (typeof HUMAN_COLORS)[number];

const HUMAN_CARET_COLORS = {
  '#E5DDD1': '#725936',
  '#EDDDAF': '#725B00',
  '#FFD2C7': '#8D4636',
  '#F8D1E9': '#82456F',
  '#E4D6FF': '#674F8D',
  '#C8E0FF': '#385E95',
  '#B7E7F7': '#006A84',
} as const satisfies Record<HumanColor, string>;

function isHumanColor(color: string): color is HumanColor {
  return Object.hasOwn(HUMAN_CARET_COLORS, color);
}

export function asHumanColor(color: string): HumanColor | undefined {
  const key = color.toUpperCase();
  return isHumanColor(key) ? key : undefined;
}

export function humanCaretColor(color: string): string {
  const human = asHumanColor(color);
  return human ? HUMAN_CARET_COLORS[human] : color;
}

export function colorFromSeed(seed: string, palette: readonly string[] = AGENT_COLORS): string {
  let hash = 0;
  for (const ch of seed) hash = ((hash << 5) - hash + ch.charCodeAt(0)) | 0;
  return palette[Math.abs(hash) % palette.length];
}

export function computeInitials(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return '?';

  const segments = trimmed.split(/[-\s]+/).filter(Boolean);
  if (!segments.length) return '?';

  if (segments.length >= 2) {
    return segments
      .slice(0, 2)
      .map((s) => s[0] ?? '')
      .join('')
      .toUpperCase();
  }

  const word = segments[0];
  const initials: string[] = [word[0]];
  for (let i = 1; i < word.length && initials.length < 2; i++) {
    const prev = word[i - 1];
    const curr = word[i];
    if (prev === prev.toLowerCase() && curr === curr.toUpperCase() && curr !== curr.toLowerCase()) {
      initials.push(curr);
    }
  }

  if (initials.length >= 2) {
    return initials.join('').toUpperCase();
  }

  return word.slice(0, 2).toUpperCase();
}

export function formatPresenceLabel(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return name;
  if (trimmed.includes(' ')) return trimmed;
  if (!/[-_]/.test(trimmed)) return trimmed;
  const segments = trimmed.split(/[-_]+/).filter(Boolean);
  if (!segments.length) return trimmed;
  return segments.map((seg) => seg.charAt(0).toUpperCase() + seg.slice(1).toLowerCase()).join(' ');
}

const ICON_MAP = {
  'claude-code': 'claude',
  'claude-ai': 'claude',
  'Anthropic/ClaudeAI': 'claude',
  'Anthropic/Toolbox': 'claude',
  Cursor: 'cursor',
  cursor: 'cursor',
  'cursor-vscode': 'cursor',
  cascade: 'windsurf',
  codex: 'openai',
  'codex-mcp-client': 'openai',
  copilot: 'github',
  cline: 'cline',
  'claude-acp': 'claude',
  'codex-acp': 'openai',
  'github-copilot-cli': 'github',
} as const satisfies Record<string, string>;

export type PresenceIcon = (typeof ICON_MAP)[keyof typeof ICON_MAP] | 'bot';

export function iconFromClientName(name?: string): PresenceIcon {
  if (!name) return 'bot';
  if (Object.hasOwn(ICON_MAP, name)) return ICON_MAP[name as keyof typeof ICON_MAP];
  if (name.startsWith('local-agent-mode-')) return 'claude';
  return 'bot';
}

const BRAND_NAME: Record<string, string> = {
  claude: 'Claude',
  cursor: 'Cursor',
  windsurf: 'Windsurf',
  openai: 'Codex',
  github: 'Copilot',
  cline: 'Cline',
};

export function displayNameFromClientName(name?: string): string {
  const trimmed = name?.trim();
  if (!trimmed) return 'Agent';
  return BRAND_NAME[iconFromClientName(trimmed)] ?? trimmed;
}

export function deriveIconColor(hex: string): string {
  const channels = [hex.slice(1, 3), hex.slice(3, 5), hex.slice(5, 7)].map(
    (channel) => parseInt(channel, 16) / 255,
  );
  const linear = channels.map((channel) =>
    channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
  );
  const luminance = 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
  return luminance > 0.179 ? '#1b1912' : '#ffffff';
}

const ADJECTIVES = [
  'Curious',
  'Brave',
  'Clever',
  'Swift',
  'Gentle',
  'Bright',
  'Wise',
  'Bold',
  'Calm',
  'Keen',
] as const;

const ANIMALS = [
  'Bird',
  'Cat',
  'Dog',
  'Fish',
  'Mouse',
  'Rabbit',
  'Shrimp',
  'Snail',
  'Squirrel',
  'Turtle',
] as const;

const LS_NAME_KEY = 'ok-user-name-v3';
const LS_COLOR_KEY = 'ok-user-color-v3';

function randomElement<T>(arr: readonly T[]): T {
  return arr[Math.floor(Math.random() * arr.length)];
}

export function generateRandomName(): string {
  return `${randomElement(ADJECTIVES)} ${randomElement(ANIMALS)}`;
}

export function generateRandomColor(): string {
  return randomElement(HUMAN_COLORS);
}

function safeLocalStorageGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeLocalStorageSet(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {}
}

export function getIdentity(): Identity {
  const params = new URLSearchParams(window.location.search);
  const coeditor = params.get('coeditor') || 'standalone';
  const tabId = randomUUID();

  let name = safeLocalStorageGet(LS_NAME_KEY);
  let color = safeLocalStorageGet(LS_COLOR_KEY);

  if (!name) {
    name = generateRandomName();
    safeLocalStorageSet(LS_NAME_KEY, name);
  }
  if (!color) {
    color = generateRandomColor();
    safeLocalStorageSet(LS_COLOR_KEY, color);
  }

  return { name, color, coeditor, tabId };
}
