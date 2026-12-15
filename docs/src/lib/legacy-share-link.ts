const TOKEN_V1 = 0x01;
const TOKEN_V2 = 0x02;
const V2_HEADER_BYTES = 3;
const MAX_TOKEN_CHARS = 3984;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const REPO_COMPONENT = /^[A-Za-z0-9._-]+$/;
const GITHUB_HOSTS = new Set(['github.com', 'www.github.com']);

export function isLegacySharePath(pathname: string): boolean {
  return pathname.startsWith('/d/');
}

export interface SharedGitHubFile {
  readonly name: string;
  readonly url: string;
}

export function sharedGitHubFileFromToken(token: string): SharedGitHubFile | null {
  const bytes = base64UrlBytes(token.split(/[?#]/, 1)[0] ?? '');
  if (!bytes) return null;

  const urlBytes =
    bytes[0] === TOKEN_V1
      ? bytes.subarray(1)
      : bytes[0] === TOKEN_V2
        ? bytes.subarray(V2_HEADER_BYTES)
        : null;
  if (!urlBytes || urlBytes.length === 0) return null;

  return gitHubFileFromUrl(new TextDecoder().decode(urlBytes));
}

function base64UrlBytes(input: string): Uint8Array | null {
  if (input.length > MAX_TOKEN_CHARS || input.length % 4 === 1 || !BASE64URL.test(input)) {
    return null;
  }
  const base64 = input.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '='));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function gitHubFileFromUrl(raw: string): SharedGitHubFile | null {
  if (!URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (
    url.protocol !== 'https:' ||
    !GITHUB_HOSTS.has(url.hostname) ||
    url.port !== '' ||
    url.username !== '' ||
    url.password !== ''
  ) {
    return null;
  }

  const segments = url.pathname.split('/').slice(1);
  const [owner, repo, kind, branch, ...target] = segments;
  if (
    !owner ||
    !repo ||
    !branch ||
    (kind !== 'blob' && kind !== 'tree') ||
    !REPO_COMPONENT.test(owner) ||
    !REPO_COMPONENT.test(repo) ||
    segments.some((segment) => segment.length === 0 || decodedSegment(segment) === null)
  ) {
    return null;
  }

  const lastTarget = target.at(-1);
  if (kind === 'blob' && !lastTarget) return null;

  url.hostname = 'github.com';
  url.search = '';
  url.hash = '';
  return { name: decodeURIComponent(lastTarget ?? repo), url: url.href };
}

function decodedSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}
