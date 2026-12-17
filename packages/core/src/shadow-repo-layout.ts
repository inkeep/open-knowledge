import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fnv1aDigest } from './bridge/hash-util.ts';
import { discoverGitRepository, isMissing } from './git-repository.ts';
import { isPrincipalWriterId } from './principal-id.ts';
import {
  FILE_SYSTEM_WRITER_ID,
  GIT_AUTHOR_WRITER_PREFIX,
  GIT_UPSTREAM_WRITER_ID,
  OK_GENERATOR_WRITER_ID,
  SERVICE_WRITER_ID,
} from './utils/identity.ts';

export {
  COMMIT_SUBJECT_MAX_LEN,
  composeCommitSubject,
  formatRenameSubject,
} from './commit-subject.ts';

/** Writer-ID taxonomy (precedent #classified-writer-ids). */
export type WriterClassification =
  | 'agent'
  | 'principal'
  | 'classified-git-author'
  | 'classified-file-system'
  | 'classified-git-upstream'
  | 'classified-openknowledge-service'
  | 'classified-ok-generator'
  | 'unknown';

export {
  GIT_AUTHOR_WRITER_PREFIX,
  GIT_UPSTREAM_WRITER_ID,
  OK_GENERATOR_WRITER_ID,
  SERVICE_WRITER_ID,
};

export function gitAuthorWriterId(email: string): string {
  return `${GIT_AUTHOR_WRITER_PREFIX}${fnv1aDigest(email.trim().toLowerCase())}`;
}

export interface ParsedWriter {
  id: string;
  classification: WriterClassification;
  isAgent: boolean | null;
}

const WRITER_ID_RE =
  /^(agent-[^/]+|git-author-[^/]+|file-system|git-upstream|openknowledge-service|ok-generator)$/;

export type ResolvedGitDir =
  | {
      kind: 'directory';
      path: string;
      projectSubPath: string;
    }
  | {
      kind: 'linked';
      path: string;
      gitPath: string;
      projectSubPath: string;
    }
  | { kind: 'absent' }
  | { kind: 'malformed-pointer'; gitPath: string; target: string; cause?: unknown }
  | { kind: 'inaccessible'; gitPath: string; cause: unknown };

export function resolveGitDirDetailed(brainRoot: string): ResolvedGitDir {
  const result = discoverGitRepository(brainRoot);
  if (result.kind !== 'repository') return result;

  const { repository } = result;
  if (repository.kind === 'directory') {
    return {
      kind: 'directory',
      path: repository.gitDir,
      projectSubPath: repository.projectSubPath,
    };
  }
  return {
    kind: 'linked',
    path: repository.gitDir,
    gitPath: repository.gitPath,
    projectSubPath: repository.projectSubPath,
  };
}

export function resolveGitDir(brainRoot: string): string | null {
  const result = resolveGitDirDetailed(brainRoot);
  if (result.kind === 'directory' || result.kind === 'linked') return result.path;
  return null;
}

export function resolveShadowDir(brainRoot: string): string {
  const result = resolveGitDirDetailed(brainRoot);
  switch (result.kind) {
    case 'directory':
      return resolve(result.path, shadowSubdirName(result.path, result.projectSubPath));
    case 'linked':
      if (!existsSync(result.path)) {
        throw new MalformedGitPointerError(result.gitPath, result.path);
      }
      return resolve(result.path, shadowSubdirName(result.path, result.projectSubPath));
    case 'malformed-pointer':
      throw new MalformedGitPointerError(result.gitPath, result.target, { cause: result.cause });
    case 'inaccessible':
      throw new GitDirAccessError(result.gitPath, { cause: result.cause });
    case 'absent':
      return resolve(brainRoot, '.git/ok');
  }
}

function shadowSubdirName(gitDir: string, brainSubPath: string): string {
  if (brainSubPath === '') return 'ok';
  const hashed = `ok-${hashedShadowSlug(brainSubPath)}`;
  if (existsSync(resolve(gitDir, hashed))) return hashed;
  const legacy = `ok-${legacyShadowSlug(brainSubPath)}`;
  switch (shadowOwner(resolve(gitDir, legacy), brainSubPath)) {
    case 'ours':
    case 'unrecorded':
      return legacy;
    case 'theirs':
      return hashed;
    case 'absent':
      return SAFE_SHADOW_SLUG_RE.test(flattenSubPath(brainSubPath)) ? legacy : hashed;
  }
}

const SAFE_SHADOW_SLUG_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;
const SHADOW_SLUG_MAX = 64;
const SHADOW_DIGEST_LEN = 12;

function flattenSubPath(rel: string): string {
  return rel.split(sep).join('-').replace(/\/+/g, '-');
}

function sanitizeShadowSlug(flat: string): string {
  return flat.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_');
}

function legacyShadowSlug(rel: string): string {
  const sanitized = sanitizeShadowSlug(flattenSubPath(rel));
  if (sanitized.length <= SHADOW_SLUG_MAX) return sanitized || 'sub';
  const hash = djb2(rel).toString(16).padStart(8, '0');
  return `${sanitized.slice(0, SHADOW_SLUG_MAX - 9)}-${hash}`;
}

function hashedShadowSlug(rel: string): string {
  const canonical = canonicalSubPath(rel);
  const digest = createHash('sha256').update(canonical).digest('hex').slice(0, SHADOW_DIGEST_LEN);
  const readable = sanitizeShadowSlug(canonical.split('/').join('-')).slice(
    0,
    SHADOW_SLUG_MAX - SHADOW_DIGEST_LEN - 1,
  );
  return `${readable || 'sub'}-${digest}`;
}

function canonicalSubPath(rel: string): string {
  return rel.normalize('NFC').split(sep).join('/').replace(/\/+/g, '/');
}

const CASE_INSENSITIVE_PATHS = process.platform === 'darwin' || process.platform === 'win32';

function comparablePath(p: string): string {
  const s = p.normalize('NFC').replace(/\\/g, '/').replace(/\/+$/, '');
  return CASE_INSENSITIVE_PATHS ? s.toLowerCase() : s;
}

function shadowOwner(
  shadowDir: string,
  brainSubPath: string,
): 'ours' | 'theirs' | 'unrecorded' | 'absent' {
  let config: string;
  try {
    config = readFileSync(resolve(shadowDir, 'config'), 'utf-8');
  } catch (cause) {
    return isMissing(cause) ? 'absent' : 'unrecorded';
  }
  const worktree = readCoreWorktree(config);
  if (worktree === null || worktree === '') return 'unrecorded';
  const owner = comparablePath(worktree);
  const sub = comparablePath(canonicalSubPath(brainSubPath));
  return owner === sub || owner.endsWith(`/${sub}`) ? 'ours' : 'theirs';
}

function readCoreWorktree(config: string): string | null {
  let inCore = false;
  let worktree: string | null = null;
  for (const rawLine of config.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith('[')) {
      inCore = /^\[\s*core\s*\]/i.test(line);
      continue;
    }
    if (!inCore) continue;
    const match = /^worktree\s*=(.*)$/i.exec(line);
    if (match) worktree = parseGitConfigValue(match[1] ?? '');
  }
  return worktree;
}

function parseGitConfigValue(raw: string): string {
  let out = '';
  let pendingSpace = '';
  let quoted = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === '\\') {
      const next = raw[++i];
      out +=
        pendingSpace +
        (next === 'n' ? '\n' : next === 't' ? '\t' : next === 'b' ? '\b' : (next ?? ''));
      pendingSpace = '';
    } else if (c === '"') {
      quoted = !quoted;
      out += pendingSpace;
      pendingSpace = '';
    } else if (!quoted && (c === ';' || c === '#')) {
      break;
    } else if (!quoted && (c === ' ' || c === '\t')) {
      if (out.length > 0) pendingSpace += c;
    } else {
      out += pendingSpace + c;
      pendingSpace = '';
    }
  }
  return out;
}

function djb2(s: string): number {
  let h = 5381;
  for (let i = 0; i < s.length; i++) {
    h = (h * 33 + s.charCodeAt(i)) >>> 0;
  }
  return h;
}

export class MalformedGitPointerError extends Error {
  readonly gitPointerPath: string;
  readonly resolvedTarget: string;
  constructor(gitPointerPath: string, resolvedTarget: string, options?: { cause?: unknown }) {
    const targetClause = resolvedTarget
      ? `references a missing or unreadable gitdir at ${resolvedTarget}`
      : 'is unreadable or has no valid gitdir: pointer';
    super(
      `\`.git\` pointer at ${gitPointerPath} ${targetClause}. Run \`git worktree prune\` from the source repo and try again.`,
      options,
    );
    this.name = 'MalformedGitPointerError';
    this.gitPointerPath = gitPointerPath;
    this.resolvedTarget = resolvedTarget;
  }
}

export class GitDirAccessError extends Error {
  readonly gitPath: string;
  constructor(gitPath: string, options?: { cause?: unknown }) {
    const codeClause =
      options?.cause !== undefined &&
      options.cause !== null &&
      typeof options.cause === 'object' &&
      'code' in options.cause &&
      typeof (options.cause as { code: unknown }).code === 'string'
        ? ` (${(options.cause as { code: string }).code})`
        : '';
    super(
      `Cannot access \`.git\` at ${gitPath}${codeClause}. Check filesystem permissions and that the volume is mounted.`,
      options,
    );
    this.name = 'GitDirAccessError';
    this.gitPath = gitPath;
  }
}

export function getShadowRepoPath(brainRoot: string): string | null {
  let path: string;
  try {
    path = resolveShadowDir(brainRoot);
  } catch (err) {
    if (err instanceof MalformedGitPointerError) return null;
    if (err instanceof GitDirAccessError) return null;
    throw err;
  }
  return existsSync(resolve(path, 'HEAD')) ? path : null;
}

export function getWipRefPattern(branch: string): string {
  return `refs/wip/${branch}/`;
}

export function getCheckpointRefPattern(branch: string): string {
  return `refs/checkpoints/${branch}/`;
}

export interface ShadowContributor {
  v?: number;
  id: string;
  name: string;
  colorSeed?: string;
  docs: string[];
  summaries?: string[];
}

const OK_CONTRIBUTORS_PREFIX = 'ok-contributors: ';

export function parseContributors(body: string): ShadowContributor[] {
  if (!body) return [];
  const contributors: ShadowContributor[] = [];
  for (const line of body.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith(OK_CONTRIBUTORS_PREFIX)) continue;
    try {
      const parsed = JSON.parse(trimmed.slice(OK_CONTRIBUTORS_PREFIX.length)) as unknown;
      if (
        parsed !== null &&
        typeof parsed === 'object' &&
        'id' in parsed &&
        typeof (parsed as Record<string, unknown>).id === 'string' &&
        'name' in parsed &&
        typeof (parsed as Record<string, unknown>).name === 'string' &&
        'docs' in parsed &&
        Array.isArray((parsed as Record<string, unknown>).docs) &&
        ((parsed as Record<string, unknown>).docs as unknown[]).every(
          (d) => typeof d === 'string',
        ) &&
        (!('colorSeed' in parsed) ||
          typeof (parsed as Record<string, unknown>).colorSeed === 'string')
      ) {
        const raw = parsed as Record<string, unknown>;
        if ('summaries' in raw) {
          const s = raw.summaries;
          if (!Array.isArray(s) || !s.every((x) => typeof x === 'string')) {
            delete raw.summaries;
          }
        }
        contributors.push(parsed as ShadowContributor);
      }
    } catch {}
  }
  return contributors;
}

export interface OkActorEntry {
  v: 1;
  writer_id: string;
  principal: string | null;
  agent_session: string | null;
  agent_type: string | null;
  client_name: string | null;
  client_version: string | null;
  label: string | null;
  display_name: string;
  color_seed: string;
  docs: string[];
  summaries?: string[];
  previous_paths?: Array<{ from: string; to: string }>;
}

const OK_ACTOR_PREFIX = 'ok-actor: ';

export function formatOkActor(entry: OkActorEntry): string {
  const { summaries, previous_paths, ...rest } = entry;
  const payload: Record<string, unknown> = { ...rest };
  if (summaries && summaries.length > 0) payload.summaries = summaries;
  if (previous_paths && previous_paths.length > 0) payload.previous_paths = previous_paths;
  return `${OK_ACTOR_PREFIX}${JSON.stringify(payload)}`;
}

function parseOkActorObject(obj: Record<string, unknown>): OkActorEntry | null {
  if (obj.v !== 1) return null;
  if (!('display_name' in obj) || typeof obj.display_name !== 'string') return null;
  if (!('docs' in obj) || !Array.isArray(obj.docs)) return null;
  const principal = typeof obj.principal === 'string' ? obj.principal : null;
  const agent_session = typeof obj.agent_session === 'string' ? obj.agent_session : null;
  let writer_id: string;
  if (typeof obj.writer_id === 'string' && obj.writer_id.length > 0) {
    writer_id = obj.writer_id;
  } else if (agent_session) {
    writer_id = `agent-${agent_session}`;
  } else if (principal) {
    writer_id = principal;
  } else {
    switch (obj.display_name) {
      case 'File System':
        writer_id = FILE_SYSTEM_WRITER_ID;
        break;
      case 'Git (upstream)':
        writer_id = GIT_UPSTREAM_WRITER_ID;
        break;
      default:
        writer_id = SERVICE_WRITER_ID;
    }
  }
  const summaries =
    'summaries' in obj && Array.isArray(obj.summaries)
      ? (obj.summaries as unknown[]).every((s) => typeof s === 'string')
        ? (obj.summaries as string[])
        : undefined
      : undefined;
  const previous_paths = parsePreviousPaths(obj);
  return {
    v: 1,
    writer_id,
    principal,
    agent_session,
    agent_type: typeof obj.agent_type === 'string' ? obj.agent_type : null,
    client_name: typeof obj.client_name === 'string' ? obj.client_name : null,
    client_version: typeof obj.client_version === 'string' ? obj.client_version : null,
    label: typeof obj.label === 'string' ? obj.label : null,
    display_name: obj.display_name,
    color_seed: typeof obj.color_seed === 'string' ? obj.color_seed : 'unknown',
    docs: (obj.docs as unknown[]).filter((d): d is string => typeof d === 'string'),
    ...(summaries && summaries.length > 0 ? { summaries } : {}),
    ...(previous_paths && previous_paths.length > 0 ? { previous_paths } : {}),
  };
}

function parsePreviousPaths(
  obj: Record<string, unknown>,
): Array<{ from: string; to: string }> | undefined {
  if (!('previous_paths' in obj)) return undefined;
  if (!Array.isArray(obj.previous_paths)) return undefined;
  const out: Array<{ from: string; to: string }> = [];
  for (const raw of obj.previous_paths as unknown[]) {
    if (raw === null || typeof raw !== 'object') continue;
    const candidate = raw as Record<string, unknown>;
    if (typeof candidate.from !== 'string' || typeof candidate.to !== 'string') continue;
    out.push({ from: candidate.from, to: candidate.to });
  }
  return out;
}

export function parseOkActor(body: string): OkActorEntry | null {
  if (!body) return null;
  for (const line of body.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith(OK_ACTOR_PREFIX)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed.slice(OK_ACTOR_PREFIX.length));
    } catch {
      return null;
    }
    if (parsed === null || typeof parsed !== 'object') return null;
    return parseOkActorObject(parsed as Record<string, unknown>);
  }
  return null;
}

export function formatWipSubject(docs: string[]): string {
  if (docs.length === 0) return 'wip: auto-save';
  if (docs.length === 1) return `wip: ${docs[0]}`;
  return `wip: ${docs.length} docs`;
}

export function formatReconcileSubject(documentPath: string): string {
  return `reconcile: ${documentPath}`;
}

export function formatRollbackSubject(documentPath: string, sha: string): string {
  return `rollback: ${documentPath} to ${sha.slice(0, 7)}`;
}

export function formatParkSubject(oldBranch: string, newBranch: string): string {
  return `park: ${oldBranch} -> ${newBranch}`;
}

export function formatCheckpointSubject(message: string): string {
  return `checkpoint: ${message}`;
}

export function parseCheckpointSubject(subject: string): string {
  return subject.replace(/^checkpoint:\s*/, '');
}

export function formatImportSubject(oldHead: string | null, newHead: string): string {
  return oldHead
    ? `import: from ${oldHead.slice(0, 8)}..${newHead.slice(0, 8)}`
    : `import: initial at ${newHead.slice(0, 8)}`;
}

export function parseWriterId(id: string): ParsedWriter {
  if (isPrincipalWriterId(id)) return { id, classification: 'principal', isAgent: false };
  if (!WRITER_ID_RE.test(id)) {
    return { id, classification: 'unknown', isAgent: null };
  }
  if (id.startsWith('agent-')) return { id, classification: 'agent', isAgent: true };
  if (id.startsWith(GIT_AUTHOR_WRITER_PREFIX))
    return { id, classification: 'classified-git-author', isAgent: null };
  if (id === FILE_SYSTEM_WRITER_ID)
    return { id, classification: 'classified-file-system', isAgent: null };
  if (id === GIT_UPSTREAM_WRITER_ID)
    return { id, classification: 'classified-git-upstream', isAgent: null };
  if (id === SERVICE_WRITER_ID)
    return { id, classification: 'classified-openknowledge-service', isAgent: null };
  if (id === OK_GENERATOR_WRITER_ID)
    return { id, classification: 'classified-ok-generator', isAgent: null };
  return { id, classification: 'unknown', isAgent: null };
}

export function resolveBrainIdentity(brainDir: string): string {
  const detail = resolveGitDirDetailed(brainDir);
  if (detail.kind !== 'linked') return resolve(brainDir);
  try {
    const commondir = readFileSync(join(detail.path, 'commondir'), 'utf-8').trim();
    if (commondir === '') return resolve(brainDir);
    const mainRoot = dirname(resolve(detail.path, commondir));
    return resolve(mainRoot, detail.projectSubPath);
  } catch {
    return resolve(brainDir);
  }
}
