import { posix } from 'node:path';
import {
  AGENTS_SKILLS_ROOT,
  type BrainSkillFilePutRequest,
  decodeSkillCompanions,
  type FrontmatterListChanges,
  type FrontmatterValue,
  isProtectedSkillName,
  isReservedForSource,
  isReservedSkillName,
  isValidAgentSkillName,
  LEGACY_SKILL_STORE_ROOT,
  OPENKNOWLEDGE_PLUGINS_REPO,
  SERVED_SKILL_ROOTS,
  SKILL_SERVE_MAX_BYTES,
  SKILL_SERVE_MAX_FILES,
  type SkillDeleteSuccess,
  type SkillDuplicateRequest,
  type SkillDuplicateSuccess,
  SkillFetchError,
  type SkillFileDeleteSuccessSchema,
  type SkillFilePutSuccessSchema,
  type SkillFileRenameRequest,
  type SkillFileRenameSuccess,
  type SkillImportSuccessSchema,
  type SkillImportWarningCode,
  type SkillInstallRequest,
  type SkillInstallSuccessSchema,
  type SkillInstallWarningCode,
  type SkillMoveRequest,
  type SkillMoveSuccess,
  SkillNotFoundError,
  type SkillPutRequest,
  type SkillPutSuccessSchema,
  SkillRegistryUnreachableError,
  type SkillReimportBulkResultSchema,
  type SkillReimportRequest,
  type SkillReimportSuccess,
  type SkillRevertSuccess,
  SkillSubpathNotFoundError,
  type SkillsImportBulkRequest,
  type SkillsImportBulkSuccessSchema,
  type SkillsReimportBulkRequest,
  type SkillsReimportBulkSuccessSchema,
  skillFileDigest,
  stripFrontmatter,
  type TrashEntry,
  WebsiteSkillPolicyError,
} from '@inkeep/openknowledge-core';
import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { replyWarnings, type Warning } from '@inkeep/openknowledge-core/public-api';
import {
  documentBytesShortfall,
  fileRouteOfName,
  isDocumentName,
} from '@inkeep/openknowledge-core/route-admit';
import type { SkillLockEntry } from '@inkeep/openknowledge-core/skills-catalog';
import { sourceWithoutCredentials } from '@inkeep/openknowledge-core/skills-catalog/source-fields';
import type { z } from 'zod';
import { normalizeSummary } from '../agent-write-summary.ts';
import type { ExecCallOutcome, ExecCallRequest } from '../bash/exec-call.ts';
import type { ExecLinkRewrite } from '../bash/exec-report.ts';
import { NOTHING_APPLIED } from '../bash/refusals.ts';
import {
  BrainOperationError,
  brainNotInSync,
  CommittedChangeError,
  operationProblem,
  payloadTooLarge,
} from '../brain-operation-error.ts';
import type { BrainProblem } from '../brain-responses.ts';
import {
  composeSkillContent,
  keepUpstreamSkillMd,
  keysNotKeptWarning,
  nameNotSetWarning,
  patchSkillMd,
  skillAuthoringWarnings,
  validateSkillMdFrontmatter,
} from '../content/skill-content.ts';
import { describeFmEditError, fmEditProblemInWords } from '../fm-edit-error.ts';
import { heredocWrite, listPaths, quoteForShell } from '../mcp/brain/shared/paths.ts';
import { getLogger } from '../runtime-logger.ts';
import {
  linksNotRewrittenClause,
  SKIPPED_LINK_PAGE_DESCRIPTIONS,
} from '../services/store-rename-references.ts';
import { isInternalBundleSkillName, reservedBuiltinSkillTitle } from '../skill-bundles.ts';
import {
  NO_BRAIN_TARGETS_INSTALL_WARNING,
  reservedSkillNameError,
  SCRIPTS_PRESENT_INSTALL_WARNING,
  validateSkillMdForInstall,
} from '../skill-install-validity.ts';
import type { SkillImportRecord, SkillReimportRecord } from '../skill-provenance.ts';
import { groupReimportNamesBySource, planReimportDiff } from '../skill-reimport-plan.ts';
import {
  isBinary,
  type MarketplaceSkill,
  type SkillFetchTransports,
} from '../skills-marketplace/acquire.ts';
import {
  StaleStagedWriteError,
  type StoredHeadResult,
  type SymlinkCreateRefusal,
} from '../storage/providers.ts';
import type { ServedSkill, ServedSkillBundle, SkillCatalog, SkillLinkState } from './catalog.ts';
import type { SkillCopySync } from './copy-sync.ts';
import { IMPORT_SCRIPT_MAX_CHARS, importCommand } from './import-command.ts';
import { importFolder } from './import-folder.ts';
import {
  type AcquiredSourceSkills,
  type LocalSkillImports,
  namedSkillMissing,
  type SourceSkill,
  type SourceSkillResult,
  type SourceSkillWanted,
  UNNAMED_SOURCE_SKILL,
} from './local-skill-sources.ts';
import { skillLinkRefusal, skillStoreRefusal } from './skill-store-refusals.ts';
import {
  bundleHash,
  storedSkillBundle,
  storedSkillContentHash,
} from './stored-skill-provenance.ts';
import type { BrainSkillImportRequest, SkillInlineImportRequest } from './studio-api-contract.ts';
import { acquireStudioSkill, skillSourceProblem } from './studio-marketplace.ts';
import type { RecordedSkillSource, StudioSkillProvenance } from './studio-provenance.ts';
import {
  assertBundlePath,
  findSkill,
  hostOf,
  inStudioOrder,
  type SkillQuery,
  selectStudioSkill,
  skillFileKind,
  wellFormedSkillName,
} from './studio-reads.ts';
import type { LocalSkillHost } from './studio-store.ts';
import {
  codedStudioWarnings,
  legacyReimportWarnings,
  SOURCE_NOT_RECORDED,
} from './studio-warnings.ts';

type SkillPutAnswer = z.input<typeof SkillPutSuccessSchema>;
type SkillFilePutAnswer = z.input<typeof SkillFilePutSuccessSchema>;
type SkillFileDeleteAnswer = z.input<typeof SkillFileDeleteSuccessSchema>;
type SkillInstallAnswer = z.input<typeof SkillInstallSuccessSchema>;
type SkillImportAnswer = z.input<typeof SkillImportSuccessSchema> & { readonly linked?: true };
type SkillsImportBulkAnswer = z.input<typeof SkillsImportBulkSuccessSchema>;
type SkillReimportBulkRow = z.input<typeof SkillReimportBulkResultSchema>;
type SkillsReimportBulkAnswer = z.input<typeof SkillsReimportBulkSuccessSchema>;

type CommitPreconditions = Pick<
  ExecCallRequest,
  'expectedHeads' | 'expectedFolders' | 'deletes' | 'publishedPages'
>;

type SkillRenameLinks = Pick<ExecLinkRewrite, 'skipped' | 'notRewritten'>;

export interface SkillFolderDeletion {
  readonly ok: boolean;
  readonly trashEntryId?: string;
  readonly trashEntry?: TrashEntry;
}

export interface SkillFolderDeleteOptions {
  readonly expectedId?: string;
  readonly permanent?: true;
  readonly includeTrashEntry?: true;
  readonly ifMissing?: () => Error;
  readonly symlinksToRemove?: ReturnType<StudioSkillLinks['list']>;
}

export function skillDocumentPath(folder: string, file: string): DocumentPath {
  return storedDocumentPath(`${folder}/${file}`);
}

export interface StudioSkillDocuments {
  readonly renameFolder: (
    from: string,
    to: string,
    summary: string,
  ) => Promise<SkillRenameLinks | undefined>;
  readonly renameFile: (
    from: string,
    to: string,
    summary: string,
  ) => Promise<SkillRenameLinks | undefined>;
  readonly deleteFolder: (
    folder: string,
    summary: string,
    options?: SkillFolderDeleteOptions,
  ) => Promise<SkillFolderDeletion>;
  readonly deleteFile: (path: string, summary: string) => Promise<boolean>;
  readonly patchFrontmatter: (
    path: string,
    patch: Readonly<Record<string, FrontmatterValue>>,
    summary: string,
    listChanges?: FrontmatterListChanges,
    ifMissing?: () => Error,
  ) => Promise<BrainProblem | undefined>;
  readonly replaceMarkdown: (
    path: string,
    markdown: string,
    summary: string,
    condition?: { readonly ifMissing: () => Error; readonly base?: string },
  ) => Promise<void>;
}

export interface SkillBaselineRequest {
  readonly name: string;
  readonly folder: string;
  readonly trigger: 'import' | 'reimport' | 'move';
}

type SkillBaselineResult =
  | { readonly ok: true; readonly baselineRef: string; readonly recorded: boolean }
  | {
      readonly ok: false;
      readonly reason:
        | 'skill-not-found'
        | 'too-large'
        | 'unsettled'
        | 'inconsistent'
        | 'storage-failed';
    };

export type SkillBaselineRecorder = (
  request: SkillBaselineRequest & {
    readonly store: Pick<StudioSkillStore, 'catalog' | 'readStoredHead'>;
    readonly createdBy: string;
    readonly onBehalfOf?: string;
  },
) => Promise<SkillBaselineResult>;

export type SkillBaselineRead =
  | {
      readonly ok: true;
      readonly skillMd: string;
      readonly files: readonly { readonly path: string; readonly bytes: Uint8Array<ArrayBuffer> }[];
    }
  | { readonly ok: false };

export interface StudioSkillLinks {
  readonly create: (
    path: string,
    target: string,
    summary: string,
  ) => Promise<SymlinkCreateRefusal | undefined>;
  readonly remove: (path: string, summary: string) => Promise<boolean>;
  readonly list: () => readonly { readonly path: string; readonly target: string }[];
  readonly real: (path: string) => string | undefined;
  readonly rename: (from: string, to: string, summary: string) => Promise<string | undefined>;
  readonly repoint: (path: string, target: string, summary: string) => Promise<string | undefined>;
}

export interface StudioSkillStore {
  readonly catalog: SkillCatalog;
  readonly paths: () => readonly string[];
  readonly documentPaths: () => readonly DocumentPath[];
  readonly readStoredHead: (name: DocumentPath) => Promise<StoredHeadResult>;
  readonly historyEntries: (name: DocumentPath) => Promise<number>;
  readonly run: (
    command: string,
    summary: string,
    preconditions?: CommitPreconditions,
  ) => Promise<ExecCallOutcome>;
  readonly documents: StudioSkillDocuments;
  readonly writeSkillAsset?: (path: string, bytes: Uint8Array) => Promise<void>;
  readonly exclusive: <T>(write: () => Promise<T>) => Promise<T> | undefined;
  readonly folderPaths?: () => readonly string[];
  readonly copies?: Pick<SkillCopySync, 'record' | 'forget' | 'placements'>;
  readonly links?: StudioSkillLinks;
  readonly local?: LocalSkillHost;
  readonly settleProjection?: () => Promise<boolean>;
  readonly provenance?: StudioSkillProvenance;
  readonly localImports?: LocalSkillImports;
  readonly recordBaseline?: (request: SkillBaselineRequest) => Promise<SkillBaselineResult>;
  readonly readBaseline?: (request: { readonly baselineRef: string }) => Promise<SkillBaselineRead>;
}

function isSkillCompanionFile(file: {
  readonly path: string;
  readonly bytes: Uint8Array;
}): boolean {
  if (isBinary(file.bytes)) return true;
  if (fileRouteOfName(file.path) === 'page') return false;
  return !isDocumentName(file.path) || documentBytesShortfall(file.bytes) !== undefined;
}

function queueFull(): BrainOperationError {
  return operationProblem(
    503,
    'concurrent-operation',
    'Too many writes are queued on this brain. Retry shortly.',
  );
}

function exclusively<T>(store: StudioSkillStore, write: () => Promise<T>): Promise<T> {
  const turn = store.exclusive(write);
  if (turn === undefined) throw queueFull();
  return turn;
}

function brainScope(scope: string): void {
  if (scope !== 'project')
    throw operationProblem(400, 'invalid-request', 'A brain store only has brain skills.');
}

function reservedName(name: string): BrainOperationError {
  return operationProblem(
    400,
    'invalid-request',
    `${name} is reserved for OpenKnowledge's own skills.`,
  );
}

function writableName(name: string, local?: LocalSkillHost): void {
  if (local === undefined && isProtectedSkillName(name)) throw reservedName(name);
  if (local !== undefined && isInternalBundleSkillName(name))
    throw operationProblem(400, 'reserved-document-name', reservedBuiltinSkillTitle(name));
  validSkillName(name);
}

function newSkillName(name: string, local?: LocalSkillHost): void {
  if (local === undefined && isReservedSkillName(name)) throw reservedName(name);
  writableName(name, local);
}

function validSkillName(name: string): void {
  if (!isValidAgentSkillName(name))
    throw operationProblem(400, 'invalid-request', 'Invalid skill name.');
}

function importableName(name: string, fetchedFrom: string | undefined): void {
  if (isReservedForSource(name, fetchedFrom)) throw reservedName(name);
  validSkillName(name);
}

function updatableName(name: string, local: LocalSkillHost | undefined): void {
  if (isProtectedSkillName(name) && (local === undefined || isInternalBundleSkillName(name)))
    throw operationProblem(
      400,
      'invalid-request',
      `${name} is one of OpenKnowledge's own skills and does not update from a source, so nothing was changed.`,
    );
  validSkillName(name);
}

function updatableSource(name: string, source: string): void {
  if (isInternalBundleSkillName(name) && isReservedForSource(name, source))
    throw operationProblem(
      400,
      'invalid-request',
      `${name} updates only from ${OPENKNOWLEDGE_PLUGINS_REPO}, so nothing was changed.`,
    );
}

function mdReference(path: string): boolean {
  return skillFileKind(path) === 'reference' && path.toLowerCase().endsWith('.md');
}

function bundleFile(path: string): void {
  assertBundlePath(path);
  if (path === 'SKILL.md')
    throw operationProblem(
      400,
      'invalid-request',
      'SKILL.md is written through the skill write path, not as a bundle file.',
    );
}

const NAMELESS_DOC_FILE = /(?:^|\/)(\.mdx?)$/i;

function folderNamesBundleFile(store: StudioSkillStore, path: string): void {
  if (store.local === undefined) return;
  const suffix = NAMELESS_DOC_FILE.exec(path)?.[1];
  if (suffix !== undefined)
    throw operationProblem(
      400,
      'invalid-request',
      `Skill file needs a name before its "${suffix}" suffix: ${path}`,
    );
}

export async function commit(
  store: StudioSkillStore,
  command: string,
  summary: string,
  preconditions?: CommitPreconditions,
): Promise<void> {
  const outcome = await store.run(command, summary, preconditions);
  switch (outcome.kind) {
    case 'ran':
      if (outcome.run.exitCode === 0) return;
      throw operationProblem(500, 'internal', 'The skill change did not apply.');
    case 'refused':
      throw skillStoreRefusal(outcome.run.refusal);
    case 'busy':
      throw operationProblem(503, 'concurrent-operation', outcome.error.message);
    case 'duplicate':
      throw operationProblem(409, 'concurrent-operation', outcome.message);
  }
}

async function skillsNamed(catalog: SkillCatalog, name: string): Promise<ServedSkill[]> {
  return inStudioOrder(await catalog.listServedSkills({ name }));
}

async function skillToPut(
  store: StudioSkillStore,
  request: SkillPutRequest & { readonly folder?: string },
): Promise<{ readonly existing?: ServedSkill; readonly folder: string }> {
  if (request.folder !== undefined) {
    const existing = await findSkill(store.catalog, {
      name: request.name,
      scope: 'project',
      folder: request.folder,
    });
    return { existing, folder: existing.path };
  }
  const named = await skillsNamed(store.catalog, request.name);
  if (request.host === undefined) {
    const [existing] = named;
    return existing
      ? { existing, folder: existing.path }
      : { folder: `${AGENTS_SKILLS_ROOT}/${request.name}` };
  }
  if (named.length === 0) return { folder: hostFolder(request.host, request.name) };
  const existing = await findSkill(store.catalog, request);
  return { existing, folder: existing.path };
}

function skillCreationPreconditions(store: StudioSkillStore, name: string): CommitPreconditions {
  const documents = store.documentPaths();
  const expectedFolders = SERVED_SKILL_ROOTS.map(({ root }) => {
    const path = `${root}/${name}`;
    const files = documents
      .filter((file) => file.startsWith(`${path}/`) && file !== `${path}/SKILL.md`)
      .map((file) => file.slice(path.length + 1))
      .sort();
    return { path, files };
  });
  return { expectedFolders };
}

export async function putStudioSkill(
  store: StudioSkillStore,
  request: SkillPutRequest & {
    readonly ifMissing?: () => Error;
    readonly folder?: string;
    readonly createOnly?: boolean;
  },
  otherFrontmatter: Readonly<Record<string, FrontmatterValue>> = {},
): Promise<SkillPutAnswer> {
  brainScope(request.scope);
  writableName(request.name, store.local);
  const composed = composeSkillContent(request);
  if (!composed.ok) throw operationProblem(400, 'invalid-request', composed.error.message);
  const replacement = patchSkillMd(composed.content, otherFrontmatter);
  if (!replacement.ok)
    throw operationProblem(
      400,
      'frontmatter-malformed',
      `The frontmatter of ${request.name} cannot be written. ${describeFmEditError(replacement.error)}`,
    );
  const { existing, folder } = await skillToPut(store, request);
  if (!existing) {
    newSkillName(request.name, store.local);
    if (request.ifMissing) throw request.ifMissing();
  }
  const path = skillDocumentPath(folder, 'SKILL.md');
  const nameTaken = () =>
    operationProblem(
      409,
      'document-already-exists',
      `A skill named ${request.name} already exists.`,
    );
  if (existing) {
    if (request.createOnly) throw nameTaken();
    const summary = request.summary ?? `skill-edit: ${path}`;
    await exclusively(store, async () => {
      const { ifMissing } = request;
      if (ifMissing && !(await store.readStoredHead(path)).ok) throw ifMissing();
      await store.documents.replaceMarkdown(
        path,
        replacement.text,
        summary,
        ifMissing && { ifMissing },
      );
    });
  } else {
    try {
      await commit(
        store,
        `mkdir -p ${quoteForShell(folder)}\n${heredocWrite(path, replacement.text)}`,
        request.summary ?? `skill-create: ${path}`,
        request.createOnly ? skillCreationPreconditions(store, request.name) : undefined,
      );
    } catch (error) {
      if (!request.createOnly || !(error instanceof StaleStagedWriteError)) throw error;
      if ((await skillsNamed(store.catalog, request.name)).length) throw nameTaken();
      throw operationProblem(
        409,
        'concurrent-operation',
        'The skill folder changed. Retry creation.',
      );
    }
  }
  return {
    path,
    created: existing === undefined,
    warnings: composed.warnings,
    warningCodes: composed.warningCodes,
  };
}

export async function patchStudioSkill(
  store: StudioSkillStore,
  request: {
    readonly name: string;
    readonly folder?: string;
    readonly frontmatter: Readonly<Record<string, FrontmatterValue>>;
    readonly body?: string;
    readonly listChanges?: FrontmatterListChanges;
    readonly summary?: string;
    readonly ifMissing?: () => Error;
  },
): Promise<SkillPutAnswer> {
  writableName(request.name, store.local);
  const skill = await findSkill(store.catalog, {
    name: request.name,
    scope: 'project',
    ...(request.folder === undefined ? {} : { folder: request.folder }),
  });
  const path = skillDocumentPath(skill.path, 'SKILL.md');
  const summary = request.summary ?? `skill-edit: ${path}`;
  const { frontmatter, body, listChanges } = request;
  const replaceHint =
    'To replace the whole file, use brains_skills_replace with the full frontmatter and body.';
  const ifMissing =
    request.ifMissing ?? (() => operationProblem(404, 'not-found', 'Skill not found.'));
  await exclusively(store, async () => {
    if (body === undefined) {
      const refusal = await store.documents.patchFrontmatter(
        path,
        frontmatter,
        summary,
        listChanges,
        ifMissing,
      );
      if (!refusal) return;
      throw new BrainOperationError({
        ...refusal,
        type: 'urn:openknowledge:error:frontmatter-malformed',
        title: `The frontmatter of ${path} cannot take these changes. ${replaceHint}`,
      });
    }
    const current = await store.readStoredHead(path);
    if (!current.ok) throw ifMissing();
    const patched = patchSkillMd(current.content, frontmatter, { body, listChanges });
    if (!patched.ok)
      throw new BrainOperationError({
        status: 400,
        type: 'urn:openknowledge:error:frontmatter-malformed',
        title: `The frontmatter of ${path} ${fmEditProblemInWords(patched.error, 'cannot take these changes')}. ${replaceHint}`,
        options: { detail: describeFmEditError(patched.error) },
      });
    await store.documents.replaceMarkdown(path, patched.text, summary, {
      ifMissing,
      base: current.content,
    });
  });
  return { path, created: false, ...skillAuthoringWarnings(request.name, body ?? '') };
}

async function placeCopies(
  report: Readonly<Record<string, unknown>>,
  step: () => Promise<void> | undefined,
): Promise<void> {
  try {
    await step();
  } catch (error) {
    throw new CommittedChangeError(error, 'copy-placement', report);
  }
}

function problemDetail(cause: unknown): string {
  if (cause instanceof BrainOperationError) return cause.problem.title;
  return cause instanceof Error ? cause.message : String(cause);
}

interface FolderMove {
  readonly from: string;
  readonly to: string;
}

function partiallyRenamed(
  request: SkillMoveRequest,
  renamed: readonly FolderMove[],
  moves: readonly FolderMove[],
  cause: unknown,
): BrainOperationError {
  const stranded = moves.filter((move) => !renamed.includes(move));
  const kept = stranded.map(({ from }) => from).join(', ');
  return new BrainOperationError(
    {
      status: 500,
      type: 'urn:openknowledge:error:internal',
      title:
        stranded.length === 0
          ? `Skill renamed to "${request.toName}", but updating its SKILL.md failed — its name frontmatter may not match the new directory.`
          : `Skill renamed to "${request.toName}" in only some of its folders; ${kept} kept the old name.`,
      options: {
        detail: problemDetail(cause),
        extensions: {
          committed: true,
          renamed: renamed.map(({ from, to }) => ({ fromPath: from, toPath: to })),
          stranded: stranded.map(({ from }) => from),
        },
      },
    },
    { cause },
  );
}

interface Relink {
  readonly from: string;
  readonly to: string;
  readonly target: string;
}

function within(path: string, folder: string): boolean {
  return path === folder || path.startsWith(`${folder}/`);
}

function realTarget(
  links: StudioSkillLinks,
  link: { readonly path: string; readonly target: string },
): string | undefined {
  const named = posix.normalize(posix.join(posix.dirname(link.path), link.target));
  if (named === '..' || named.startsWith('../')) return undefined;
  const parent = posix.dirname(named);
  return `${parent === '.' ? '' : `${links.real(parent) ?? parent}/`}${posix.basename(named)}`;
}

function linksInto(links: StudioSkillLinks, folders: readonly string[]): string[] {
  return links.list().flatMap((link) => {
    if (folders.some((folder) => within(link.path, folder))) return [];
    const real = realTarget(links, link);
    return real !== undefined && folders.some((folder) => within(real, folder)) ? [link.path] : [];
  });
}

function linksIntoMoves(
  links: StudioSkillLinks,
  moves: readonly FolderMove[],
  request: SkillMoveRequest,
): Relink[] {
  return links.list().flatMap((link) => {
    if (moves.some(({ from }) => within(link.path, from))) return [];
    const real = realTarget(links, link);
    if (real === undefined) return [];
    const move = moves.find(({ from }) => within(real, from));
    if (move === undefined) return [];
    const to =
      real === move.from && posix.basename(link.path) === request.fromName
        ? posix.join(posix.dirname(link.path), request.toName)
        : link.path;
    const destination = `${move.to}${real.slice(move.from.length)}`;
    return [{ from: link.path, to, target: posix.relative(posix.dirname(to), destination) }];
  });
}

async function relinkRenamed(
  links: StudioSkillLinks,
  relinks: readonly Relink[],
  summary: string,
): Promise<Warning[]> {
  const warnings: Warning[] = [];
  for (const relink of relinks) {
    const renamed =
      relink.to === relink.from ? undefined : await links.rename(relink.from, relink.to, summary);
    const at = renamed === undefined ? relink.to : relink.from;
    const refused = await links.repoint(
      at,
      posix.relative(posix.dirname(at), posix.join(posix.dirname(relink.to), relink.target)),
      summary,
    );
    if (renamed !== undefined)
      warnings.push({
        code: 'skill_link_not_renamed',
        detail: `The link ${relink.from} could not be renamed to ${relink.to} (${renamed}), so it keeps its name.`,
      });
    if (refused !== undefined)
      warnings.push({
        code: 'skill_link_not_renamed',
        detail: `The link ${at} could not be pointed at the renamed skill (${refused}), so it no longer resolves.`,
      });
  }
  return warnings;
}

export type StudioSkillMove = Omit<SkillMoveSuccess, 'warnings'> & {
  readonly warnings: Warning[];
};

export async function renameStudioSkill(
  store: StudioSkillStore,
  request: SkillMoveRequest,
  options: { readonly preferredFolderOnly?: boolean; readonly folder?: string } = {},
): Promise<StudioSkillMove> {
  brainScope(request.scope);
  newSkillName(request.toName, store.local);
  const sameName = await skillsNamed(store.catalog, request.fromName);
  const source = await findSkill(store.catalog, {
    name: request.fromName,
    scope: 'project',
    ...(request.host === undefined ? {} : { host: request.host }),
    ...(options.folder === undefined ? {} : { folder: options.folder }),
  });
  const moved = options.preferredFolderOnly === true ? [source.path] : source.copies;
  const moves: FolderMove[] = moved.map((folder) => ({
    from: folder,
    to: `${posix.dirname(folder)}/${request.toName}`,
  }));
  const keptCopies = options.preferredFolderOnly === true ? otherCopies(sameName, source.path) : [];
  const paths = store.paths();
  if (
    (await skillsNamed(store.catalog, request.toName)).length > 0 ||
    moves.some(({ to }) => paths.some((path) => path === to || path.startsWith(`${to}/`)))
  )
    throw operationProblem(
      409,
      'document-already-exists',
      `A skill named "${request.toName}" already exists.`,
    );
  let rewrite: string | undefined;
  if (request.frontmatter !== undefined) {
    const composed = composeSkillContent({
      name: request.toName,
      body: request.body ?? '',
      frontmatter: { name: request.toName, description: request.frontmatter.description },
    });
    if (!composed.ok) throw operationProblem(400, 'invalid-request', composed.error.message);
    if (request.body !== undefined) rewrite = composed.content;
  }
  const patch = {
    name: request.toName,
    ...(request.frontmatter === undefined ? {} : { description: request.frontmatter.description }),
  };
  const summary = request.summary ?? `skill-rename: ${request.fromName} -> ${request.toName}`;
  const links = store.links;
  const warnings = await exclusively(store, async () => {
    const relinks = links === undefined ? [] : linksIntoMoves(links, moves, request);
    const renamed: FolderMove[] = [];
    const unread: string[] = [];
    const linksLeftAlone: Warning[] = [];
    try {
      for (const move of moves) {
        const links = await store.documents.renameFolder(move.from, move.to, summary);
        renamed.push(move);
        linksLeftAlone.push(...linkWarnings(move.from, links));
        const skillMd = `${move.to}/SKILL.md`;
        const refusal = await store.documents.patchFrontmatter(skillMd, patch, summary);
        if (refusal && rewrite !== undefined)
          await store.documents.replaceMarkdown(skillMd, rewrite, summary);
        else {
          if (refusal) unread.push(skillMd);
          if (request.body !== undefined)
            await store.documents.replaceMarkdown(skillMd, request.body, summary);
        }
      }
    } catch (error) {
      if (renamed.length === 0) throw error;
      throw partiallyRenamed(request, renamed, moves, error);
    }
    const relinked = links === undefined ? [] : await relinkRenamed(links, relinks, summary);
    const copies = moves.filter(({ from }) => from !== source.path).map(({ to }) => to);
    await placeCopies(
      {
        renamed: moves.map(({ from, to }) => ({ fromPath: from, toPath: to })),
        stranded: [],
      },
      async () => {
        await store.copies?.forget(request.fromName, moved);
        if (copies.length > 0) await store.copies?.record(request.toName, copies);
      },
    );
    return [
      ...unread.map(
        (skillMd): Warning => ({
          code: 'skill_frontmatter_not_updated',
          detail: `${skillMd} has frontmatter that could not be read, so its name was left as it was.`,
        }),
      ),
      ...linksLeftAlone,
      ...relinked,
      ...keptCopies.map(
        (kept): Warning => ({
          code: 'skill_copy_kept',
          detail: copyKeptWarning(request.fromName, kept, 'renamed'),
        }),
      ),
    ];
  });
  const to = `${posix.dirname(source.path)}/${request.toName}`;
  try {
    await store.provenance?.renamed(request.fromName, request.toName, to);
  } catch (error) {
    warnings.push({
      code: 'skill_import_record_not_moved',
      detail: `The skill was renamed to "${request.toName}", but its import record could not be moved (${problemDetail(error)}): the record stays under "${request.fromName}", and "${request.toName}" lists no import source and cannot be updated from one. To move the record, rename the skill back to "${request.fromName}" and again to "${request.toName}".`,
    });
  }
  return {
    from: source.path,
    to,
    committed: true,
    warnings,
  };
}

function linkWarnings(from: string, links: SkillRenameLinks | undefined): Warning[] {
  if (links === undefined) return [];
  const details = [...Map.groupBy(links.skipped, (page) => page.reason)].map(([reason, pages]) => {
    const one = pages.length === 1;
    return `${listPaths(
      pages.map((page) => page.path),
      (path) => path,
    )} still ${one ? 'links' : 'link'} ${from} because ${SKIPPED_LINK_PAGE_DESCRIPTIONS[reason]}. Fix ${one ? 'its' : 'their'} links by hand.`;
  });
  if (links.notRewritten !== undefined)
    details.push(
      `Links to ${from} from other pages were not rewritten because ${linksNotRewrittenClause(links.notRewritten)}. Fix them by hand.`,
    );
  return details.map((detail) => ({ code: 'skill_links_not_rewritten', detail }));
}

export async function putStudioSkillFile(
  store: StudioSkillStore,
  request: BrainSkillFilePutRequest,
): Promise<SkillFilePutAnswer> {
  brainScope(request.scope);
  writableName(request.name, store.local);
  bundleFile(request.path);
  folderNamesBundleFile(store, request.path);
  const skill = await findSkill(store.catalog, request);
  const path = `${skill.path}/${request.path}`;
  const created = !store.paths().includes(path);
  if (request.createOnly === true && !created)
    throw operationProblem(
      409,
      'document-already-exists',
      'A skill file already exists at that path.',
    );
  const companion = skill.files.find((file) => file.path === path && file.kind === 'asset');
  const bytes = new TextEncoder().encode(request.content);
  const storedAsCompanion =
    companion !== undefined ||
    (created &&
      store.settleProjection !== undefined &&
      store.writeSkillAsset !== undefined &&
      isSkillCompanionFile({ path, bytes }));
  if (storedAsCompanion) {
    if (
      request.base !== undefined &&
      companion !== undefined &&
      (await skillFileDigest(request.base)) !== companion.digest
    )
      throw fileChangedSinceEdit();
    const totalBytes =
      skill.files.reduce((size, file) => size + file.size, 0) -
      (companion?.size ?? 0) +
      bytes.byteLength;
    if (totalBytes > SKILL_SERVE_MAX_BYTES)
      throw payloadTooLarge('The skill exceeds the serving limits.', {
        bytes: totalBytes,
        maxBytes: SKILL_SERVE_MAX_BYTES,
      });
    if (!store.writeSkillAsset)
      throw operationProblem(
        501,
        'not-implemented',
        'This brain cannot store skill companion files.',
      );
    await store.writeSkillAsset(path, bytes);
    return {
      path: request.path,
      created,
      kind: skillFileKind(request.path),
      content: store.local === undefined,
    };
  }
  const preconditions =
    request.base === undefined || created
      ? undefined
      : await unchangedSince(store, skillDocumentPath(skill.path, request.path), request.base);
  try {
    await commit(
      store,
      `mkdir -p ${quoteForShell(posix.dirname(path))}\n${heredocWrite(path, request.content)}`,
      request.summary ?? `skill-file-write: ${path}`,
      preconditions,
    );
  } catch (error) {
    throw error instanceof StaleStagedWriteError ? fileChangedSinceEdit() : error;
  }
  return {
    path: request.path,
    created,
    kind: skillFileKind(request.path),
    content: store.local === undefined || mdReference(request.path),
  };
}

function fileChangedSinceEdit(): BrainOperationError {
  return operationProblem(
    409,
    'concurrent-operation',
    'This file changed since the edit started, so nothing was written. Read its current text and save again.',
  );
}

async function unchangedSince(
  store: StudioSkillStore,
  name: DocumentPath,
  base: string,
): Promise<CommitPreconditions | undefined> {
  const head = await store.readStoredHead(name);
  if (!head.ok) throw operationProblem(404, 'not-found', 'Skill file not found.');
  if (head.content !== base) throw fileChangedSinceEdit();
  return head.version === undefined
    ? undefined
    : { expectedHeads: [{ name, version: head.version }] };
}

type SkillVersionWrite = {
  readonly name: string;
  readonly folder?: string;
  readonly skillMd: string;
  readonly files?: MarketplaceSkill['files'];
  readonly summary: string;
};

interface SkillVersionWording {
  readonly binaryRefused: (paths: string) => string;
  readonly tooLarge: string;
}

async function writeSkillVersion(
  store: StudioSkillStore,
  request: SkillVersionWrite,
  wording: SkillVersionWording,
): Promise<{ readonly restoredFiles: string[] }> {
  writableName(request.name);
  const skill = await findSkill(store.catalog, {
    name: request.name,
    scope: 'project',
    ...(request.folder === undefined ? {} : { folder: request.folder }),
  });
  if (request.files === undefined) {
    await commit(store, heredocWrite(`${skill.path}/SKILL.md`, request.skillMd), request.summary);
    return { restoredFiles: ['SKILL.md'] };
  }
  const companions = request.files.filter((file) => file.path !== 'SKILL.md');
  for (const file of companions) {
    bundleFile(file.path);
    folderNamesBundleFile(store, file.path);
  }
  const files = [
    { path: 'SKILL.md', bytes: new TextEncoder().encode(request.skillMd) },
    ...companions,
  ];
  const binary = companions.filter((file) => isBinary(file.bytes));
  const writeSkillAsset = store.writeSkillAsset;
  if (binary.length > 0 && writeSkillAsset === undefined)
    throw operationProblem(
      501,
      'not-implemented',
      wording.binaryRefused(binary.map((file) => file.path).join(', ')),
    );
  const command = importCommand(
    skill.path,
    { name: request.name, files },
    store.paths(),
    new Set(binary.map((file) => file.path)),
    new Set(skill.files.filter((file) => file.kind === 'asset').map((file) => file.path)),
  );
  if (command.length > IMPORT_SCRIPT_MAX_CHARS) throw payloadTooLarge(wording.tooLarge);
  await commit(store, command, request.summary);
  for (const file of binary) await writeSkillAsset?.(`${skill.path}/${file.path}`, file.bytes);
  return { restoredFiles: files.map((file) => file.path).sort() };
}

export async function revertStudioSkill(
  store: StudioSkillStore,
  request: SkillVersionWrite & { readonly files: NonNullable<MarketplaceSkill['files']> },
): Promise<{ readonly restoredFiles: string[]; readonly warnings: Warning[] }> {
  const kept = keepUpstreamSkillMd(request.skillMd, request.name, '');
  const named = kept.kind === 'kept' ? kept.text : undefined;
  const { restoredFiles } = await writeSkillVersion(
    store,
    { ...request, skillMd: named ?? request.skillMd },
    {
      binaryRefused: (paths) =>
        `${request.name} was not reverted, because its install version holds binary files this brain cannot store: ${paths}. Nothing was changed. Restore one of its earlier versions instead, or edit the skill's files directly.`,
      tooLarge: `${request.name} is too large to revert.`,
    },
  );
  return {
    restoredFiles,
    warnings:
      named === undefined
        ? [
            {
              code: 'skill_frontmatter_not_updated',
              detail: `The install version of ${request.name}'s SKILL.md has no frontmatter this server can update, so it was written as recorded and its name may not match the skill.`,
            },
          ]
        : [],
  };
}

function historyMessage(summary: string | undefined, fallback: string): string {
  const normalized = normalizeSummary(summary);
  return normalized.kind === 'value' ? normalized.value : fallback;
}

export async function deleteStudioSkillFile(
  store: StudioSkillStore,
  query: SkillQuery & { readonly path: string; readonly summary?: string },
): Promise<SkillFileDeleteAnswer> {
  brainScope(query.scope);
  writableName(query.name, store.local);
  bundleFile(query.path);
  const skill = await findSkill(store.catalog, query);
  const path = `${skill.path}/${query.path}`;
  const summary = historyMessage(query.summary, `skill-file-delete: ${path}`);
  if (skill.files.some((file) => file.path === path && file.kind === 'asset')) {
    await commit(store, `rm -f ${quoteForShell(path)}`, summary, { deletes: 'trash' });
    return { path: query.path, existed: true, kind: skillFileKind(query.path) };
  }
  const existed =
    store.paths().includes(path) &&
    (await exclusively(store, () => store.documents.deleteFile(path, summary)));
  return { path: query.path, existed, kind: skillFileKind(query.path) };
}

export async function renameStudioSkillFile(
  store: StudioSkillStore,
  request: SkillFileRenameRequest,
): Promise<SkillFileRenameSuccess> {
  brainScope(request.scope);
  writableName(request.name, store.local);
  bundleFile(request.from);
  bundleFile(request.to);
  folderNamesBundleFile(store, request.to);
  const skill = await findSkill(store.catalog, {
    name: request.name,
    scope: 'project',
    ...(request.host === undefined ? {} : { host: request.host }),
  });
  const from = `${skill.path}/${request.from}`;
  const to = `${skill.path}/${request.to}`;
  const paths = store.paths();
  if (!paths.includes(from)) throw operationProblem(404, 'not-found', 'Skill file not found.');
  if (paths.includes(to))
    throw store.local === undefined
      ? operationProblem(
          409,
          'document-already-exists',
          'A skill file already exists at that path.',
        )
      : operationProblem(400, 'invalid-request', 'A skill file already exists at that path.');
  if (skill.files.some((file) => file.path === from && file.kind === 'asset')) {
    await commit(
      store,
      `mkdir -p ${quoteForShell(posix.dirname(to))}\nmv ${quoteForShell(from)} ${quoteForShell(to)}`,
      request.summary ?? `skill-file-rename: ${from} -> ${to}`,
    );
    return { from: request.from, to: request.to };
  }
  const links = await exclusively(store, () =>
    store.documents.renameFile(from, to, request.summary ?? `skill-file-rename: ${from} -> ${to}`),
  );
  return {
    from: request.from,
    to: request.to,
    ...(store.local !== undefined && mdReference(request.from) ? { fromDocumentPath: from } : {}),
    ...(store.local !== undefined && mdReference(request.to) ? { toDocumentPath: to } : {}),
    ...replyWarnings(linkWarnings(from, links)),
  };
}

function hostFolder(target: string, name: string): string {
  const root = SERVED_SKILL_ROOTS.find((entry) => entry.host === target)?.root;
  if (root === undefined)
    throw operationProblem(400, 'invalid-request', `${target} is not a host folder of this brain.`);
  return `${root}/${name}`;
}

function refuseInstall(name: string, errors: readonly string[]): void {
  if (errors.length > 0)
    throw operationProblem(
      400,
      'invalid-request',
      `Skill "${name}" cannot be installed: ${errors.join(' ')}`,
    );
}

function unservedSkill(local: LocalSkillHost | undefined, name: string): void {
  if (local === undefined) return;
  for (const root of [...SERVED_SKILL_ROOTS.map((entry) => entry.root), LEGACY_SKILL_STORE_ROOT]) {
    const raw = local.diskSkillMd(`${root}/${name}`);
    if (raw !== undefined) refuseInstall(name, validateSkillMdForInstall(raw, name).errors);
  }
}

async function installWarnings(
  store: StudioSkillStore,
  source: ServedSkill,
  name: string,
  scripts: boolean,
): Promise<{ readonly warnings: string[]; readonly warningCodes: SkillInstallWarningCode[] }> {
  const skillMd = await store.catalog.readServedSkillFile(`${source.path}/SKILL.md`);
  const reserved = reservedSkillNameError(name);
  const content =
    skillMd === undefined
      ? { errors: [`No SKILL.md found at ${source.path}.`], warnings: [] }
      : validateSkillMdForInstall(skillMd.text, name);
  refuseInstall(name, [...(reserved === undefined ? [] : [reserved]), ...content.errors]);
  const warnings: string[] = [];
  const warningCodes: SkillInstallWarningCode[] = [];
  if (scripts) {
    warnings.push(SCRIPTS_PRESENT_INSTALL_WARNING);
    warningCodes.push('scripts_present');
  }
  const [missingDescription] = content.warnings;
  if (missingDescription !== undefined) {
    warnings.push(missingDescription);
    warningCodes.push('no_description');
  }
  return { warnings, warningCodes };
}

function servedHosts(targets: readonly string[]): string[] {
  return targets.filter((target) => SERVED_SKILL_ROOTS.some((entry) => entry.host === target));
}

function copyable(skill: ServedSkill): void {
  if (!skill.servable && (skill.reason === 'too_large' || skill.reason === 'too_many_files'))
    throw payloadTooLarge('The skill exceeds the serving limits.');
}

function copyCommands(bundle: ServedSkillBundle, folder: string, skillMd?: string): string[] {
  const source = `${bundle.skill.path}/SKILL.md`;
  const files = bundle.files.map((file) => ({
    path: `${folder}${file.path.slice(bundle.skill.path.length)}`,
    text: skillMd !== undefined && file.path === source ? skillMd : file.text,
  }));
  const assets = (bundle.assets ?? []).map((file) => ({
    source: file.path,
    path: `${folder}${file.path.slice(bundle.skill.path.length)}`,
  }));
  const dirs = new Set([...files, ...assets].map((file) => posix.dirname(file.path)));
  return [
    'set -e',
    `mkdir -p ${[...dirs].map(quoteForShell).join(' ')}`,
    ...files.map((file) => heredocWrite(file.path, file.text)),
    ...assets.map((file) => `cp ${quoteForShell(file.source)} ${quoteForShell(file.path)}`),
  ];
}

function skillFolderLeftAloneWarning(host: string, name: string): string {
  return `A different skill named "${name}" already exists in the ${host} skills folder — left untouched.`;
}

export async function installStudioSkill(
  store: StudioSkillStore,
  request: SkillInstallRequest,
  options: { readonly leaveConflicts?: boolean } = {},
): Promise<SkillInstallAnswer> {
  brainScope(request.scope);
  if (store.local === undefined) writableName(request.name);
  else validSkillName(request.name);
  const links = store.links;
  if (
    (links === undefined &&
      (request.linkMode === true || request.mode === 'link' || request.convert !== undefined)) ||
    request.place !== undefined ||
    request.unplace !== undefined ||
    (request.source !== undefined && (request.source !== 'agents' || links === undefined)) ||
    request.setSource !== undefined ||
    request.fork !== undefined
  )
    throw operationProblem(
      400,
      'invalid-request',
      links === undefined
        ? 'A brain store installs skills only as copies into its host folders.'
        : "A brain installs skills only as links to the skill's source folder.",
    );
  if (
    links !== undefined &&
    (request.mode === 'copy' || request.linkMode === false || request.convert?.mode === 'copy')
  )
    throw operationProblem(
      400,
      'invalid-request',
      "Brain installs only link: each tool reads the skill through a link to the skill's one folder, so there are no copies to make.",
    );
  const source =
    request.host === undefined
      ? (await skillsNamed(store.catalog, request.name))[0]
      : await findSkill(store.catalog, request);
  if (!source) {
    unservedSkill(store.local, request.name);
    throw operationProblem(404, 'not-found', 'Skill not found.');
  }
  const local = store.local;
  if (local !== undefined) writableName(request.name, local);
  copyable(source);
  const scripts = source.files.some((file) => file.path.startsWith(`${source.path}/scripts/`));
  if (request.source === 'agents' && links !== undefined)
    return moveToAgents(
      store,
      links,
      source,
      scripts,
      request.summary ?? `skill-move-to-agents: ${request.name}`,
    );
  const details =
    local === undefined
      ? { warnings: [], warningCodes: [] }
      : await installWarnings(store, source, request.name, scripts);
  const configured =
    local !== undefined &&
    request.targets === undefined &&
    request.add === undefined &&
    request.remove === undefined
      ? servedHosts(local.configuredTargets())
      : undefined;
  if (configured?.length === 0) {
    details.warnings.unshift(NO_BRAIN_TARGETS_INSTALL_WARNING);
    details.warningCodes.unshift('no_targets');
  }
  if (local !== undefined && request.remove?.some((target) => hostOf(source.path) === target))
    throw operationProblem(
      400,
      'invalid-request',
      `${hostOf(source.path)} holds the source of ${request.name}; removing it would delete the skill. Delete the skill instead.`,
    );
  if (links !== undefined)
    return installThroughLinks(
      store,
      links,
      configured === undefined ? request : { ...request, add: configured },
      source,
      {
        scripts,
        ...details,
        leaveConflicts: configured !== undefined || options.leaveConflicts === true,
      },
    );
  const current = new Set(source.copies);
  const wanted =
    request.targets === undefined
      ? undefined
      : new Set(request.targets.map((target) => hostFolder(target, request.name)));
  const paths = store.paths();
  const candidates = [
    ...(wanted ??
      (configured ?? request.add ?? []).map((target) => hostFolder(target, request.name))),
  ].filter((folder) => !current.has(folder));
  const forks =
    local === undefined
      ? []
      : candidates.filter(
          (folder) =>
            paths.some((path) => path.startsWith(`${folder}/`)) ||
            local.diskSkillMd(folder) !== undefined,
        );
  for (const folder of forks) {
    details.warnings.push(skillFolderLeftAloneWarning(hostOf(folder) ?? folder, request.name));
    details.warningCodes.push('name_conflict');
  }
  const added = candidates.filter((folder) => !forks.includes(folder));
  const removed = (
    wanted === undefined
      ? (request.remove ?? []).map((target) => hostFolder(target, request.name))
      : [...current].filter((folder) => !wanted.has(folder))
  ).filter((folder) => folder !== source.path && current.has(folder));
  for (const folder of added)
    if (paths.some((path) => path.startsWith(`${folder}/`)))
      throw operationProblem(
        409,
        'document-already-exists',
        `${folder} already holds a different skill named ${request.name}.`,
      );
  const commands: string[] = [];
  if (added.length > 0) {
    const bundle = await store.catalog.readServedSkill(source.path);
    if (!bundle) throw operationProblem(404, 'not-found', 'Skill not found.');
    for (const folder of added) commands.push(...copyCommands(bundle, folder));
  }
  if (commands.length > 0) {
    await commit(store, commands.join('\n'), request.summary ?? `skill-install: ${request.name}`);
    await placeCopies({ added, deleted: [], kept: removed }, () =>
      store.copies?.record(request.name, added),
    );
  }
  if (removed.length > 0) {
    const removal = store.exclusive(async () => {
      await deleteFolders(
        store,
        request.name,
        removed,
        request.summary ?? `skill-install: ${request.name}`,
        added,
        { permanent: true },
      );
      await placeCopies(
        { ...(added.length > 0 ? { added } : {}), deleted: removed, kept: [] },
        () => store.copies?.forget(request.name, removed),
      );
    });
    if (removal === undefined)
      throw added.length > 0
        ? partiallyDeleted(request.name, [], removed, added, queueFull())
        : queueFull();
    await removal;
  }
  const installed = [...current].filter((folder) => !removed.includes(folder)).concat(added);
  return {
    name: request.name,
    hosts: installed.flatMap((folder) => hostOf(folder) ?? []),
    scripts,
    warnings: details.warnings,
    warningCodes: details.warningCodes,
    placedAt: null,
    sourceMovedTo: null,
  };
}

function linkTarget(folder: string, sourcePath: string): string {
  return posix.relative(posix.dirname(folder), sourcePath);
}

function folderLinked(host: string, root: string, target: string, name: string) {
  return new BrainOperationError({
    status: 409,
    type: 'urn:openknowledge:error:skill-folder-linked',
    title: `${host} reads ${name} through the folder link ${root} -> ${target}, so it was not removed for ${host} alone. Unlink ${root} to remove it for ${host} only.`,
    options: { extensions: { link: root, target } },
  });
}

function parentNotAFolder(folder: string, parent: string): BrainOperationError {
  return new BrainOperationError({
    status: 409,
    type: 'urn:openknowledge:error:not-a-folder',
    title: `${parent} is a file, so ${folder} cannot be made there. Move or rename that file, then try again.`,
  });
}

function refuseFileAbove(store: StudioSkillStore, folder: string): void {
  if (store.folderPaths === undefined) return;
  const paths = new Set(store.paths());
  const folders = new Set(store.folderPaths());
  const parts = folder.split('/').slice(0, -1);
  for (let depth = 1; depth <= parts.length; depth++) {
    const parent = parts.slice(0, depth).join('/');
    if (paths.has(parent) && !folders.has(parent)) throw parentNotAFolder(folder, parent);
  }
}

async function createLink(
  store: StudioSkillStore,
  links: StudioSkillLinks,
  folder: string,
  sourcePath: string,
  summary: string,
): Promise<void> {
  const parent = posix.dirname(folder);
  refuseFileAbove(store, folder);
  if (!store.paths().includes(parent))
    await commit(store, `mkdir -p ${quoteForShell(parent)}`, summary);
  const refused = await links.create(folder, linkTarget(folder, sourcePath), summary);
  if (refused !== undefined) throw skillLinkRefusal(folder, refused);
}

async function copyToLink(
  store: StudioSkillStore,
  links: StudioSkillLinks,
  name: string,
  folder: string,
  sourcePath: string,
  summary: string,
): Promise<void> {
  await exclusively(store, () => deleteFolders(store, name, [folder], summary));
  await createLink(store, links, folder, sourcePath, summary);
  await store.copies?.forget(name, [folder]);
}

function takenInAgents(dest: string, name: string): BrainOperationError {
  return operationProblem(
    409,
    'document-already-exists',
    `${dest} already holds something else named ${name}, so the skill was not moved. ${NOTHING_APPLIED}`,
  );
}

export function forkedCopy(title: string): BrainOperationError {
  return operationProblem(409, 'skill-forked', title);
}

function agentsFolderLinked(link: { readonly path: string; readonly target: string }) {
  return new BrainOperationError({
    status: 409,
    type: 'urn:openknowledge:error:skill-folder-linked',
    title: `${link.path} is a link to ${link.target}, so no skill can move into ${AGENTS_SKILLS_ROOT}. Remove the link ${link.path} first. ${NOTHING_APPLIED}`,
    options: { extensions: { link: link.path, target: link.target } },
  });
}

function changedWhileMoving(): BrainOperationError {
  return operationProblem(
    409,
    'concurrent-operation',
    `The skill changed while it was moving to ${AGENTS_SKILLS_ROOT}, so nothing was moved. Try again.`,
  );
}

function assertPlaceableInAgents(
  store: StudioSkillStore,
  links: StudioSkillLinks,
  name: string,
  from: string,
  occupant: 'none' | 'trashed' | 'to-be-trashed',
): void {
  const dest = hostFolder('agents', name);
  const linkList = links.list();
  const blocker = linkList.find((link) => dest.startsWith(`${link.path}/`));
  if (blocker !== undefined) throw agentsFolderLinked(blocker);
  refuseFileAbove(store, dest);
  if (occupant === 'to-be-trashed') return;
  const destReal = links.real(dest);
  if (
    linkList.some((link) => link.path === dest)
      ? destReal !== undefined && destReal !== from
      : store.paths().some((path) => path === dest || path.startsWith(`${dest}/`)) ||
        (occupant === 'none' && store.local?.diskSkillMd(dest) !== undefined)
  )
    throw takenInAgents(dest, name);
}

async function moveToAgents(
  store: StudioSkillStore,
  links: StudioSkillLinks,
  source: ServedSkill,
  scripts: boolean,
  summary: string,
  destTrashed = false,
): Promise<SkillInstallAnswer> {
  const { name, path: from } = source;
  const dest = hostFolder('agents', name);
  const fromHost = hostOf(from);
  const moving = fromHost !== 'agents';
  const others = source.copies.filter((folder) => folder !== from);
  const turned = moving ? [] : others;
  const hosts = [
    ...new Set([
      'agents',
      ...others.flatMap((folder) => hostOf(folder) ?? []),
      ...(moving && fromHost !== undefined ? [fromHost] : []),
      ...(store.catalog.skillLinks?.().linkedHosts.get(from) ?? []),
    ]),
  ];
  const done = {
    name,
    hosts,
    scripts,
    warnings: [],
    warningCodes: [],
    placedAt: null,
    sourceMovedTo: null,
  };
  if (!moving && turned.length === 0) return done;
  const destLink = links.list().some((link) => link.path === dest);
  if (moving) assertPlaceableInAgents(store, links, name, from, destTrashed ? 'trashed' : 'none');
  const documentsIn = (folder: string) =>
    store
      .documentPaths()
      .filter((path) => path.startsWith(`${folder}/`))
      .sort();
  const changed = [from, ...turned];
  const expectedHeads = [];
  const contents = new Map<string, string>();
  for (const path of changed.flatMap(documentsIn)) {
    const head = await store.readStoredHead(path);
    if (!head.ok) continue;
    contents.set(path, head.content);
    if (head.version !== undefined) expectedHeads.push({ name: path, version: head.version });
  }
  const filesOf = (folder: string) =>
    new Map(documentsIn(folder).map((path) => [path.slice(folder.length + 1), contents.get(path)]));
  const real = filesOf(from);
  const identical = (copy: string) => {
    const files = filesOf(copy);
    return (
      files.size === real.size &&
      [...real].every(([file, text]) => text !== undefined && files.get(file) === text)
    );
  };
  if (!turned.every(identical)) throw changedWhileMoving();
  const q = quoteForShell;
  const command = moving
    ? [
        `mkdir -p ${q(AGENTS_SKILLS_ROOT)}`,
        ...(destLink ? [`rm ${q(dest)}`] : []),
        `mv ${q(from)} ${q(dest)}`,
        `ln -s ${q(linkTarget(from, dest))} ${q(from)}`,
      ]
    : turned.flatMap((copy) => [
        `rm -rf ${q(copy)}`,
        `ln -s ${q(linkTarget(copy, from))} ${q(copy)}`,
      ]);
  try {
    await commit(store, ['set -e', ...command].join('\n'), summary, {
      expectedHeads,
      expectedFolders: [
        ...changed.map((folder) => ({
          path: folder,
          files: documentsIn(folder).map((path) => path.slice(folder.length + 1)),
        })),
        ...(moving ? [{ path: dest, files: [] }] : []),
      ],
    });
  } catch (error) {
    throw error instanceof StaleStagedWriteError ? changedWhileMoving() : error;
  }
  if (turned.length > 0)
    await placeCopies({ deleted: turned, kept: [] }, () => store.copies?.forget(name, turned));
  return moving ? { ...done, sourceMovedTo: dest } : done;
}

async function installThroughLinks(
  store: StudioSkillStore,
  links: StudioSkillLinks,
  request: SkillInstallRequest,
  source: ServedSkill,
  details: {
    readonly scripts: boolean;
    readonly warnings: string[];
    readonly warningCodes: SkillInstallWarningCode[];
    readonly leaveConflicts: boolean;
  },
): Promise<SkillInstallAnswer> {
  const { name } = request;
  const { scripts, warnings, warningCodes } = details;
  const summary = request.summary ?? `skill-install: ${name}`;
  const state: SkillLinkState = store.catalog.skillLinks?.() ?? {
    hostAliases: {},
    linkedHosts: new Map(),
  };
  const linked = new Set<string>(state.linkedHosts.get(source.path) ?? []);
  const copies = new Set(source.copies);
  const realFolder = (host: string) => {
    const alias = state.hostAliases[host];
    return alias === undefined ? hostFolder(host, name) : `${alias}/${name}`;
  };
  const present = (host: string) => {
    const folder = realFolder(host);
    return linked.has(host) || linked.has(hostOf(folder) ?? host) || copies.has(folder);
  };
  const done = () => ({
    name,
    hosts: [...[...copies].flatMap((folder) => hostOf(folder) ?? []), ...linked],
    scripts,
    warnings,
    warningCodes,
    placedAt: null,
    sourceMovedTo: null,
  });

  if (request.convert !== undefined) {
    const { target } = request.convert;
    const folder = realFolder(target);
    if (folder === source.path)
      throw operationProblem(
        400,
        'invalid-request',
        "That is the skill's own folder (the source); move the source instead of converting it.",
      );
    if (linked.has(target)) return done();
    if (!copies.has(folder)) {
      const forked = (await skillsNamed(store.catalog, name)).some((other) =>
        other.copies.includes(folder),
      );
      if (forked)
        throw forkedCopy(
          'This copy differs from the current source and was preserved. Inspect both versions before replacing or converting it.',
        );
      throw operationProblem(404, 'not-found', 'The skill is not installed there.');
    }
    await copyToLink(store, links, name, folder, source.path, summary);
    copies.delete(folder);
    linked.add(target);
    return done();
  }

  const relink = request.linkMode === true || request.mode === 'link';
  const wanted = request.targets === undefined ? undefined : new Set<string>(request.targets);
  const adds = [...(request.targets ?? request.add ?? [])];
  const removes = (
    wanted === undefined
      ? (request.remove ?? [])
      : SERVED_SKILL_ROOTS.map(({ host }) => host).filter((host) => !wanted.has(host))
  ).filter(present);
  for (const host of removes) {
    const alias = state.hostAliases[host];
    const root = SERVED_SKILL_ROOTS.find((entry) => entry.host === host)?.root;
    if (alias !== undefined && root !== undefined) throw folderLinked(host, root, alias, name);
  }
  const removed = removes.filter((host) => realFolder(host) !== source.path);
  const paths = store.paths();
  const added: string[] = [];
  const toLink: string[] = [];
  for (const host of adds) {
    const folder = realFolder(host);
    if (present(host)) {
      if (relink && copies.has(folder) && folder !== source.path) toLink.push(folder);
      continue;
    }
    if (added.includes(folder)) continue;
    if (
      paths.some((path) => path === folder || path.startsWith(`${folder}/`)) ||
      store.local?.diskSkillMd(folder) !== undefined
    ) {
      if (details.leaveConflicts) {
        warnings.push(skillFolderLeftAloneWarning(host, name));
        warningCodes.push('name_conflict');
        continue;
      }
      throw operationProblem(
        409,
        'document-already-exists',
        `${folder} already holds a different skill named ${name}.`,
      );
    }
    added.push(folder);
  }
  for (const folder of added) {
    await createLink(store, links, folder, source.path, summary);
    const host = hostOf(folder);
    if (host !== undefined) linked.add(host);
  }
  for (const folder of toLink) {
    await copyToLink(store, links, name, folder, source.path, summary);
    copies.delete(folder);
    const host = hostOf(folder);
    if (host !== undefined) linked.add(host);
  }
  const folders = removed.filter((host) => !linked.has(host)).map(realFolder);
  for (const host of removed.filter((host) => linked.has(host))) {
    await links.remove(hostFolder(host, name), summary);
    linked.delete(host);
  }
  if (folders.length > 0) {
    const removal = store.exclusive(async () => {
      await deleteFolders(store, name, folders, summary, added);
      await placeCopies(
        { ...(added.length > 0 ? { added } : {}), deleted: folders, kept: [] },
        () => store.copies?.forget(name, folders),
      );
    });
    if (removal === undefined)
      throw added.length > 0
        ? partiallyDeleted(name, [], folders, added, queueFull())
        : queueFull();
    await removal;
    for (const folder of folders) copies.delete(folder);
  }
  return done();
}

export async function duplicateStudioSkill(
  store: StudioSkillStore,
  request: SkillDuplicateRequest & { readonly folder?: string },
): Promise<SkillDuplicateSuccess> {
  brainScope(request.scope);
  newSkillName(request.toName, store.local);
  const source = await findSkill(store.catalog, {
    name: request.name,
    scope: 'project',
    ...(request.host === undefined ? {} : { host: request.host }),
    ...(request.folder === undefined ? {} : { folder: request.folder }),
  });
  const paths = store.paths();
  const folder = `${AGENTS_SKILLS_ROOT}/${request.toName}`;
  if (
    (await skillsNamed(store.catalog, request.toName)).length > 0 ||
    paths.some((path) => path === folder || path.startsWith(`${folder}/`))
  )
    throw operationProblem(
      409,
      'document-already-exists',
      `A brain skill named "${request.toName}" already exists.`,
    );
  const bundle = await store.catalog.readServedSkill(source.path);
  const skillMd = bundle?.files.find((file) => file.path === `${source.path}/SKILL.md`);
  if (!bundle || !skillMd) throw operationProblem(404, 'not-found', 'Skill not found.');
  const renamed = patchSkillMd(skillMd.text, { name: request.toName });
  if (!renamed.ok)
    throw new BrainOperationError({
      status: 400,
      type: 'urn:openknowledge:error:invalid-request',
      title:
        renamed.error.kind === 'parse_failed'
          ? `The frontmatter of ${request.name} could not be read, so no copy was written.`
          : `The frontmatter of ${request.name} could not take the new name, so no copy was written.`,
      options: {
        detail: `Duplicate failed (${describeFmEditError(renamed.error)}). The source "project:${request.name}" was not touched.`,
      },
    });
  await commit(
    store,
    copyCommands(bundle, folder, renamed.text).join('\n'),
    request.summary ?? `skill-duplicate: ${request.name} -> ${folder}`,
  );
  return { name: request.toName };
}

function partiallyDeleted(
  name: string,
  deleted: readonly string[],
  folders: readonly string[],
  added: readonly string[],
  cause: unknown,
  lostLinks: readonly string[] = [],
  trashEntryIds: readonly string[] = [],
): BrainOperationError {
  const kept = folders.filter((folder) => !deleted.includes(folder));
  const outcome =
    added.length > 0
      ? `Skill "${name}" was copied to ${added.join(', ')}, but ${kept.join(', ')} still has it.`
      : deleted.length > 0
        ? `Skill "${name}" was deleted from only some of its folders; ${kept.join(', ')} still has it.`
        : `Skill "${name}" was not deleted.`;
  return new BrainOperationError(
    {
      status: 500,
      type: 'urn:openknowledge:error:internal',
      title:
        lostLinks.length > 0
          ? `${outcome} The links ${lostLinks.join(', ')} were removed and could not be restored.`
          : outcome,
      options: {
        detail: problemDetail(cause),
        extensions: {
          committed: true,
          deleted,
          kept,
          ...(added.length > 0 ? { added } : {}),
          ...(lostLinks.length > 0 ? { lostLinks } : {}),
          ...(trashEntryIds.length > 0 ? { trashEntryIds } : {}),
        },
      },
    },
    { cause },
  );
}

async function deleteFolders(
  store: StudioSkillStore,
  name: string,
  folders: readonly string[],
  summary: string,
  added: readonly string[] = [],
  options: SkillFolderDeleteOptions = {},
  links?: StudioSkillLinks,
): Promise<SkillFolderDeletion[]> {
  const linkedPaths = links === undefined ? [] : linksInto(links, folders);
  const linked = links?.list().filter((link) => linkedPaths.includes(link.path)) ?? [];
  const deleted: string[] = [];
  const lost: string[] = [];
  const deletions: SkillFolderDeletion[] = [];
  try {
    for (const folder of folders) {
      const unlinked: (typeof linked)[number][] = [];
      const symlinksToRemove: (typeof linked)[number][] = [];
      try {
        for (const link of linked) {
          const real = links === undefined ? undefined : realTarget(links, link);
          if (real === undefined || !within(real, folder)) continue;
          if (options.ifMissing || options.expectedId) symlinksToRemove.push(link);
          else if (await links?.remove(link.path, summary)) unlinked.push(link);
        }
        const deletion = symlinksToRemove.length === 0 ? options : { ...options, symlinksToRemove };
        deletions.push(await store.documents.deleteFolder(folder, summary, deletion));
      } catch (error) {
        for (const link of unlinked) {
          const refused = await links
            ?.create(link.path, link.target, summary)
            .catch(() => 'failed');
          if (refused !== undefined) lost.push(link.path);
        }
        throw error;
      }
      deleted.push(folder);
    }
  } catch (error) {
    if (deleted.length === 0 && added.length === 0 && lost.length === 0) throw error;
    throw partiallyDeleted(
      name,
      deleted,
      folders,
      added,
      error,
      lost,
      deletions.flatMap((deletion) => deletion.trashEntryId ?? []),
    );
  }
  return deletions;
}

export async function deleteStudioSkill(
  store: StudioSkillStore,
  query: {
    readonly name: string;
    readonly scope: string;
    readonly host?: string;
    readonly summary?: string;
  },
): Promise<SkillDeleteSuccess> {
  brainScope(query.scope);
  const skills = await skillsNamed(store.catalog, query.name);
  if (skills.length === 0 && !wellFormedSkillName(query.name))
    throw operationProblem(400, 'invalid-request', 'Invalid skill name.');
  const { host } = query;
  const links = store.links;
  const summary = historyMessage(query.summary, `skill-delete: ${query.name}`);
  const folders =
    host === undefined && !isProtectedSkillName(query.name)
      ? (skills[0]?.copies ?? [])
      : skills
          .flatMap((skill) => skill.copies)
          .filter((folder) => host === undefined || hostOf(folder) === host);
  if (host !== undefined && folders.length === 0) {
    const root = SERVED_SKILL_ROOTS.find((entry) => entry.host === host)?.root;
    const link = links
      ?.list()
      .find((entry) => root !== undefined && entry.path === `${root}/${query.name}`);
    if (link === undefined || !(await links?.remove(link.path, summary)))
      throw operationProblem(404, 'not-found', 'Skill not found.');
    return { existed: true, path: link.path, warnings: [] };
  }
  const path = folders[0] ?? skills[0]?.path ?? `${AGENTS_SKILLS_ROOT}/${query.name}`;
  await exclusively(store, async () => {
    await deleteFolders(store, query.name, folders, summary, [], {}, links);
    if (folders.length === 0) await store.copies?.forget(query.name);
    else
      await placeCopies({ deleted: folders, kept: [] }, () =>
        store.copies?.forget(query.name, folders),
      );
  });
  return { existed: folders.length > 0, path, warnings: [] };
}

function copyKeptWarning(name: string, folder: string, was: string): string {
  return `${name} still exists in ${posix.dirname(folder)}; it was made outside the skills API and was not ${was}.`;
}

export async function skillCopyFolders(catalog: SkillCatalog, name: string): Promise<string[]> {
  return (await skillsNamed(catalog, name)).flatMap((skill) => skill.copies);
}

function otherCopies(skills: readonly ServedSkill[], preferred: string): string[] {
  return skills.flatMap((skill) => skill.copies).filter((folder) => folder !== preferred);
}

export async function deleteSkillCopy(
  store: StudioSkillStore,
  name: string,
  copy: { readonly folder: string; readonly id: string } | undefined,
  ifMissing?: () => Error,
): Promise<{
  readonly existed: boolean;
  readonly deletion?: SkillFolderDeletion;
  readonly keptWarnings: string[];
}> {
  const skills = await skillsNamed(store.catalog, name);
  const missing = () => {
    if (!wellFormedSkillName(name))
      throw operationProblem(400, 'invalid-request', 'Invalid skill name.');
    if (ifMissing) throw ifMissing();
    return { existed: false, keptWarnings: [] };
  };
  if (copy === undefined || !skills.some((skill) => skill.copies.includes(copy.folder)))
    return missing();
  const { folder, id } = copy;
  const [deletion] = await exclusively(store, async () => {
    const deletions = await deleteFolders(
      store,
      name,
      [folder],
      `skill-delete: ${name}`,
      [],
      { includeTrashEntry: true, expectedId: id, ...(ifMissing && { ifMissing }) },
      store.links,
    );
    if (deletions[0]?.ok === false) return deletions;
    await placeCopies({ deleted: [folder], kept: [] }, () => store.copies?.forget(name, [folder]));
    return deletions;
  });
  if (deletion?.ok === false) return missing();
  return {
    existed: true,
    ...(deletion === undefined ? {} : { deletion }),
    keptWarnings: otherCopies(skills, folder).map((kept) => copyKeptWarning(name, kept, 'deleted')),
  };
}

function notForked(name: string): BrainOperationError {
  return new BrainOperationError({
    status: 409,
    type: 'urn:openknowledge:error:not-forked',
    title: `${name} has no differing copy, so there is nothing to resolve.`,
  });
}

function forkStopped(
  name: string,
  dest: string,
  kept: string,
  losers: readonly string[],
  trashEntryIds: readonly string[],
  cause: unknown,
): CommittedChangeError {
  const problem = cause instanceof BrainOperationError ? cause.problem : undefined;
  const entries = trashEntryIds.length === 0 ? '' : `, as ${trashEntryIds.join(', ')}`;
  const moved = kept === dest;
  const where = moved
    ? `${name} is in ${dest}.`
    : `${name} is still in ${kept}: move it to ${AGENTS_SKILLS_ROOT} with brains_skills_moveToAgents.`;
  const unlinked = losers
    .filter((folder) => folder !== dest)
    .map((folder) => ` ${moved ? '' : 'After that move, '}${folder} still needs a link to ${dest}.`)
    .join('');
  return new CommittedChangeError(
    new BrainOperationError(
      {
        status: problem?.status ?? 500,
        type: problem?.type ?? 'urn:openknowledge:error:storage-error',
        title: `The other copies of ${name} (${losers.join(', ')}) went to the trash${entries}, and then the change stopped. ${where}${unlinked} To go back, restore a copy with brains_trash_restore.`,
        options: { extensions: { committed: true } },
      },
      { cause },
    ),
    'skill-fork-move',
    { trashEntryIds },
  );
}

export async function resolveStudioSkillFork(
  store: StudioSkillStore,
  request: { readonly name: string; readonly keep: string },
): Promise<{ readonly trashEntryIds: string[]; readonly warnings: Warning[] }> {
  writableName(request.name, store.local);
  const { name, keep } = request;
  const links = store.links;
  if (links === undefined)
    throw operationProblem(
      400,
      'invalid-request',
      'This brain has no link support, so a fork cannot be resolved here.',
    );
  const skills = await skillsNamed(store.catalog, name);
  if (skills.length === 0) throw operationProblem(404, 'not-found', 'Skill not found.');
  if (skills.length === 1) throw notForked(name);
  const winner = skills.find((skill) => skill.copies.some((copy) => hostOf(copy) === keep));
  if (winner === undefined)
    throw operationProblem(
      400,
      'invalid-request',
      `${keep} holds no copy of ${name}; keep one of ${skills.flatMap((skill) => skill.copies.flatMap((copy) => hostOf(copy) ?? [])).join(', ')}.`,
    );
  const summary = `skill-resolve-fork: ${name} keeps ${keep}`;
  const dest = hostFolder('agents', name);
  const kept = winner.copies.find((copy) => hostOf(copy) === keep) ?? winner.path;
  const losers = skills.flatMap((skill) => skill.copies).filter((folder) => folder !== kept);
  if (kept !== dest)
    assertPlaceableInAgents(
      store,
      links,
      name,
      kept,
      [dest, links.real(dest)].some((path) => path !== undefined && losers.includes(path))
        ? 'to-be-trashed'
        : 'none',
    );
  const deletions = await exclusively(store, () => deleteFolders(store, name, losers, summary));
  const trashEntryIds = deletions.flatMap((deletion) => deletion.trashEntryId ?? []);
  try {
    await store.copies?.forget(name, losers);
    if (kept !== dest) {
      const [moving] = await skillsNamed(store.catalog, name);
      if (moving === undefined) throw changedWhileMoving();
      await moveToAgents(store, links, moving, false, summary, losers.includes(dest));
    }
  } catch (error) {
    throw forkStopped(name, dest, kept, losers, trashEntryIds, error);
  }
  const warnings: Warning[] = [];
  for (const folder of losers.filter((folder) => folder !== dest)) {
    try {
      await createLink(store, links, folder, dest, summary);
    } catch (error) {
      warnings.push({
        code: 'skill_copy_not_replaced',
        detail: `${folder} could not be replaced by a link to ${dest} (${problemDetail(error)}); its copy is in the trash.`,
      });
    }
  }
  return { trashEntryIds, warnings };
}

function inlineSkill(request: SkillInlineImportRequest): MarketplaceSkill | undefined {
  if (request.files === undefined) return undefined;
  if (request.skill === undefined)
    throw operationProblem(400, 'invalid-request', 'An inline skill bundle needs a skill name.');
  for (const file of request.files) assertBundlePath(file.path);
  if (!request.files.some((file) => file.path === 'SKILL.md'))
    throw operationProblem(400, 'invalid-request', 'An inline skill bundle needs a SKILL.md.');
  const encoder = new TextEncoder();
  return {
    name: request.skill,
    files: request.files.map((file) => ({ path: file.path, bytes: encoder.encode(file.text) })),
  };
}

async function acquiredSkill(
  transports: SkillFetchTransports,
  request: BrainSkillImportRequest,
): Promise<MarketplaceSkill> {
  const skill =
    inlineSkill(request) ?? (await acquireStudioSkill(transports, request.source, request.skill));
  importableName(skill.name, request.files === undefined ? request.source : undefined);
  for (const file of skill.files) assertBundlePath(file.path);
  return skill;
}

async function importSuccess(
  request: BrainSkillImportRequest,
  skill: MarketplaceSkill,
  path: string,
  outcome: { readonly created: boolean; readonly alreadyImported: boolean; readonly linked?: true },
  recorded?: {
    readonly contentHash: string;
    readonly warnings: readonly string[];
    readonly warningCodes?: SkillImportAnswer['warningCodes'];
  },
): Promise<SkillImportAnswer> {
  const decoded = [...skill.files]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((file) => `${file.path}\n${new TextDecoder().decode(file.bytes)}\n`);
  return {
    name: skill.name,
    path,
    ...outcome,
    collisionRenamedFrom: null,
    provenance: {
      source: request.source,
      ref: null,
      contentHash: recorded?.contentHash ?? (await skillFileDigest(decoded.join(''))),
      publisher: null,
    },
    warnings: [...(recorded?.warnings ?? [])],
    warningCodes: [...(recorded?.warningCodes ?? [])],
  };
}

type BaselineRefusal = Extract<SkillBaselineResult, { readonly ok: false }>['reason'];

const BASELINE_REFUSALS: Readonly<
  Record<BaselineRefusal, { readonly cause: string; readonly recordedOnRetry: boolean }>
> = {
  'too-large': {
    cause: 'it is larger than version history keeps',
    recordedOnRetry: false,
  },
  'skill-not-found': {
    cause: 'the skill could not be found again to record it',
    recordedOnRetry: false,
  },
  unsettled: {
    cause: 'the brain had not finished storing its files',
    recordedOnRetry: true,
  },
  inconsistent: {
    cause: 'its stored files changed while they were being recorded',
    recordedOnRetry: true,
  },
  'storage-failed': {
    cause: 'version history could not be written',
    recordedOnRetry: true,
  },
};

interface ImportBaseline {
  readonly baselineRef?: string;
  readonly warnings: readonly string[];
  readonly warningCodes: readonly SkillImportWarningCode[];
}

async function takeBaseline(
  store: StudioSkillStore,
  request: SkillBaselineRequest,
): Promise<{ readonly baselineRef: string } | { readonly refused: BaselineRefusal } | undefined> {
  if (store.recordBaseline === undefined || store.provenance === undefined) return undefined;
  const baseline = await store.recordBaseline(request);
  return baseline.ok ? { baselineRef: baseline.baselineRef } : { refused: baseline.reason };
}

async function recordImportBaseline(
  store: StudioSkillStore,
  name: string,
  folder: string,
  importAgain: string,
): Promise<ImportBaseline> {
  const baseline = await takeBaseline(store, { name, folder, trigger: 'import' });
  if (baseline === undefined) return { warnings: [], warningCodes: [] };
  if ('baselineRef' in baseline)
    return { baselineRef: baseline.baselineRef, warnings: [], warningCodes: [] };
  const refusal = BASELINE_REFUSALS[baseline.refused];
  const next = refusal.recordedOnRetry
    ? `To record it, ${importAgain}.`
    : 'Importing it again will not record it.';
  return {
    warnings: [
      `${name} was imported, but its installed version was not recorded because ${refusal.cause}, so it cannot be reverted to its installed version. ${next}`,
    ],
    warningCodes: ['skill_baseline_not_recorded'],
  };
}

export async function recordMoveBaseline(
  store: StudioSkillStore,
  name: string,
  folder: string,
): Promise<{ readonly baselineRef?: string; readonly warning?: string }> {
  const baseline = await takeBaseline(store, { name, folder, trigger: 'move' });
  if (baseline === undefined) return {};
  if ('baselineRef' in baseline) return { baselineRef: baseline.baselineRef };
  return {
    warning: `${name} moved into the brain, but its installed version was not recorded because ${BASELINE_REFUSALS[baseline.refused].cause}, so it cannot be reverted to its installed version.`,
  };
}

function withBaseline(record: SkillImportRecord, baseline: ImportBaseline): SkillImportRecord {
  return baseline.baselineRef === undefined
    ? record
    : { ...record, baselineRef: baseline.baselineRef };
}

function importAgainStep(name: string, replaced: boolean): string {
  return replaced ? 'import it again with replace' : `delete "${name}" and import it again`;
}

async function recordImport(
  store: StudioSkillStore,
  record: SkillImportRecord,
  folder: string,
  importAgain: string,
): Promise<readonly string[]> {
  try {
    await store.provenance?.imported(record, folder);
    return [];
  } catch (error) {
    return [
      `The skill was imported, but where it came from could not be recorded (${problemDetail(error)}), so it cannot be updated from its source. To record its source, ${importAgain}.`,
    ];
  }
}

async function earlierImport(
  store: StudioSkillStore,
  request: BrainSkillImportRequest,
  contentHash: string,
  folder: string | undefined,
): Promise<ServedSkill | undefined> {
  if (request.replace === true) return undefined;
  const name = await store.provenance?.importedByHash(contentHash);
  return name === undefined ? undefined : existingImport(store, name, folder);
}

function alreadyExists(name: string, path: string): BrainOperationError {
  return operationProblem(
    409,
    'document-already-exists',
    `A skill named ${name} already exists at ${path}. Import with replace to overwrite it.`,
  );
}

const log = getLogger('skills');

function destinationChanged(): BrainOperationError {
  return operationProblem(
    409,
    'concurrent-operation',
    'The destination skill changed during import.',
  );
}

function staleAsChanged(error: unknown): unknown {
  return error instanceof StaleStagedWriteError ? destinationChanged() : error;
}

async function discardStaging(
  store: StudioSkillStore,
  target: string,
  dest: string,
  error: unknown,
): Promise<never> {
  try {
    await commit(store, `rm -rf ${quoteForShell(target)}`, `skill-import-cleanup: ${target}`);
  } catch (cleanup) {
    const problem = error instanceof BrainOperationError ? error.problem : undefined;
    throw stoppedImport(
      `${problem?.title ?? 'The import stopped.'} The staged copy could not be removed and is left at ${target}.`,
      { stagingPath: target, path: `${dest}/SKILL.md` },
      error,
      cleanup,
      problem,
    );
  }
  throw error;
}

function stoppedImport(
  title: string,
  report: Readonly<Record<string, unknown>>,
  cause: unknown,
  step: unknown = cause,
  problem?: BrainProblem,
): CommittedChangeError {
  log.error({ event: 'skill-import.stopped', err: step, ...report }, `[skills] ${title}`);
  return new CommittedChangeError(
    new BrainOperationError(
      {
        status: problem?.status ?? 500,
        type: problem?.type ?? 'urn:openknowledge:error:storage-error',
        title,
        options: { extensions: { committed: true } },
      },
      { cause },
    ),
    'skill-companions',
    report,
  );
}

type Listing =
  | { readonly outcome: 'listed' | 'unsettled' | 'unlisted' }
  | { readonly outcome: 'unreadable'; readonly error: unknown };

async function settleAndList(
  store: StudioSkillStore,
  settle: () => Promise<boolean>,
  dest: string,
  companions: readonly string[],
): Promise<Listing> {
  try {
    if (!(await settle())) return { outcome: 'unsettled' };
    const listed = new Set(
      (await store.catalog.readServedSkill(dest))?.skill.files.map((file) => file.path),
    );
    return companions.every((path) => listed.has(`${dest}/${path}`))
      ? { outcome: 'listed' }
      : { outcome: 'unlisted' };
  } catch (error) {
    return { outcome: 'unreadable', error };
  }
}

function unconfirmedFiles(dest: string, listing: Listing): unknown {
  if (listing.outcome === 'unreadable') return listing.error;
  if (listing.outcome === 'unsettled') return brainNotInSync();
  return new Error(`${dest} files are not listed yet`);
}

async function replaceThroughAside(
  store: StudioSkillStore,
  move: {
    readonly dest: string;
    readonly target: string;
    readonly summary: string;
    readonly settleProjection: () => Promise<boolean>;
    readonly companions: readonly string[];
    readonly publishedPages: readonly string[];
  },
): Promise<void> {
  const { dest, target, summary } = move;
  const aside = `${posix.dirname(dest)}/ok-replaced-${crypto.randomUUID()}`;
  const emptyDest = { expectedFolders: [{ path: dest, files: [] }] };
  const manifest = skillDocumentPath(dest, 'SKILL.md');
  const head = await store.readStoredHead(manifest);
  if (!head.ok || head.version === undefined)
    return discardStaging(store, target, dest, destinationChanged());
  try {
    await commit(store, `mv ${quoteForShell(dest)} ${quoteForShell(aside)}`, summary, {
      expectedHeads: [{ name: manifest, version: head.version }],
    });
  } catch (error) {
    if (!store.paths().some((path) => path.startsWith(`${aside}/`)))
      return discardStaging(store, target, dest, staleAsChanged(error));
  }
  try {
    if (!(await move.settleProjection())) throw brainNotInSync();
    await commit(store, `mv ${quoteForShell(target)} ${quoteForShell(dest)}`, summary, {
      ...emptyDest,
      publishedPages: move.publishedPages,
    });
  } catch (error) {
    try {
      await commit(
        store,
        `mv ${quoteForShell(aside)} ${quoteForShell(dest)}`,
        `skill-import-restore: ${dest}`,
        emptyDest,
      );
    } catch (restore) {
      throw stoppedImport(
        `The previous ${dest} could not be put back. It is kept at ${aside}, and the new copy is at ${target}.`,
        { stagingPath: target, previousPath: aside, path: `${dest}/SKILL.md` },
        error,
        restore,
      );
    }
    return discardStaging(store, target, dest, staleAsChanged(error));
  }
  const listing = await settleAndList(store, move.settleProjection, dest, move.companions);
  if (listing.outcome !== 'listed')
    throw stoppedImport(
      `The new ${dest} is in place, but the brain folder has not confirmed its files yet. The previous copy is kept at ${aside}.`,
      { previousPath: aside, path: `${dest}/SKILL.md`, listing: listing.outcome },
      unconfirmedFiles(dest, listing),
    );
  try {
    await commit(store, `rm -rf ${quoteForShell(aside)}`, summary);
  } catch (error) {
    throw stoppedImport(
      `The new ${dest} is in place, but the previous copy could not be removed and is left at ${aside}.`,
      { previousPath: aside, path: `${dest}/SKILL.md` },
      error,
    );
  }
}

function bundleCompanions(
  store: StudioSkillStore,
  skill: MarketplaceSkill,
): MarketplaceSkill['files'] {
  const tooLarge = `${skill.name} exceeds the skill serving limits.`;
  if (skill.files.length > SKILL_SERVE_MAX_FILES) throw payloadTooLarge(tooLarge);
  const bytes = skill.files.reduce((size, file) => size + file.bytes.byteLength, 0);
  if (bytes > SKILL_SERVE_MAX_BYTES)
    throw payloadTooLarge(tooLarge, { bytes, maxBytes: SKILL_SERVE_MAX_BYTES });
  for (const file of skill.files) folderNamesBundleFile(store, file.path);
  const companions = skill.files.filter(isSkillCompanionFile);
  if (companions.some((file) => file.path === 'SKILL.md'))
    throw operationProblem(400, 'invalid-request', 'SKILL.md must contain UTF-8 text.');
  if (companions.length > 0 && store.writeSkillAsset === undefined)
    throw operationProblem(
      501,
      'not-implemented',
      'This brain cannot store skill companion files.',
    );
  return companions;
}

async function writeImportedBundle(
  store: StudioSkillStore,
  skill: MarketplaceSkill,
  companions: MarketplaceSkill['files'],
  existing: ServedSkill | undefined,
  dest: string,
  requestSummary: string | undefined,
  claimEmpty: boolean,
): Promise<void> {
  const staged = companions.length > 0;
  const target = staged ? `${posix.dirname(dest)}/ok-import-${crypto.randomUUID()}` : dest;
  const command = importCommand(
    target,
    skill,
    staged || !existing ? [] : store.paths(),
    new Set(companions.map((file) => file.path)),
    new Set(existing?.files.filter((file) => file.kind === 'asset').map((file) => file.path) ?? []),
  );
  if (command.length > IMPORT_SCRIPT_MAX_CHARS)
    throw payloadTooLarge(`${skill.name} is too large to import.`);
  const summary = requestSummary ?? `skill-import: ${dest}`;
  const claim =
    claimEmpty && existing === undefined
      ? { expectedFolders: [{ path: dest, files: [] }] }
      : undefined;
  await commit(store, command, summary, staged ? undefined : claim);
  if (!staged) return;
  const settleProjection = existing === undefined ? undefined : store.settleProjection;
  const companionPaths = companions.map((file) => file.path);
  const stagedPages = new Set<string>(store.documentPaths());
  const publishedPages = skill.files
    .filter((file) => file.bytes.byteLength > 0 && stagedPages.has(`${target}/${file.path}`))
    .map((file) => `${dest}/${file.path}`);
  try {
    for (const file of companions)
      await store.writeSkillAsset?.(`${target}/${file.path}`, file.bytes);
    const current = await store.catalog.readServedSkill(dest);
    if (JSON.stringify(current?.skill.files) !== JSON.stringify(existing?.files))
      throw destinationChanged();
    if (settleProjection === undefined)
      await commit(
        store,
        `set -e\n${existing ? `rm -rf ${quoteForShell(dest)}\n` : ''}mv ${quoteForShell(target)} ${quoteForShell(dest)}`,
        summary,
        { ...claim, publishedPages },
      );
  } catch (error) {
    return discardStaging(store, target, dest, error);
  }
  if (settleProjection !== undefined) {
    await replaceThroughAside(store, {
      dest,
      target,
      summary,
      settleProjection,
      companions: companionPaths,
      publishedPages,
    });
    return;
  }
  if (store.settleProjection === undefined) return;
  const listing = await settleAndList(store, store.settleProjection, dest, companionPaths);
  if (listing.outcome !== 'listed')
    log.warn(
      {
        event: 'skill-import.unconfirmed',
        dest,
        listing: listing.outcome,
        err: unconfirmedFiles(dest, listing),
      },
      '[skills] the imported skill is in place, but the project folder has not confirmed its files yet',
    );
}

async function fetchFromSource(
  fetch: () => Promise<AcquiredSourceSkills>,
): Promise<AcquiredSourceSkills> {
  try {
    return await fetch();
  } catch (error) {
    throw sourceFetchFailed(error);
  }
}

async function existingImport(
  store: StudioSkillStore,
  name: string,
  folder: string | undefined,
): Promise<ServedSkill | undefined> {
  const found = await skillsNamed(store.catalog, name);
  if (folder === undefined) return found[0];
  const path = realFolder(store, `${folder}/${name}`);
  return found.find((skill) => skill.path === path);
}

async function linkToSameSkill(
  store: StudioSkillStore,
  skill: MarketplaceSkill,
  folder: string,
  summary: string,
  sameAs: readonly MarketplaceSkill[] = [],
): Promise<string | undefined> {
  const { links } = store;
  if (links === undefined) return undefined;
  const named = await skillsNamed(store.catalog, skill.name);
  const [first] = named;
  if (first === undefined) return undefined;
  const hashes = new Set([skill, ...sameAs].map((candidate) => bundleHash(candidate.files)));
  for (const other of named) {
    const stored = await storedSkillContentHash(store, other.path);
    if (stored === undefined || !hashes.has(stored)) continue;
    await createLink(
      store,
      links,
      realFolder(store, `${folder}/${skill.name}`),
      other.path,
      summary,
    );
    return other.path;
  }
  throw operationProblem(
    409,
    'document-already-exists',
    `${first.path} already holds a different skill named ${skill.name}. Nothing was written.`,
  );
}

function realFolder(store: StudioSkillStore, path: string): string {
  return store.links?.real(path) ?? path;
}

function bulkRowError(error: unknown): string {
  const cause = error instanceof CommittedChangeError ? error.cause : error;
  const message =
    cause instanceof BrainOperationError
      ? (cause.problem.options?.detail ?? cause.problem.title)
      : cause instanceof Error
        ? cause.message
        : String(cause);
  if (!(error instanceof CommittedChangeError)) return message;
  const left = [error.extensions.stagingPath, error.extensions.previousPath].filter(
    (path): path is string => typeof path === 'string' && !message.includes(path),
  );
  return left.length === 0
    ? message
    : `${message} The partial change is left at ${left.join(' and ')}.`;
}

function sourceFetchFailed(error: unknown): unknown {
  if (
    error instanceof WebsiteSkillPolicyError ||
    error instanceof SkillNotFoundError ||
    error instanceof SkillRegistryUnreachableError ||
    error instanceof SkillSubpathNotFoundError ||
    !(error instanceof SkillFetchError)
  )
    return skillSourceProblem(error);
  return new BrainOperationError(
    {
      status: 400,
      type: 'urn:openknowledge:error:invalid-request',
      title: 'Could not fetch source.',
      options: { detail: error.message },
    },
    { cause: error },
  );
}

function pathTaken(name: string, path: string): BrainOperationError {
  return operationProblem(
    409,
    'document-already-exists',
    `${path} already exists and is not a skill, so the name ${name} is taken. Nothing was written.`,
  );
}

function destinationTaken(): BrainOperationError {
  return operationProblem(
    409,
    'concurrent-operation',
    'Another import took the skill folder while this one was writing. Nothing was written; try again.',
  );
}

async function importSourceSkill(
  store: StudioSkillStore,
  request: BrainSkillImportRequest,
  acquired: AcquiredSourceSkills,
  requested: string,
  folder?: string,
): Promise<SkillImportAnswer> {
  const result = acquired.results.get(requested);
  if (result === undefined || result.kind === 'not-found')
    throw namedSkillMissing(result?.name ?? requested, result?.available);
  if (result.kind === 'failed') throw sourceFetchFailed(result.error);
  const source = result.skill;
  const provenance = {
    source: request.source,
    ...(acquired.ref === undefined ? {} : { ref: acquired.ref }),
    contentHash: source.contentHash,
    ...(acquired.publisher === undefined ? {} : { publisher: acquired.publisher }),
  };
  const answeredProvenance = {
    ...provenance,
    ref: acquired.ref ?? null,
    publisher: acquired.publisher ?? null,
  };
  const earlier = await earlierImport(store, request, source.contentHash, folder);
  if (earlier !== undefined)
    return {
      name: earlier.name,
      path: `${earlier.path}/SKILL.md`,
      created: false,
      alreadyImported: true,
      collisionRenamedFrom: null,
      provenance: answeredProvenance,
      warnings: [],
      warningCodes: [],
    };
  const home = folder ?? AGENTS_SKILLS_ROOT;
  const existing = await existingImport(store, source.name, folder);
  if (existing !== undefined && request.replace !== true)
    throw alreadyExists(source.name, existing.path);
  if (existing === undefined && folder !== undefined) {
    const { skill, composedSkill } = composeSourceSkill(source.name, source);
    const linked = await linkToSameSkill(
      store,
      skill,
      folder,
      request.summary ?? `skill-import: ${folder}/${source.name}`,
      [composedSkill],
    );
    if (linked !== undefined)
      return {
        name: source.name,
        path: `${linked}/SKILL.md`,
        created: false,
        alreadyImported: false,
        linked: true,
        collisionRenamedFrom: null,
        provenance: answeredProvenance,
        warnings: [],
        warningCodes: [],
      };
  }
  const { name } = source;
  importableName(name, request.source);
  const composed = composeSourceSkill(name, source);
  const { skill } = composed;
  const companions = bundleCompanions(store, skill);
  const dest = existing?.path ?? realFolder(store, `${home}/${name}`);
  if (existing === undefined && store.paths().some((path) => path.startsWith(`${dest}/`)))
    throw pathTaken(name, dest);
  try {
    await writeImportedBundle(store, skill, companions, existing, dest, request.summary, true);
  } catch (error) {
    if (!(error instanceof StaleStagedWriteError)) throw error;
    throw destinationTaken();
  }
  const importAgain = importAgainStep(name, existing !== undefined);
  const baseline = await recordImportBaseline(store, name, dest, importAgain);
  const recorded = await recordImport(
    store,
    withBaseline(
      {
        ...provenance,
        name,
        files: source.files.map((file) => file.path),
        skill: source.upstreamSkill,
        ...(source.subpath === undefined ? {} : { subpath: source.subpath }),
      },
      baseline,
    ),
    dest,
    importAgain,
  );
  return {
    name,
    path: `${dest}/SKILL.md`,
    created: existing === undefined,
    alreadyImported: false,
    collisionRenamedFrom: null,
    provenance: answeredProvenance,
    warnings: [
      ...composed.warnings,
      ...baseline.warnings,
      ...recorded,
      ...composed.frontmatterWarnings.map(({ detail }) => detail),
    ],
    warningCodes: [
      ...composed.warningCodes,
      ...baseline.warningCodes,
      ...recorded.map(() => SOURCE_NOT_RECORDED),
      ...composed.frontmatterWarnings.map(({ code }) => code),
    ],
  };
}

async function importSourceSkillsBulk(
  store: StudioSkillStore,
  local: LocalSkillImports,
  request: SkillsImportBulkRequest,
): Promise<SkillsImportBulkAnswer> {
  const requested = [...new Set(request.skills)];
  const acquired = await fetchFromSource(() => local.sources.acquire(request.source, requested));
  const results: SkillsImportBulkAnswer['results'] = [];
  for (const name of requested) {
    const result = acquired.results.get(name);
    if (
      result === undefined ||
      result.kind === 'not-found' ||
      (result.kind === 'failed' &&
        result.error instanceof SkillFetchError &&
        !(result.error instanceof WebsiteSkillPolicyError))
    ) {
      results.push({ requested: name, status: 'not-found', warnings: [], warningCodes: [] });
      continue;
    }
    try {
      const imported = await importSourceSkill(
        store,
        {
          scope: 'project',
          source: request.source,
          skill: name,
          ...(request.summary === undefined ? {} : { summary: request.summary }),
        },
        acquired,
        name,
      );
      results.push({
        requested: name,
        status: imported.alreadyImported ? 'already-imported' : 'imported',
        name: imported.name,
        warnings: imported.warnings,
        warningCodes: imported.warningCodes,
      });
    } catch (error) {
      log.warn({ skill: name, err: error }, '[skills] a bulk import row failed');
      results.push({
        requested: name,
        status: 'failed',
        error: bulkRowError(error),
        warnings: [],
        warningCodes: [],
      });
    }
  }
  const count = (status: string) => results.filter((result) => result.status === status).length;
  return {
    results,
    imported: count('imported'),
    alreadyImported: count('already-imported'),
    failed: count('failed') + count('not-found'),
  };
}

export async function importStudioSkill(
  store: StudioSkillStore,
  transports: SkillFetchTransports,
  request: BrainSkillImportRequest,
): Promise<SkillImportAnswer> {
  brainScope(request.scope);
  const folder = request.path === undefined ? undefined : importFolder(request.path);
  const local = store.localImports;
  if (local !== undefined && request.files === undefined) {
    const requested = request.skill ?? UNNAMED_SOURCE_SKILL;
    const acquired = await fetchFromSource(() =>
      local.sources.acquire(request.source, request.skill === undefined ? [] : [request.skill]),
    );
    return importSourceSkill(store, request, acquired, requested, folder);
  }
  const acquired = await acquiredSkill(transports, request);
  let decoded: Awaited<ReturnType<typeof decodeSkillCompanions>>;
  try {
    decoded = await decodeSkillCompanions(request.files ?? [], request.companions ?? []);
  } catch (error) {
    throw operationProblem(
      400,
      'invalid-request',
      error instanceof Error ? error.message : 'Invalid companion bytes.',
    );
  }
  if (decoded.length > 0 && request.files === undefined)
    throw operationProblem(
      400,
      'invalid-request',
      'Companions require an ordinary inline skill bundle.',
    );
  const skill = { ...acquired, files: [...acquired.files, ...decoded] };
  const companions = bundleCompanions(store, skill);
  const contentHash = store.provenance?.bundleHash(skill.files);
  if (contentHash !== undefined) {
    const earlier = await earlierImport(store, request, contentHash, folder);
    if (earlier !== undefined)
      return importSuccess(
        request,
        { ...skill, name: earlier.name },
        `${earlier.path}/SKILL.md`,
        { created: false, alreadyImported: true },
        { contentHash, warnings: [] },
      );
  }
  const existing = await existingImport(store, skill.name, folder);
  if (existing && request.replace !== true) throw alreadyExists(skill.name, existing.path);
  if (existing === undefined && folder !== undefined) {
    const linked = await linkToSameSkill(
      store,
      skill,
      folder,
      request.summary ?? `skill-import: ${folder}/${skill.name}`,
    );
    if (linked !== undefined)
      return importSuccess(
        request,
        skill,
        `${linked}/SKILL.md`,
        { created: false, alreadyImported: false, linked: true },
        contentHash === undefined ? undefined : { contentHash, warnings: [] },
      );
  }
  const dest = existing?.path ?? realFolder(store, `${folder ?? AGENTS_SKILLS_ROOT}/${skill.name}`);
  await writeImportedBundle(store, skill, companions, existing, dest, request.summary, false);
  if (contentHash === undefined) {
    return importSuccess(request, skill, `${dest}/SKILL.md`, {
      created: existing === undefined,
      alreadyImported: false,
    });
  }
  const importAgain = importAgainStep(skill.name, existing !== undefined);
  const baseline = await recordImportBaseline(store, skill.name, dest, importAgain);
  const recorded = await recordImport(
    store,
    withBaseline(
      {
        name: skill.name,
        source: request.source,
        contentHash,
        files: skill.files.map((file) => file.path).filter((path) => path !== 'SKILL.md'),
        ...(request.skill === undefined ? {} : { skill: request.skill }),
      },
      baseline,
    ),
    dest,
    importAgain,
  );
  return importSuccess(
    request,
    skill,
    `${dest}/SKILL.md`,
    { created: existing === undefined, alreadyImported: false },
    {
      contentHash,
      warnings: [...baseline.warnings, ...recorded],
      warningCodes: [...baseline.warningCodes, ...recorded.map(() => SOURCE_NOT_RECORDED)],
    },
  );
}

export async function importStudioSkillsBulk(
  store: StudioSkillStore,
  transports: SkillFetchTransports,
  request: SkillsImportBulkRequest,
): Promise<SkillsImportBulkAnswer> {
  brainScope(request.scope);
  if (store.localImports !== undefined)
    return importSourceSkillsBulk(store, store.localImports, request);
  const results: SkillsImportBulkAnswer['results'] = [];
  for (const requested of request.skills) {
    try {
      const { name } = await importStudioSkill(store, transports, {
        scope: 'project',
        source: request.source,
        skill: requested,
      });
      results.push({ requested, status: 'imported', name, warnings: [], warningCodes: [] });
    } catch (error) {
      if (!(error instanceof BrainOperationError)) throw error;
      results.push({
        requested,
        status: 'failed',
        error: error.problem.title,
        warnings: [],
        warningCodes: [],
      });
    }
  }
  const imported = results.filter((result) => result.status === 'imported').length;
  return { results, imported, alreadyImported: 0, failed: results.length - imported };
}

type ReimportStore = StudioSkillStore & { readonly provenance: StudioSkillProvenance };

export function reimportsFromSource(
  store: StudioSkillStore,
): store is ReimportStore & { readonly localImports: LocalSkillImports } {
  return store.provenance !== undefined && store.localImports !== undefined;
}

function recordsProvenance(store: StudioSkillStore): store is ReimportStore {
  return store.provenance !== undefined;
}

type SourceUpdates = LocalSkillImports['sources']['update'];

function marketplaceUpdates(
  transports: SkillFetchTransports,
  hash: StudioSkillProvenance['bundleHash'],
): SourceUpdates {
  return async (source, wanted) => {
    const results = new Map<string, SourceSkillResult>();
    for (const want of wanted) {
      try {
        const fetched = await acquireStudioSkill(transports, source, want.recordedSkill);
        const manifest = fetched.files.find((file) => file.path === 'SKILL.md');
        if (manifest === undefined) {
          results.set(want.name, { kind: 'not-found', name: want.name });
          continue;
        }
        const skillMd = new TextDecoder().decode(manifest.bytes);
        results.set(want.name, {
          kind: 'skill',
          skill: {
            name: want.name,
            description: '',
            skillMd,
            body: stripFrontmatter(skillMd).body,
            files: fetched.files.filter((file) => file !== manifest),
            contentHash: hash(fetched.files),
            upstreamSkill: fetched.name,
          },
        });
      } catch (error) {
        results.set(want.name, { kind: 'failed', error });
      }
    }
    return { results };
  };
}

function sourceUpdates(
  store: ReimportStore,
  transports: SkillFetchTransports | undefined,
): SourceUpdates | undefined {
  if (store.localImports !== undefined) return store.localImports.sources.update;
  return transports === undefined
    ? undefined
    : marketplaceUpdates(transports, (files) => store.provenance.bundleHash(files));
}

function upstreamBundle(
  store: StudioSkillStore,
  name: string,
  upstream: SourceSkill,
): ReturnType<typeof composeSourceSkill> {
  if (store.localImports !== undefined) return composeSourceSkill(name, upstream);
  const kept = keepUpstreamSkillMd(upstream.skillMd, name, upstream.description);
  const skillMd = kept.kind === 'kept' ? kept.text : upstream.skillMd;
  const skill: MarketplaceSkill = {
    name,
    files: [{ path: 'SKILL.md', bytes: new TextEncoder().encode(skillMd) }, ...upstream.files],
  };
  for (const file of skill.files) assertBundlePath(file.path);
  return {
    skill,
    composedSkill: skill,
    warnings: [],
    warningCodes: [],
    frontmatterWarnings: frontmatterNotKept(
      kept.kind === 'unkeepable'
        ? { code: 'skill_frontmatter_not_updated', detail: nameNotSetWarning(name, kept.problem) }
        : undefined,
    ),
  };
}

function skillNotInstalled(): BrainOperationError {
  return new BrainOperationError({
    status: 404,
    type: 'urn:openknowledge:error:not-found',
    title: 'Skill is not installed.',
    options: { detail: 'SKILL_ABSENT' },
  });
}

function skillNotImported(): BrainOperationError {
  return new BrainOperationError({
    status: 400,
    type: 'urn:openknowledge:error:invalid-request',
    title: 'This skill has no recorded import source to update from.',
    options: { detail: 'NOT_IMPORTED' },
  });
}

function upstreamGone(available: readonly string[] | undefined): BrainOperationError {
  return new BrainOperationError({
    status: 404,
    type: 'urn:openknowledge:error:not-found',
    title: 'Could not locate this skill in its source anymore.',
    ...(available === undefined || available.length === 0
      ? {}
      : { options: { detail: available.join(', ') } }),
  });
}

function wantedFrom(name: string, entry: SkillLockEntry): SourceSkillWanted {
  return {
    name,
    ...(entry.skill === undefined ? {} : { recordedSkill: entry.skill }),
    ...(entry.subpath === undefined ? {} : { recordedFolder: entry.subpath }),
  };
}

type UpstreamPick =
  | { readonly kind: 'skill'; readonly skill: SourceSkill }
  | { readonly kind: 'gone'; readonly available?: readonly string[] };

function pickUpstream(acquired: AcquiredSourceSkills, name: string): UpstreamPick {
  const result = acquired.results.get(name);
  if (result?.kind === 'skill') return result;
  if (result?.kind === 'failed') throw sourceFetchFailed(result.error);
  return {
    kind: 'gone',
    ...(result?.available === undefined ? {} : { available: result.available }),
  };
}

type FrontmatterWarning = {
  readonly code: 'skill_frontmatter_not_updated' | 'skill_frontmatter_keys_dropped';
  readonly detail: string;
};

function frontmatterNotKept(warning: FrontmatterWarning | undefined): FrontmatterWarning[] {
  return warning === undefined ? [] : [warning];
}

function composeSourceSkill(name: string, source: SourceSkill) {
  const composed = composeSkillContent({
    name,
    body: source.body,
    frontmatter: {
      name,
      description: source.description,
      ...(source.pack === undefined ? {} : { metadata: { pack: source.pack } }),
    },
  });
  if (!composed.ok) throw operationProblem(400, 'invalid-request', composed.error.message);
  const upstream = keepUpstreamSkillMd(source.skillMd, name, source.description);
  const skillMd = upstream.kind === 'kept' ? upstream.text : composed.content;
  const settled = validateSkillMdFrontmatter(skillMd, name);
  if (!settled.ok) throw operationProblem(400, 'invalid-request', settled.error.message);
  const bundle = (manifest: string): MarketplaceSkill => ({
    name,
    files: [{ path: 'SKILL.md', bytes: new TextEncoder().encode(manifest) }, ...source.files],
  });
  const skill = bundle(skillMd);
  for (const file of skill.files) assertBundlePath(file.path);
  return {
    skill,
    composedSkill: bundle(composed.content),
    warnings: composed.warnings,
    warningCodes: composed.warningCodes,
    frontmatterWarnings: frontmatterNotKept(
      upstream.kind === 'unkeepable'
        ? {
            code: 'skill_frontmatter_keys_dropped',
            detail: keysNotKeptWarning(name, upstream.problem),
          }
        : undefined,
    ),
  };
}

const UPDATE_AGAIN = 'update it from its source again';

type ReimportLockOutcome =
  | { readonly recorded: true }
  | { readonly recorded: false; readonly warning: string };

async function recordReimport(
  store: ReimportStore,
  name: string,
  entry: SkillLockEntry,
  record: SkillReimportRecord,
  folder: string,
): Promise<ReimportLockOutcome> {
  try {
    await store.provenance.reimported(name, entry, record, folder);
    return { recorded: true };
  } catch (error) {
    return {
      recorded: false,
      warning: `${name} was updated, but its new version could not be recorded (${problemDetail(error)}), so it will keep offering this update. To record it, ${UPDATE_AGAIN}.`,
    };
  }
}

function updateBaselineWarning(
  name: string,
  entry: SkillLockEntry,
  refused: BaselineRefusal,
  lock: ReimportLockOutcome,
): string {
  const refusal = BASELINE_REFUSALS[refused];
  const fallback =
    entry.baselineRef === undefined
      ? 'so it still cannot be reverted'
      : 'so a revert still restores the version recorded before this update';
  const step = lock.recorded
    ? `delete "${name}" and import it again from ${sourceWithoutCredentials(entry.source)}`
    : UPDATE_AGAIN;
  const next = refusal.recordedOnRetry
    ? `To record it, ${step}.`
    : 'Updating it again will not record it.';
  return `${name} was updated, but its updated version was not recorded because ${refusal.cause}, ${fallback}. ${next}`;
}

function assertForkUpdatePaths(store: StudioSkillStore, folder: string, skill: MarketplaceSkill) {
  const paths = store.paths().filter((path) => path.startsWith(`${folder}/`));
  const folders = new Set(store.folderPaths?.());
  for (const file of skill.files) {
    const target = `${folder}/${file.path}`;
    if (
      folders.has(target) ||
      paths.some(
        (path) =>
          path.startsWith(`${target}/`) || (target.startsWith(`${path}/`) && !folders.has(path)),
      )
    )
      throw operationProblem(
        409,
        'document-already-exists',
        `Updating ${target} would replace a local file or folder. Move it and try again.`,
      );
  }
}

async function refreshStudioSkill(
  store: StudioSkillStore,
  refresh: {
    readonly installed: ServedSkill;
    readonly skill: MarketplaceSkill;
    readonly removed: readonly string[];
    readonly summary: string;
  },
): Promise<void> {
  const { installed, skill } = refresh;
  const folder = installed.path;
  const companions = bundleCompanions(store, skill);
  const companionPaths = companions.map((file) => file.path);
  const written = skill.files.map((file) => `${folder}/${file.path}`);
  const removed = new Set(refresh.removed.map((path) => `${folder}/${path}`));
  const paths = store.paths();
  const replaced = [
    ...paths.filter(
      (path) =>
        removed.has(path) || written.some((file) => file === path || file.startsWith(`${path}/`)),
    ),
    ...written.filter((file) => paths.some((path) => path.startsWith(`${file}/`))),
  ];
  const command = importCommand(
    folder,
    skill,
    replaced,
    new Set(companionPaths),
    new Set(installed.files.filter((file) => file.kind === 'asset').map((file) => file.path)),
  );
  if (command.length > IMPORT_SCRIPT_MAX_CHARS)
    throw payloadTooLarge(`${skill.name} is too large to import.`);
  await commit(store, command, refresh.summary);
  for (const file of companions)
    await store.writeSkillAsset?.(`${folder}/${file.path}`, file.bytes);
  if (store.settleProjection === undefined) return;
  const listing = await settleAndList(store, store.settleProjection, folder, companionPaths);
  if (listing.outcome !== 'listed')
    log.warn(
      {
        event: 'skill-reimport.unconfirmed',
        folder,
        listing: listing.outcome,
        err: unconfirmedFiles(folder, listing),
      },
      '[skills] the updated skill is in place, but the project folder has not confirmed its files yet',
    );
}

async function refreshFromUpstream(
  store: ReimportStore,
  update: {
    readonly name: string;
    readonly installed: ServedSkill;
    readonly preferred: boolean;
    readonly entry: SkillLockEntry;
    readonly upstream: SourceSkill;
    readonly ref: string | undefined;
    readonly dryRun?: boolean;
    readonly summary?: string;
  },
): Promise<SkillReimportSuccess> {
  const { name, entry, upstream } = update;
  const current = await selectStudioSkill(store.catalog, {
    name,
    scope: 'project',
    folder: update.installed.path,
  });
  if (!current || current.preferred !== update.preferred) throw destinationChanged();
  const installed = current.skill;
  const source = sourceWithoutCredentials(entry.source);
  const upstreamFiles = upstream.files.map((file) => file.path);
  const fork = current.preferred ? undefined : upstreamBundle(store, name, upstream);
  const local = fork
    ? await storedSkillBundle(store, installed.path, new Set(upstreamFiles))
    : await store.provenance.storedSkill(installed.path);
  if (fork) {
    if (!local)
      throw operationProblem(
        503,
        'storage-error',
        `Could not read all files in ${installed.path}. Check the files and try again.`,
      );
    assertForkUpdatePaths(store, installed.path, fork.skill);
  }
  const { upToDate, removedUpstream } = fork
    ? { upToDate: local?.contentHash === bundleHash(fork.skill.files), removedUpstream: [] }
    : planReimportDiff({
        upstreamHash: upstream.contentHash,
        upstreamFiles,
        entry,
        local: local ?? null,
      });
  if (upToDate) return { name, updated: false, source };
  if (update.dryRun === true) {
    const gitTracked = await store.provenance.gitTracked(installed.path);
    return {
      name,
      updated: true,
      source,
      localBody: stripFrontmatter(local?.skillMd ?? '').body,
      upstreamBody: upstream.body,
      ...(gitTracked === undefined ? {} : { gitTracked }),
    };
  }
  const composed = fork ?? upstreamBundle(store, name, upstream);
  await refreshStudioSkill(store, {
    installed,
    skill: composed.skill,
    removed: removedUpstream,
    summary: update.summary ?? `skill-reimport: ${source} -> ${installed.path}`,
  });
  const warnings = codedStudioWarnings(
    composed.warnings,
    composed.warningCodes,
    'skill_body_too_long',
  );
  if (fork)
    return {
      name,
      updated: true,
      source,
      ...replyWarnings([...warnings, ...composed.frontmatterWarnings]),
    };
  const baseline = await takeBaseline(store, {
    name,
    folder: installed.path,
    trigger: 'reimport',
  });
  const lock = await recordReimport(
    store,
    name,
    entry,
    {
      contentHash: upstream.contentHash,
      files: upstreamFiles,
      ...(update.ref === undefined ? {} : { ref: update.ref }),
      ...(upstream.folder === undefined ? {} : { folder: upstream.folder }),
      ...(baseline !== undefined && 'baselineRef' in baseline
        ? { baselineRef: baseline.baselineRef }
        : {}),
    },
    installed.path,
  );
  return {
    name,
    updated: true,
    source,
    ...replyWarnings([
      ...warnings,
      ...(baseline !== undefined && 'refused' in baseline
        ? [
            {
              code: 'skill_baseline_not_recorded' as const,
              detail: updateBaselineWarning(name, entry, baseline.refused, lock),
            },
          ]
        : []),
      ...(lock.recorded
        ? []
        : [{ code: 'skill_update_not_recorded' as const, detail: lock.warning }]),
      ...composed.frontmatterWarnings,
    ]),
  };
}

export async function reimportStudioSkill(
  store: StudioSkillStore,
  request: SkillReimportRequest & { readonly folder?: string },
  transports?: SkillFetchTransports,
): Promise<SkillReimportSuccess> {
  brainScope(request.scope);
  updatableName(request.name, store.local);
  const selected = await selectStudioSkill(store.catalog, {
    name: request.name,
    scope: 'project',
    folder: request.folder,
  });
  if (!selected) throw skillNotInstalled();
  const { skill: installed, preferred } = selected;
  if (!recordsProvenance(store)) throw skillNotImported();
  const recorded = await store.provenance.recordedSource(request.name, installed.path);
  if (recorded === null) throw skillNotImported();
  const { entry } = recorded;
  updatableSource(request.name, entry.source);
  const update = sourceUpdates(store, transports);
  if (update === undefined) throw skillNotImported();
  const acquired = await fetchFromSource(() =>
    update(recorded.fetchFrom, [wantedFrom(request.name, entry)]),
  );
  const upstream = pickUpstream(acquired, request.name);
  if (upstream.kind === 'gone') throw upstreamGone(upstream.available);
  return refreshFromUpstream(store, {
    name: request.name,
    installed,
    preferred,
    entry,
    upstream: upstream.skill,
    ref: acquired.ref,
    ...(request.dryRun === undefined ? {} : { dryRun: request.dryRun }),
    ...(request.summary === undefined ? {} : { summary: request.summary }),
  });
}

function reimportRow(
  requested: string,
  status: SkillReimportBulkRow['status'],
  source?: string,
  error?: string,
): SkillReimportBulkRow {
  return {
    requested,
    status,
    ...(source === undefined ? {} : { source }),
    warnings: [],
    warningCodes: [],
    ...(error === undefined ? {} : { error }),
  };
}

function reimportTally(results: readonly SkillReimportBulkRow[]): SkillsReimportBulkAnswer {
  const count = (status: SkillReimportBulkRow['status']) =>
    results.filter((result) => result.status === status).length;
  return {
    results: [...results],
    updated: count('updated'),
    upToDate: count('up-to-date'),
    failed: count('failed') + count('not-found'),
  };
}

export async function reimportStudioSkillsBulk(
  store: StudioSkillStore,
  request: SkillsReimportBulkRequest,
  transports?: SkillFetchTransports,
): Promise<SkillsReimportBulkAnswer> {
  brainScope(request.scope);
  const update = recordsProvenance(store) ? sourceUpdates(store, transports) : undefined;
  if (!recordsProvenance(store) || update === undefined)
    return reimportTally(
      request.names.map((name) =>
        reimportRow(
          name,
          'failed',
          undefined,
          'Skills in a brain store record no upstream to update from.',
        ),
      ),
    );
  const requested = [...new Set(request.names)];
  const results: SkillReimportBulkRow[] = [];
  const writable: string[] = [];
  const recorded = new Map<string, { installed: ServedSkill; source: RecordedSkillSource }>();
  for (const name of requested) {
    try {
      updatableName(name, store.local);
    } catch (error) {
      const reason = isValidAgentSkillName(name) ? bulkRowError(error) : 'INVALID_NAME';
      results.push(reimportRow(name, 'failed', undefined, reason));
      continue;
    }
    const [installed] = await skillsNamed(store.catalog, name);
    const source =
      installed === undefined ? null : await store.provenance.recordedSource(name, installed.path);
    if (installed !== undefined && source !== null) {
      try {
        updatableSource(name, source.entry.source);
      } catch (error) {
        results.push(reimportRow(name, 'failed', undefined, bulkRowError(error)));
        continue;
      }
      recorded.set(name, { installed, source });
    }
    writable.push(name);
  }
  const { bySource, unrecorded } = groupReimportNamesBySource(
    writable,
    (name) => recorded.get(name)?.source.entry ?? null,
  );
  for (const name of unrecorded) results.push(reimportRow(name, 'not-found'));
  for (const group of bySource) {
    const members = group.names.flatMap((name) => {
      const found = recorded.get(name);
      return found === undefined ? [] : [{ name, ...found }];
    });
    const [first] = members;
    if (first === undefined) continue;
    let acquired: AcquiredSourceSkills;
    try {
      acquired = await fetchFromSource(() =>
        update(
          first.source.fetchFrom,
          members.map(({ name, source }) => wantedFrom(name, source.entry)),
        ),
      );
    } catch (error) {
      log.warn(
        { event: 'skill-reimport.source-failed', source: group.source, err: error },
        '[skills] a bulk update could not fetch one source; the other sources continue',
      );
      for (const { name } of members)
        results.push(reimportRow(name, 'failed', group.source, bulkRowError(error)));
      continue;
    }
    for (const { name, installed, source } of members) {
      const { entry } = source;
      try {
        const upstream = pickUpstream(acquired, name);
        if (upstream.kind === 'gone') {
          results.push(reimportRow(name, 'not-found', entry.source));
          continue;
        }
        const updated = await refreshFromUpstream(store, {
          name,
          installed,
          preferred: true,
          entry,
          upstream: upstream.skill,
          ref: acquired.ref,
          ...(request.summary === undefined ? {} : { summary: request.summary }),
        });
        results.push({
          requested: name,
          status: updated.updated ? 'updated' : 'up-to-date',
          source: updated.source,
          ...legacyReimportWarnings(updated.warnings ?? []),
        });
      } catch (error) {
        log.warn(
          { event: 'skill-reimport.row-failed', skill: name, err: error },
          '[skills] a bulk update row failed',
        );
        results.push(reimportRow(name, 'failed', entry.source, bulkRowError(error)));
      }
    }
  }
  return reimportTally(results);
}

function noBaseline(title: string): BrainOperationError {
  return new BrainOperationError({
    status: 400,
    type: 'urn:openknowledge:error:invalid-request',
    title,
    options: { detail: 'NO_BASELINE' },
  });
}

export async function revertImportedSkill(
  store: StudioSkillStore,
  request: { readonly name: string; readonly summary?: string; readonly folder?: string },
): Promise<SkillRevertSuccess> {
  writableName(request.name, store.local);
  const [installed] =
    request.folder === undefined
      ? await skillsNamed(store.catalog, request.name)
      : [
          await findSkill(store.catalog, {
            name: request.name,
            scope: 'project',
            folder: request.folder,
          }),
        ];
  if (installed === undefined) throw skillNotInstalled();
  const recorded = await store.provenance?.recordedSource(request.name, installed.path);
  const baselineRef = recorded?.entry.baselineRef;
  if (baselineRef === undefined || store.readBaseline === undefined)
    throw noBaseline('This skill has no recorded install baseline to revert to.');
  const baseline = await store.readBaseline({ baselineRef });
  if (!baseline.ok)
    throw noBaseline(
      "This skill's install baseline is not in this brain's history, so there is nothing to revert to.",
    );
  const restored = await revertStudioSkill(store, {
    name: request.name,
    ...(request.folder === undefined ? {} : { folder: request.folder }),
    skillMd: baseline.skillMd,
    files: baseline.files,
    summary: historyMessage(request.summary, `skill-revert: ${request.name} @ ${baselineRef}`),
  });
  return {
    name: request.name,
    baselineRef,
    restoredFiles: restored.restoredFiles,
    ...replyWarnings(restored.warnings),
  };
}
