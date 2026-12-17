import { type DocumentPath, storedDocumentPath } from '../document-path.ts';
import type { OpenEnum } from '../public-api/response-enum.ts';
import { isReservedBrainStatePath, OPENKNOWLEDGE_DIR } from './openknowledge-dir.ts';

export const SYSTEM_DOC_NAME = '__system__';
export const CC1_CONTRACT_VERSION = 1;

export const MANAGED_ARTIFACT_PREFIX_SKILL = '__skill__/';
export const MANAGED_ARTIFACT_PREFIX_TEMPLATE = '__template__/';

export const MANAGED_ARTIFACT_PREFIX_EXTSKILL = '__extskill__/';

export const STORED_FILE_SESSION_PREFIX = '__file__/';

export function isStoredFileSessionName(name: string): boolean {
  return name.startsWith(STORED_FILE_SESSION_PREFIX);
}

export function storedFilePathOfSession(name: string): string | undefined {
  if (!isStoredFileSessionName(name)) return undefined;
  const path = name.slice(STORED_FILE_SESSION_PREFIX.length);
  return path.length === 0 ? undefined : path;
}

export const MANAGED_ARTIFACT_SCOPES = ['project', 'global'] as const;
export type ManagedArtifactScope = (typeof MANAGED_ARTIFACT_SCOPES)[number];

export const SKILL_SCOPE_NAMES = ['brain', 'global'] as const;
export type SkillScopeName = (typeof SKILL_SCOPE_NAMES)[number];

const MANAGED_ARTIFACT_SCOPE_OF_SKILL_SCOPE = {
  brain: 'project',
  global: 'global',
} as const satisfies Record<SkillScopeName, ManagedArtifactScope>;

function isSkillScopeName(name: string): name is SkillScopeName {
  return Object.hasOwn(MANAGED_ARTIFACT_SCOPE_OF_SKILL_SCOPE, name);
}

export function managedArtifactScopeOf(name: OpenEnum<SkillScopeName>): ManagedArtifactScope {
  return isSkillScopeName(name) ? MANAGED_ARTIFACT_SCOPE_OF_SKILL_SCOPE[name] : 'project';
}

export function skillScopeNameOf(scope: ManagedArtifactScope): SkillScopeName {
  return scope === 'project' ? 'brain' : scope;
}

export function isReservedForUserTree(name: string): boolean {
  return name === SYSTEM_DOC_NAME || isManagedArtifactRoom(name);
}

export function isManagedArtifactRoom(name: string): boolean {
  return (
    name.startsWith(MANAGED_ARTIFACT_PREFIX_SKILL) ||
    name.startsWith(MANAGED_ARTIFACT_PREFIX_TEMPLATE) ||
    name.startsWith(MANAGED_ARTIFACT_PREFIX_EXTSKILL)
  );
}

export function isReservedCatalogPath(path: string): boolean {
  return (
    isReservedForUserTree(path) ||
    path === STORED_FILE_SESSION_PREFIX.slice(0, -1) ||
    isStoredFileSessionName(path) ||
    isReservedBrainStatePath(path)
  );
}

const RESERVED_APP_FOLDERS = [
  STORED_FILE_SESSION_PREFIX,
  MANAGED_ARTIFACT_PREFIX_SKILL,
  MANAGED_ARTIFACT_PREFIX_TEMPLATE,
  MANAGED_ARTIFACT_PREFIX_EXTSKILL,
] as const;

type ReservedAppFolder = (typeof RESERVED_APP_FOLDERS)[number];

export function reservedAppFolderOf(path: string): ReservedAppFolder | undefined {
  return RESERVED_APP_FOLDERS.find((folder) => path.startsWith(folder));
}

export function externalSkillLivePath(name: string): string {
  return `${MANAGED_ARTIFACT_PREFIX_EXTSKILL}${name}`;
}

export function externalSkillFileLivePath(name: string, rel: string): string {
  return `${MANAGED_ARTIFACT_PREFIX_EXTSKILL}${name}/${rel}`;
}

export function isExternalSkillPath(name: string): boolean {
  return name.startsWith(MANAGED_ARTIFACT_PREFIX_EXTSKILL);
}

export function parseExternalSkillPath(name: string): { name: string; rel: string | null } | null {
  if (!name.startsWith(MANAGED_ARTIFACT_PREFIX_EXTSKILL)) return null;
  const rest = name.slice(MANAGED_ARTIFACT_PREFIX_EXTSKILL.length);
  const slash = rest.indexOf('/');
  const skillName = slash < 0 ? rest : rest.slice(0, slash);
  const rel = slash < 0 ? null : rest.slice(slash + 1);
  if (!/^[a-z0-9-]+$/.test(skillName)) return null;
  return { name: skillName, rel: rel && rel.length > 0 ? rel : null };
}

export const LEGACY_SKILL_STORE_ROOT = `${OPENKNOWLEDGE_DIR}/skills`;

const SKILL_ENTRY_FILE_NAME = 'SKILL.md';

const SKILL_ENTRY_FILE = 'SKILL\\.[mM][dD][xX]?';

export function brainSkillContentPath(name: string): DocumentPath {
  return storedDocumentPath(`${LEGACY_SKILL_STORE_ROOT}/${name}/${SKILL_ENTRY_FILE_NAME}`);
}

const SKILL_BUNDLE_SUBDIRS = ['references', 'scripts'] as const;

const PROJECT_SKILL_ROOT_RE = new RegExp(
  `^(\\.[A-Za-z0-9_-]+\\/skills)\\/[^/]+\\/(?:${SKILL_ENTRY_FILE}|references\\/.+)$`,
);

const PROJECT_SKILL_DIR_RE = new RegExp(
  `^(\\.[A-Za-z0-9_-]+\\/skills\\/[^/]+)\\/(?:${SKILL_ENTRY_FILE}|references\\/.+)$`,
);

export function resolveSkillSlashTarget(target: string, sourceDocumentPath: string): string | null {
  const trimmed = target.trim();
  if (!trimmed.startsWith('/')) return null;
  const name = trimmed.slice(1);
  if (name === '' || name.includes('/')) return null;

  const projectRoot = PROJECT_SKILL_ROOT_RE.exec(sourceDocumentPath);
  if (projectRoot) return `${projectRoot[1] as string}/${name}/${SKILL_ENTRY_FILE_NAME}`;

  const globalSkill = /^__skill__\/(global)\/[^/]+(?:\/references\/.+)?$/.exec(sourceDocumentPath);
  if (globalSkill) return skillLivePath('global', name);

  return null;
}

export function resolveSkillBundleWikiTarget(
  target: string,
  sourceDocumentPath: string,
): string | null {
  const skillDirMatch =
    PROJECT_SKILL_DIR_RE.exec(sourceDocumentPath) ??
    /^(__skill__\/global\/[^/]+)(?:\/references\/.+)?$/.exec(sourceDocumentPath) ??
    /^(__extskill__\/[^/]+)(?:\/.+)?$/.exec(sourceDocumentPath);
  if (!skillDirMatch) return null;
  const skillDir = skillDirMatch[1] as string;

  const segments = target
    .trim()
    .split('/')
    .filter((s) => s !== '' && s !== '.');
  const [first] = segments;
  if (!first || !(SKILL_BUNDLE_SUBDIRS as readonly string[]).includes(first)) return null;
  if (segments.includes('..')) return null;
  if (segments.length < 2) return null;
  return `${skillDir}/${segments.join('/')}`;
}

export type ParsedBrainSkillBundleDoc =
  | { name: string; kind: 'skill'; rel: null }
  | { name: string; kind: 'reference'; rel: string };

const PROJECT_SKILL_BUNDLE_DOC_RE = new RegExp(
  `^\\.[A-Za-z0-9_-]+\\/skills\\/([^/]+)\\/(?:(${SKILL_ENTRY_FILE})|references\\/(.+))$`,
);

export function parseBrainSkillBundleDoc(documentPath: string): ParsedBrainSkillBundleDoc | null {
  const match = PROJECT_SKILL_BUNDLE_DOC_RE.exec(documentPath);
  if (!match) return null;
  const name = match[1] as string;
  const rel = match[3];
  return rel === undefined ? { name, kind: 'skill', rel: null } : { name, kind: 'reference', rel };
}

export type ParsedGlobalSkillBundleDoc =
  | { name: string; kind: 'skill'; rel: null; host: string | null }
  | { name: string; kind: 'reference'; rel: string; host: string | null };

const GLOBAL_SKILL_BUNDLE_DOC_RE = /^__skill__\/global\/([^/]+)(?:\/(references\/.+))?$/;

export function parseGlobalSkillBundleDoc(documentPath: string): ParsedGlobalSkillBundleDoc | null {
  const match = GLOBAL_SKILL_BUNDLE_DOC_RE.exec(documentPath);
  if (!match) return null;
  const { name, host } = splitSkillHostQualifier(match[1] as string);
  const tail = match[2];
  if (tail === undefined) return { name, kind: 'skill', rel: null, host };
  return { name, kind: 'reference', rel: tail.slice('references/'.length), host };
}

export function skillLivePath(scope: ManagedArtifactScope, name: string, host?: string): string {
  return scope === 'project'
    ? brainSkillContentPath(name)
    : `${MANAGED_ARTIFACT_PREFIX_SKILL}${scope}/${name}${host ? `@${host}` : ''}`;
}

export function splitSkillHostQualifier(segment: string): { name: string; host: string | null } {
  const at = segment.indexOf('@');
  if (at < 0) return { name: segment, host: null };
  const host = segment.slice(at + 1);
  return { name: segment.slice(0, at), host: host === '' ? null : host };
}

export function skillFileLivePath(
  scope: ManagedArtifactScope,
  name: string,
  rel: string,
  host?: string,
): string {
  return scope === 'project'
    ? `${LEGACY_SKILL_STORE_ROOT}/${name}/${rel}`
    : `${MANAGED_ARTIFACT_PREFIX_SKILL}${scope}/${name}${host ? `@${host}` : ''}/${rel}`;
}

export type ParsedManagedArtifactName = {
  kind: 'skill';
  scope: ManagedArtifactScope;
  name: string;
  host: string | null;
  rel: string | null;
};

function decodeManagedSegments(encoded: string): string {
  if (encoded === '') return '';
  try {
    return encoded
      .split('/')
      .map((s) => decodeURIComponent(s))
      .join('/');
  } catch {
    return encoded;
  }
}

export function parseManagedArtifactName(name: string): ParsedManagedArtifactName | null {
  if (name.startsWith(MANAGED_ARTIFACT_PREFIX_SKILL)) {
    const rest = name.slice(MANAGED_ARTIFACT_PREFIX_SKILL.length);
    const slash = rest.indexOf('/');
    if (slash < 0) return null;
    const scope = rest.slice(0, slash);
    if (scope !== 'global' && scope !== 'project') return null;
    const encoded = rest.slice(slash + 1);
    if (!encoded) return null;
    const decoded = decodeManagedSegments(encoded);
    const nameEnd = decoded.indexOf('/');
    const segment = nameEnd < 0 ? decoded : decoded.slice(0, nameEnd);
    if (!segment) return null;
    const rel = nameEnd < 0 ? null : decoded.slice(nameEnd + 1);
    const { name: skillName, host } = splitSkillHostQualifier(segment);
    if (!skillName) return null;
    return { kind: 'skill', scope, name: skillName, host, rel };
  }
  return null;
}
