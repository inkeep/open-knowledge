import { foldCase } from '../case-fold.ts';
import { ALL_EDITOR_IDS, EDITOR_PROJECT_SKILL_ROOT } from '../constants/editors.ts';
import {
  AGENTS_SKILLS_ROOT,
  hasReservedSkillNamePrefix,
  isOpenKnowledgeSkillRepo,
  isOpenKnowledgeWriteSkillName,
} from '../constants/skills.ts';
import { parseFrontmatterRecord } from '../frontmatter/record.ts';
import { readSnakeCaseEnumValue } from '../public-api/response-enum.ts';
import { parseSource } from './acquire/source-spec.ts';
import type { SkillHostId } from './dedup.ts';

export const SKILL_SERVE_MAX_FILES = 512;
export const SKILL_SERVE_MAX_BYTES = 16 * 1024 * 1024;
export const SKILL_COMPANION_TEXT_MAX_BYTES = 2 * 1024 * 1024;
export const BUNDLE_WALK_IGNORE: ReadonlySet<string> = new Set(['.git', 'node_modules']);
const MAX_NAME_LENGTH = 64;
const MAX_DESCRIPTION_LENGTH = 1024;
const MAX_COMPATIBILITY_LENGTH = 500;
export const AGENT_SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SKILL_URI_SCHEME = 'skill://';

export const SKILL_UNSERVABLE_REASONS = [
  'reserved_name',
  'name_missing',
  'description_missing',
  'name_invalid',
  'name_mismatch',
  'description_too_long',
  'license_invalid',
  'compatibility_invalid',
  'metadata_invalid',
  'allowed_tools_invalid',
  'binary_asset',
  'too_many_files',
  'too_large',
] as const;
export type SkillUnservableReason = (typeof SKILL_UNSERVABLE_REASONS)[number];

export function readSkillUnservableReason(value: unknown): SkillUnservableReason | undefined {
  return readSnakeCaseEnumValue(SKILL_UNSERVABLE_REASONS, value);
}

export interface ServedSkillRoot {
  readonly host: SkillHostId;
  readonly root: string;
}

export const SERVED_SKILL_ROOTS: readonly ServedSkillRoot[] = [
  { host: 'agents', root: AGENTS_SKILLS_ROOT },
  ...ALL_EDITOR_IDS.flatMap((host) => {
    const root = EDITOR_PROJECT_SKILL_ROOT[host];
    return root === null ? [] : [{ host, root }];
  }),
];

export interface SkillServabilityInput {
  readonly dirName: string;
  readonly skillMd: string;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly hasBinaryAsset: boolean;
}

export type SkillServability =
  | {
      readonly servable: true;
      readonly name: string;
      readonly description: string;
      readonly frontmatter: Readonly<Record<string, unknown>>;
    }
  | { readonly servable: false; readonly reason: SkillUnservableReason };

function nonBlankString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

export function isReservedSkillName(name: string): boolean {
  return hasReservedSkillNamePrefix(name);
}

export function isProtectedSkillName(name: string): boolean {
  return isReservedSkillName(name) && !isOpenKnowledgeWriteSkillName(name);
}

export function isReservedForSource(name: string, fetchedFrom: string | undefined): boolean {
  return (
    isReservedSkillName(name) &&
    !(
      isOpenKnowledgeWriteSkillName(name) &&
      fetchedFrom !== undefined &&
      clonesOpenKnowledgeSkills(fetchedFrom)
    )
  );
}

const GITHUB_URL_PREFIX = 'https://github.com/';

function clonesOpenKnowledgeSkills(source: string): boolean {
  const spec = parseSource(source);
  if (spec?.kind !== 'git') return false;
  const url = spec.url
    .toLowerCase()
    .replace(/\/+$/, '')
    .replace(/\.git$/, '');
  return (
    url.startsWith(GITHUB_URL_PREFIX) &&
    isOpenKnowledgeSkillRepo(url.slice(GITHUB_URL_PREFIX.length))
  );
}

export function isValidAgentSkillName(name: string): boolean {
  return name.length <= MAX_NAME_LENGTH && AGENT_SKILL_NAME_RE.test(name);
}

export function classifySkillServability(input: SkillServabilityInput): SkillServability {
  const frontmatter = parseFrontmatterRecord(input.skillMd) ?? {};
  const name = nonBlankString(frontmatter.name);
  const description = nonBlankString(frontmatter.description);
  const unservable = (reason: SkillUnservableReason): SkillServability => ({
    servable: false,
    reason,
  });
  if (name === null) return unservable('name_missing');
  if (description === null) return unservable('description_missing');
  if (!isValidAgentSkillName(name)) return unservable('name_invalid');
  if (name !== input.dirName) return unservable('name_mismatch');
  if (Array.from(description).length > MAX_DESCRIPTION_LENGTH) {
    return unservable('description_too_long');
  }
  if ('license' in frontmatter && nonBlankString(frontmatter.license) === null) {
    return unservable('license_invalid');
  }
  if ('compatibility' in frontmatter) {
    const compatibility = nonBlankString(frontmatter.compatibility);
    if (compatibility === null || Array.from(compatibility).length > MAX_COMPATIBILITY_LENGTH) {
      return unservable('compatibility_invalid');
    }
  }
  if ('metadata' in frontmatter) {
    const metadata = frontmatter.metadata;
    if (
      metadata === null ||
      typeof metadata !== 'object' ||
      Array.isArray(metadata) ||
      Object.getPrototypeOf(metadata) !== Object.prototype ||
      Object.values(metadata).some((value) => typeof value !== 'string')
    ) {
      return unservable('metadata_invalid');
    }
  }
  if ('allowed-tools' in frontmatter && nonBlankString(frontmatter['allowed-tools']) === null) {
    return unservable('allowed_tools_invalid');
  }
  if (input.fileCount > SKILL_SERVE_MAX_FILES) return unservable('too_many_files');
  if (input.totalBytes > SKILL_SERVE_MAX_BYTES) return unservable('too_large');
  return { servable: true, name, description, frontmatter };
}

export interface LocatedSkillPath {
  readonly host: SkillHostId;
  readonly root: string;
  readonly name: string;
  readonly rel: string;
}

export function locateServedSkillPath(path: string): LocatedSkillPath | null {
  for (const { host, root } of SERVED_SKILL_ROOTS) {
    if (!path.startsWith(`${root}/`)) continue;
    const [name, ...rest] = path.slice(root.length + 1).split('/');
    if (name === undefined || name === '' || rest.length === 0) return null;
    return { host, root, name, rel: rest.join('/') };
  }
  return null;
}

export function skillCompanionDocumentPaths(path: string): readonly string[] {
  const parts = path.split('/');
  if (
    path.includes('\\') ||
    path.includes('\0') ||
    parts.some((part) => part === '' || part === '.' || part === '..') ||
    foldCase(parts.at(-1) ?? '') === 'skill.md'
  )
    return [];
  return parts
    .slice(0, -1)
    .map((_, index) => `${parts.slice(0, index + 1).join('/')}/SKILL.md`)
    .reverse();
}

export interface LiveDocumentPaths<Id> {
  readonly resolvePath: (
    path: string,
  ) => { readonly ok: true; readonly id: Id } | { readonly ok: false };
  readonly pathForId: (id: Id) => string | undefined;
}

export function holdsDocumentAt<Id>(paths: LiveDocumentPaths<Id>, path: string): boolean {
  const resolved = paths.resolvePath(path);
  return resolved.ok && paths.pathForId(resolved.id) === path;
}

export function inLiveSkillFolder<Id>(paths: LiveDocumentPaths<Id>, path: string): boolean {
  return skillCompanionDocumentPaths(path).some((skillMd) => holdsDocumentAt(paths, skillMd));
}

export function buildSkillUri(brainId: string, path: string): string {
  return `${SKILL_URI_SCHEME}${brainId.toLowerCase()}/${path.split('/').map(encodeURIComponent).join('/')}`;
}

function decodeSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

export function parseSkillUri(
  uri: string,
  servingBrainId: string,
): { readonly projectId: string; readonly path: string } | null {
  if (!uri.startsWith(SKILL_URI_SCHEME)) return null;
  const [brainId, ...encoded] = uri.slice(SKILL_URI_SCHEME.length).split('/');
  if (brainId === undefined || brainId.toLowerCase() !== servingBrainId.toLowerCase()) {
    return null;
  }
  const segments: string[] = [];
  for (const raw of encoded) {
    const segment = decodeSegment(raw);
    if (segment === null || segment === '' || segment === '.' || segment === '..') return null;
    if (segment.includes('/')) return null;
    segments.push(segment);
  }
  const path = segments.join('/');
  if (locateServedSkillPath(path) === null) return null;
  return { projectId: brainId.toLowerCase(), path };
}

export async function skillFileDigest(text: string): Promise<string> {
  const hash = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  const hex = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0'));
  return `sha256:${hex.join('')}`;
}
