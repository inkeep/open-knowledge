export const OPENKNOWLEDGE_DIR = '.openknowledge';

export const RETIRED_HYPHENATED_CONFIG_DIR = '.open-knowledge';

export const RETIRED_CONFIG_DIR = '.ok';

export const RETIRED_SHADOW_STORE_DIR = '.openknowledge-retired-shadow-store';

export const RESERVED_CONFIG_SEGMENTS = [
  OPENKNOWLEDGE_DIR,
  RETIRED_HYPHENATED_CONFIG_DIR,
  RETIRED_CONFIG_DIR,
] as const;

const RESERVED_CONFIG_SEGMENT_SET: ReadonlySet<string> = new Set(RESERVED_CONFIG_SEGMENTS);

export function isReservedConfigSegment(segment: string): boolean {
  return RESERVED_CONFIG_SEGMENT_SET.has(segment.toLowerCase());
}

export const OPENKNOWLEDGE_BRAIN_MARKER = `${OPENKNOWLEDGE_DIR}/config.yml` as const;

export const LOCAL_DIR = 'local';

export const UPLOADS_DIRNAME = 'uploads';

export const WORKTREES_DIRNAME = 'worktrees';

export const RESERVED_DIRECTORIES_MESSAGE = `${OPENKNOWLEDGE_DIR}, .git and the retired ${RETIRED_HYPHENATED_CONFIG_DIR} and ${RETIRED_CONFIG_DIR} folders are reserved directories.`;

const HFS_IGNORABLE_CHARACTERS = /[\u200C-\u200F\u202A-\u202E\u206A-\u206F\uFEFF]/gu;

function foldOnce(name: string): string {
  return name
    .replace(HFS_IGNORABLE_CHARACTERS, '')
    .normalize('NFC')
    .toUpperCase()
    .toLowerCase()
    .normalize('NFC');
}

export function foldName(name: string): string {
  let folded = foldOnce(name);
  for (let round = 0; round < 4; round++) {
    const next = foldOnce(folded);
    if (next === folded) break;
    folded = next;
  }
  return folded.replace(/[. ]+$/u, (trailing, offset: number) => (offset === 0 ? trailing : ''));
}

export function foldPath(path: string): string {
  return path.split('/').map(foldName).join('/');
}

declare const resolvedNameBrand: unique symbol;

export type ResolvedName = string & { readonly [resolvedNameBrand]: true };

export function withoutStream(name: string): string {
  const stream = name.indexOf(':');
  return stream < 0 ? name : name.slice(0, stream);
}

export function foldNameAsResolved(name: string): ResolvedName {
  return foldName(withoutStream(name)) as ResolvedName;
}

export function isGitDirName(resolvedName: ResolvedName): boolean {
  return resolvedName === '.git' || /^git~\d+$/u.test(resolvedName);
}

const SHORT_NAME_PART = /^[a-z0-9_-]+$/u;

function shortStems(stem: string, prefix: boolean): readonly string[] {
  const hashed = `${stem.slice(0, 2)}[0-9a-f]{4}`;
  if (prefix) {
    const head = stem.slice(0, 6);
    return [`${head}[a-z0-9_-]{0,${6 - head.length}}`, hashed];
  }
  return stem.length <= 2 ? [`${stem}[0-9a-f]{4}`] : [stem.slice(0, 6), hashed];
}

export function shortNamePattern(
  longNames: Iterable<string>,
  {
    anyExtension = false,
    prefix = false,
  }: { readonly anyExtension?: boolean; readonly prefix?: boolean } = {},
): RegExp {
  const alternatives = new Set<string>();
  for (const name of longNames) {
    const basis = name.replace(/^\.+/u, '');
    const dot = basis.lastIndexOf('.');
    const stem = (dot < 0 ? basis : basis.slice(0, dot)).replaceAll('.', '');
    const extension = dot < 0 ? '' : basis.slice(dot + 1, dot + 4);
    if (!SHORT_NAME_PART.test(stem) || (extension !== '' && !SHORT_NAME_PART.test(extension))) {
      throw new Error(`cannot derive 8.3 short names for "${name}"`);
    }
    const tail = anyExtension ? '(?:\\.[^.]{1,3})?' : extension === '' ? '' : `\\.${extension}`;
    for (const short of shortStems(stem, prefix)) alternatives.add(`${short}~\\d+${tail}`);
  }
  return new RegExp(`^(?:${[...alternatives].join('|')})$`, 'u');
}

const RESOLVED_RESERVED_CONFIG_SEGMENTS: ReadonlySet<string> = new Set(
  RESERVED_CONFIG_SEGMENTS.map(foldName),
);

export function isReservedBrainStatePath(path: string): boolean {
  return path.split('/').some((segment) => {
    const resolved = foldNameAsResolved(segment);
    return RESOLVED_RESERVED_CONFIG_SEGMENTS.has(resolved) || isGitDirName(resolved);
  });
}

export const SAVED_THEMES_DIRNAME = 'themes';

export const OK_MACHINE_LOCAL_ROOT_FILES = [
  'principal.json',
  'state.json',
  'server.lock',
  'ui.lock',
  'sync-state.json',
  'conflicts.json',
  'last-spawn-error.log',
] as const;

export const OK_USER_HOME_AUTH_FILE = 'auth.yml';

export const OK_USER_HOME_SECRETS_FILE = 'secrets.yml';

export const OK_USER_HOME_CREDENTIAL_FILES = [
  OK_USER_HOME_AUTH_FILE,
  OK_USER_HOME_SECRETS_FILE,
] as const;

export const OK_MACHINE_LOCAL_ROOT_DIRS = [LOCAL_DIR, WORKTREES_DIRNAME, 'cache', 'tmp'] as const;
