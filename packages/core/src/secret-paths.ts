import {
  foldName,
  foldNameAsResolved,
  shortNamePattern,
  withoutStream,
} from './constants/openknowledge-dir.ts';

export const SECRET_FILE_HEAD_BYTES = 4;

export type ReadFileHead = () => Uint8Array | undefined;

const SECRET_BEARING_DIRS: ReadonlySet<string> = new Set(
  ['.ssh', '.aws', '.gnupg', '.kube', '.docker'].map(foldName),
);

const SECRET_BASENAMES: ReadonlySet<string> = new Set(
  [
    'credentials',
    '.netrc',
    '.npmrc',
    '.pgpass',
    '.git-credentials',
    '.envrc',
    '.pypirc',
    '.yarnrc.yml',
    'kubeconfig',
    '.htpasswd',
  ].map(foldName),
);

const ENV_TEMPLATE_BASENAMES: ReadonlySet<string> = new Set(
  ['.env.example', '.env.sample', '.env.template'].map(foldName),
);

const SECRET_BASENAME_PREFIXES: readonly string[] = ['id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa'];

const SECRET_SUFFIXES: readonly string[] = [
  '.pem',
  '.p12',
  '.pfx',
  '.keystore',
  '.jks',
  '.ppk',
  '.tfvars',
  '.tfstate',
].map(foldName);

const SECRET_PATH_TAILS: readonly (readonly string[])[] = [['.config', 'gh', 'hosts.yml']].map(
  (tail) => tail.map(foldName),
);

const KEY_SUFFIX = '.key';

const ZIP_SIGNATURES: readonly (readonly number[])[] = [
  [0x50, 0x4b, 0x03, 0x04],
  [0x50, 0x4b, 0x05, 0x06],
  [0x50, 0x4b, 0x07, 0x08],
];

function isZipContainer(head: Uint8Array): boolean {
  return ZIP_SIGNATURES.some((signature) => signature.every((byte, index) => head[index] === byte));
}

function pathEndsWith(segments: readonly string[], tail: readonly string[]): boolean {
  if (segments.length < tail.length) return false;
  const offset = segments.length - tail.length;
  return tail.every((segment, index) => segments[offset + index] === segment);
}

function foldedSegments(relativePath: string): string[] {
  return relativePath.split('/').map(foldName);
}

function hasSecretBearingDir(segments: readonly string[]): boolean {
  return segments.some((segment) => SECRET_BEARING_DIRS.has(segment));
}

export function pathHasSecretBearingDirSegment(relativePath: string): boolean {
  return hasSecretBearingDir(foldedSegments(relativePath));
}

export function isSecretBearingFile(relativePath: string, readHead?: ReadFileHead): boolean {
  return isSecretBearingName(foldedSegments(relativePath), readHead);
}

function isSecretBearingName(segments: readonly string[], readHead?: ReadFileHead): boolean {
  const basename = segments.at(-1) ?? '';
  if (basename === '.env') return true;
  if (basename.startsWith('.env.') && !ENV_TEMPLATE_BASENAMES.has(basename)) return true;
  if (SECRET_BASENAMES.has(basename)) return true;
  if (SECRET_BASENAME_PREFIXES.some((prefix) => basename.startsWith(prefix))) return true;
  if (SECRET_SUFFIXES.some((suffix) => basename.endsWith(suffix))) return true;
  if (SECRET_PATH_TAILS.some((tail) => pathEndsWith(segments, tail))) return true;
  if (basename.endsWith(KEY_SUFFIX)) {
    const head = readHead?.();
    return head === undefined || !isZipContainer(head);
  }
  return false;
}

export function isSecretPath(relativePath: string, readHead?: ReadFileHead): boolean {
  const segments = foldedSegments(relativePath);
  return isSecretBearingName(segments, readHead) || hasSecretBearingDir(segments);
}

const SECRET_SHORT_NAME = shortNamePattern(
  [...SECRET_BEARING_DIRS, ...SECRET_BASENAMES, ...SECRET_SUFFIXES, KEY_SUFFIX],
  { anyExtension: true },
);

const SECRET_PREFIX_SHORT_NAME = shortNamePattern(['.env', ...SECRET_BASENAME_PREFIXES], {
  anyExtension: true,
  prefix: true,
});

const SECRET_SHORT_SUFFIX = new RegExp(
  `~\\d+\\.(?:${SECRET_SUFFIXES.filter((suffix) => suffix.length > 4)
    .map((suffix) => suffix.slice(1, 4))
    .join('|')})$`,
  'u',
);

const SECRET_PATH_TAIL_SHORT_NAMES = SECRET_PATH_TAILS.map(([head = '', ...rest]) => ({
  head: shortNamePattern([head]),
  rest,
}));

export function pathHasSecretShortName(relativePath: string): boolean {
  const segments = relativePath.split('/').map(foldNameAsResolved);
  return (
    segments.some(
      (segment) =>
        SECRET_SHORT_NAME.test(segment) ||
        SECRET_PREFIX_SHORT_NAME.test(segment) ||
        SECRET_SHORT_SUFFIX.test(segment),
    ) ||
    SECRET_PATH_TAIL_SHORT_NAMES.some(({ head, rest }) => {
      const at = segments.length - rest.length - 1;
      return at >= 0 && head.test(segments[at] ?? '') && pathEndsWith(segments, rest);
    })
  );
}

function streamHostPath(relativePath: string): string {
  return relativePath.split('/').map(withoutStream).join('/');
}

export function isSecretPathOrAlias(relativePath: string, readHead?: ReadFileHead): boolean {
  return (
    isSecretPath(relativePath, readHead) ||
    isSecretPath(streamHostPath(relativePath), readHead) ||
    pathHasSecretShortName(relativePath)
  );
}

const ZIP_LOCAL_FILE_HEAD = Uint8Array.of(0x50, 0x4b, 0x03, 0x04);

export function isSecretStoredFile(relativePath: string, zipContainer: boolean): boolean {
  return isSecretPath(relativePath, zipContainer ? () => ZIP_LOCAL_FILE_HEAD : undefined);
}

export function isSecretStoredFileOrAlias(relativePath: string, zipContainer: boolean): boolean {
  return isSecretPathOrAlias(relativePath, zipContainer ? () => ZIP_LOCAL_FILE_HEAD : undefined);
}

export function isProtectedUploadSource(path: string, head?: Uint8Array): boolean {
  const posix = path.replaceAll('\\', '/');
  return head === undefined
    ? isSecretStoredFileOrAlias(posix, true)
    : isSecretPathOrAlias(posix, () => head.subarray(0, SECRET_FILE_HEAD_BYTES));
}

function admittedOnlyAsZip(path: string): boolean {
  return isSecretPath(path) && !isSecretPath(path, () => ZIP_LOCAL_FILE_HEAD);
}

export function movesIntoSecretPath(fromPath: string, toPath: string): boolean {
  return isSecretPath(toPath, admittedOnlyAsZip(fromPath) ? () => ZIP_LOCAL_FILE_HEAD : undefined);
}
