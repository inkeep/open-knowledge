import { isLocalSkillSource, parseSkillsShCatalogSource } from '../source-fields.ts';
import { MalformedSkillSourceError } from './errors.ts';
import type { WellKnownSourceSpec } from './well-known-index.ts';

export { MalformedSkillSourceError };

export type SourceSpec =
  | { kind: 'local'; path: string }
  | { kind: 'git'; url: string; subpath?: string }
  | WellKnownSourceSpec;

export interface SkillsShSourceRef {
  owner: string;
  skill: string;
}

const GITHUB_SHORTHAND = /^(?:github\s+)?([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/(.+))?$/;

export const ALLOWED_GIT_TRANSPORTS: readonly RegExp[] = [
  /^https?:\/\//i,
  /^ssh:\/\//i,
  /^git:\/\//i,
  /^git@[^:]+:/,
];

export function isRegistryShorthandSource(raw: string): boolean {
  const source = raw.trim();
  return (
    !source.includes('://') && !source.startsWith('git@') && parseSource(source)?.kind === 'git'
  );
}

export function parseSource(raw: string): SourceSpec | null {
  const s = raw.trim();
  if (s === '') return null;
  if (s.startsWith('file://')) {
    const path = s.slice('file://'.length);
    return { kind: 'local', path: /^\/[A-Za-z]:[\\/]/.test(path) ? path.slice(1) : path };
  }
  if (isLocalSkillSource(s)) return { kind: 'local', path: s };
  if (s.startsWith('git@') || s.includes('://')) {
    if (!ALLOWED_GIT_TRANSPORTS.some((p) => p.test(s))) return null;
    return { kind: 'git', url: s };
  }
  const m = GITHUB_SHORTHAND.exec(s);
  if (m) {
    const [, owner, repo, subpath] = m;
    return { kind: 'git', url: `https://github.com/${owner}/${repo}.git`, subpath };
  }
  return null;
}

function decodedListingSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new MalformedSkillSourceError();
  }
}

export function parseSkillsShSource(raw: string): SkillsShSourceRef | null {
  const s = raw.trim();
  if (s === '') return null;

  const fromPath = (path: string): SkillsShSourceRef | null => {
    const parts = path.split('/').filter(Boolean).map(decodedListingSegment);
    if (parts.length !== 3) return null;
    const [first, middle, last] = parts;
    const owner = first === 'site' ? middle : first;
    const skill = last;
    return owner && skill ? { owner, skill } : null;
  };

  if (/^https?:\/\//i.test(s)) {
    const url = URL.parse(s);
    const host = url?.hostname.toLowerCase();
    if (url === null || (host !== 'skills.sh' && host !== 'www.skills.sh')) return null;
    return fromPath(url.pathname);
  }

  const prefixedPath = /^skills\.sh\/(.+)$/i.exec(s);
  if (prefixedPath) return fromPath(prefixedPath[1] ?? '');

  const prefixedHandle = /^skills\.sh\s+([\w.-]+)\/([\w.-]+)$/i.exec(s);
  if (prefixedHandle) {
    const [, owner, skill] = prefixedHandle;
    return owner && skill ? { owner, skill } : null;
  }

  return null;
}

export interface SkillsShWebsiteSource {
  readonly hostname: string;
  readonly skill?: string;
}

export function parseSkillsShWebsiteSource(rawSource: string): SkillsShWebsiteSource | null {
  const directSource = parseSkillsShCatalogSource(rawSource.trim());
  if (directSource?.kind === 'site') return { hostname: directSource.hostname };

  const ref = parseSkillsShSource(rawSource);
  if (!ref) return null;
  const pageSource = parseSkillsShCatalogSource(ref.owner);
  return pageSource?.kind === 'site' ? { hostname: pageSource.hostname, skill: ref.skill } : null;
}
