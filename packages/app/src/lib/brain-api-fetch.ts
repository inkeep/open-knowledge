import { decodeWholeFileUtf8 } from '@inkeep/openknowledge-core/asset-type';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { parseFrontmatterRecord } from '@inkeep/openknowledge-core/frontmatter/record';
import type { LocalEndpointClient } from '@inkeep/openknowledge-core/local-api';
import {
  type BrainAuthorizationRefusalReason,
  classifyPublicApiError,
  FILE_LIST_MAX_LIMIT,
  knownRows,
  OPERATION_REFUSAL_PROBLEM_TYPES,
  type OperationRefusalReason,
  type PublicApiClient,
  type PublicApiErrorKind,
  type PublicApiOutputs,
  publicApiCallMayHaveApplied,
  publicApiCallNotSent,
  ReadableTrashEntrySchema,
  readBrainSkill,
} from '@inkeep/openknowledge-core/public-api';
import {
  hyphenated,
  type LinkReport,
  type ProblemType,
  ProblemTypeSchema,
  SkillHostIdArgSchema,
  type SkillImportBulkResult,
  type SkillReimportBulkResult,
} from '@inkeep/openknowledge-core/schemas/api';
import { encodeSkillCompanion } from '@inkeep/openknowledge-core/skills-catalog/companion-bytes';
import {
  locateServedSkillPath,
  SKILL_COMPANION_TEXT_MAX_BYTES,
} from '@inkeep/openknowledge-core/skills-catalog/served-skill';
import {
  ownerOf,
  skillsShSkillLinks,
} from '@inkeep/openknowledge-core/skills-catalog/source-fields';
import { runUpload } from '@inkeep/openknowledge-core/uploads';
import { t } from '@lingui/core/macro';
import { cloudUploadClient } from '@/editor/image-upload/cloud-upload-queue';
import { linkedAsset } from '@/lib/asset-read';
import {
  BrainApiUnavailableError,
  connectBrainApi,
  requirePublicApiClient,
} from '@/lib/brain-api-support';
import { brainRefusalCopy } from '@/lib/brain-refusal-copy';
import {
  storedSkillContent,
  storedSkillImport,
  storedSkillPut,
  storedSkillsList,
  storedWarnings,
} from '@/lib/brain-skill-answers';
import { fetchWithinScope } from '@/lib/client-fetch';
import {
  brainSetupUnavailableCopy,
  cloudActionOfflineCopy,
  isCloudBrain,
} from '@/lib/cloud-connection-copy';
import { deviceSkills } from '@/lib/device-skills';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { resolveErrorMessage } from '@/lib/error-state';
import { linkOnlyDeletableMessage } from '@/lib/file-op-gating';
import { folderSyncPausedReason } from '@/lib/folder-sync-refusal';
import { nextPageQuery, readListPages } from '@/lib/list-pages';
import { appliedBeforeFailing } from '@/lib/parse-api-error';
import { presentedPendingBrain } from '@/lib/pending-brain-presentation';
import {
  type BrainRequestScope,
  connectPublicApi,
  endedScopeInFlight,
  sendWithinScope,
} from '@/lib/public-api-client';
import {
  failedOpenWriteGuidance,
  openingWriteGuidance,
  publicApiWriteDidNotApply,
  refusedAfterFailedOpen,
  refusedWhileOpening,
  warnUnreadablePublicApiResponse,
  writeOutcomeUnknown,
} from '@/lib/public-api-failure';
import {
  clientOutdatedGuidance,
  unconfirmedFileChangeGuidance,
  unreadableAnswerGuidance,
} from '@/lib/public-api-guidance';
import { globalSkillPathHost } from '@/lib/skill-scope';

type SkillSaveTarget =
  | { kind: 'document'; id: string; ifMatch?: string }
  | { kind: 'asset'; id: string; ifMatch: string };

export interface SkillFileAttempt {
  readonly idempotencyKey: string;
  retry?: 'revalidate' | 'replay';
  directory?: string;
  save?: SkillSaveTarget;
  move?: { kind: 'document' | 'asset'; id: string; path: string };
}

export interface UndoAttempt {
  readonly idempotencyKey: string;
  documentId?: string;
}

type Body = Record<string, unknown> & { fileAttempt?: SkillFileAttempt; undoAttempt?: UndoAttempt };
type Api = PublicApiClient['brains'];
type CallOptions = { readonly signal?: AbortSignal };
type Operation = (
  api: Api,
  brainId: string,
  query: URLSearchParams,
  body: Body,
  options: CallOptions,
  scope: BrainRequestScope | undefined,
) => Promise<unknown>;

const TRANSPORT_FIELDS = new Set([
  'scope',
  'agentId',
  'agentName',
  'colorSeed',
  'clientName',
  'clientVersion',
  'label',
]);

function fields(body: Body): Body {
  return Object.fromEntries(Object.entries(body).filter(([key]) => !TRANSPORT_FIELDS.has(key)));
}

function importFields(body: Body): Body {
  const { install: _install, path: _path, ...rest } = fields(body);
  return rest;
}

function queried(query: URLSearchParams, names: readonly string[]): Body {
  const picked: Body = {};
  for (const name of names) {
    const value = query.get(name);
    if (value !== null) picked[name] = value;
  }
  return picked;
}

const ref = (brainId: string, input: Body) => ({ brainId, ...input }) as never;

type ProblemSlug = ProblemType extends `urn:openknowledge:error:${infer Slug}` ? Slug : never;

const AUTHORIZATION_TYPES: Readonly<Record<BrainAuthorizationRefusalReason, ProblemSlug>> = {
  credential: 'auth-failed',
  permission: 'forbidden',
  superseded: 'identity-unavailable',
  stale: 'identity-unavailable',
};

const STATUS_TYPES: Readonly<Record<number, ProblemSlug>> = {
  401: 'auth-failed',
  403: 'forbidden',
  404: 'not-found',
  429: 'rate-limited',
  504: 'api-timeout',
};

interface Refusal {
  readonly status: number;
  readonly message: string;
  readonly type: ProblemSlug;
  readonly data: Readonly<Record<string, unknown>>;
}

const PROBLEM_TYPE_PREFIX = 'urn:openknowledge:error:';

function knownProblemSlug(type: unknown): ProblemSlug | undefined {
  const parsed = ProblemTypeSchema.safeParse(type);
  return parsed.success
    ? (parsed.data.slice(PROBLEM_TYPE_PREFIX.length) as ProblemSlug)
    : undefined;
}

function problemTypeOf(status: number, data: Readonly<Record<string, unknown>>): ProblemSlug {
  if (status === 404 && data.resource === 'document') return 'document-not-found';
  const carried = knownProblemSlug(data.type);
  if (carried !== undefined) return carried;
  const { reason } = data;
  if (typeof reason === 'string' && Object.hasOwn(OPERATION_REFUSAL_PROBLEM_TYPES, reason))
    return OPERATION_REFUSAL_PROBLEM_TYPES[reason as OperationRefusalReason];
  if (typeof reason === 'string' && Object.hasOwn(AUTHORIZATION_TYPES, reason))
    return AUTHORIZATION_TYPES[reason as BrainAuthorizationRefusalReason];
  return STATUS_TYPES[status] ?? (status < 500 ? 'invalid-request' : 'internal');
}

function refusalOf(error: unknown): Refusal | undefined {
  const failure = classifyPublicApiError(error);
  if (
    failure.source !== 'api' &&
    !(failure.source === 'client' && failure.kind === 'invalid-request')
  )
    return undefined;
  const raw =
    failure.cause !== undefined
      ? failure.data
      : error instanceof Error && 'data' in error
        ? error.data
        : undefined;
  const answered = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const data =
    'laterCause' in failure && failure.laterCause !== undefined
      ? { ...answered, laterCause: failure.laterCause }
      : answered;
  return {
    status: failure.status,
    message:
      failure.kind === 'client-outdated'
        ? clientOutdatedGuidance()
        : refusedAfterFailedOpen(error)
          ? failedOpenWriteGuidance()
          : refusedWhileOpening(error)
            ? openingWriteGuidance()
            : (brainRefusalCopy(error) ?? (error instanceof Error ? error.message : String(error))),
    data,
    type:
      failure.kind === 'client-outdated' ? 'client-outdated' : problemTypeOf(failure.status, data),
  };
}

const REQUEST_WIDE_FAILURES: ReadonlySet<PublicApiErrorKind> = new Set([
  'unauthorized',
  'forbidden',
  'rate-limited',
  'unavailable',
  'storage-full',
  'client-outdated',
]);

function failedRow(requested: string, error: string) {
  return { requested, status: 'failed' as const, error, warnings: [], warningCodes: [] };
}

type SkillImporter = (input: Body) => Promise<{ readonly name: string }>;

async function importEach(importOne: SkillImporter, body: Body, options: CallOptions) {
  const { skills = [], ...rest } = importFields(body) as Body & { skills?: readonly string[] };
  const results: SkillImportBulkResult[] = [];
  let stoppedAt: { readonly skill: string; readonly reason: string } | undefined;
  for (const requested of skills) {
    if (stoppedAt !== undefined) {
      const { skill: failedSkill, reason } = stoppedAt;
      results.push(failedRow(requested, t`Not attempted after ${failedSkill} failed: ${reason}`));
      continue;
    }
    try {
      const { name } = await importOne({ ...rest, skill: requested });
      results.push({
        requested,
        status: 'imported',
        name,
        warnings: [],
        warningCodes: [],
      });
    } catch (error) {
      const refusal = refusalOf(error);
      const reason = refusal?.message ?? resolveErrorMessage(error, String(error));
      results.push(failedRow(requested, reason));
      if (refusal === undefined || REQUEST_WIDE_FAILURES.has(classifyPublicApiError(error).kind))
        stoppedAt = { skill: requested, reason };
    }
  }
  options.signal?.throwIfAborted();
  const imported = results.filter((result) => result.status === 'imported').length;
  return { results, imported, alreadyImported: 0, failed: results.length - imported };
}

interface ReimportAnswer {
  readonly updated: boolean;
  readonly source: string;
  readonly warnings?: Parameters<typeof storedWarnings>[0];
}

async function reimportEach(
  names: readonly string[],
  reimport: (name: string) => Promise<ReimportAnswer>,
  signal?: AbortSignal,
) {
  const results: SkillReimportBulkResult[] = [];
  let stoppedAt: { readonly skill: string; readonly reason: string } | undefined;
  for (const requested of new Set(names)) {
    if (stoppedAt !== undefined) {
      const { skill: failedSkill, reason } = stoppedAt;
      results.push(failedRow(requested, t`Not attempted after ${failedSkill} failed: ${reason}`));
      continue;
    }
    try {
      const { updated, source, warnings } = await reimport(requested);
      results.push({
        requested,
        status: updated ? 'updated' : 'up-to-date',
        source,
        ...(storedWarnings(warnings) as Pick<SkillReimportBulkResult, 'warnings' | 'warningCodes'>),
      });
    } catch (error) {
      const refusal = refusalOf(error);
      if (refusal?.type === 'not-found') {
        results.push({ requested, status: 'not-found', warnings: [], warningCodes: [] });
        continue;
      }
      const reason = refusal?.message ?? resolveErrorMessage(error, String(error));
      results.push(failedRow(requested, reason));
      if (refusal === undefined || REQUEST_WIDE_FAILURES.has(classifyPublicApiError(error).kind))
        stoppedAt = { skill: requested, reason };
    }
  }
  signal?.throwIfAborted();
  const count = (status: SkillReimportBulkResult['status']) =>
    results.filter((result) => result.status === status).length;
  return {
    results,
    updated: count('updated'),
    upToDate: count('up-to-date'),
    failed: count('failed') + count('not-found'),
  };
}

async function resolveRef(api: Api, brainId: string, name: string, options: CallOptions) {
  try {
    const skill = await readBrainSkill(api.skills, ref(brainId, { name }), options);
    return { kind: 'local', scope: 'project', name, dir: skill.path.replace(/\/SKILL\.md$/, '') };
  } catch (error) {
    if (refusalOf(error)?.status === 404) return { kind: 'none' };
    throw error;
  }
}

async function differingCopyRefusal(
  api: Api,
  brainId: string,
  name: unknown,
  host: unknown,
  options: CallOptions,
): Promise<Response | null> {
  if (typeof host !== 'string') return null;
  const skill = await readBrainSkill(api.skills, ref(brainId, { name }), options).catch(
    (error: unknown) => {
      if (refusalOf(error)?.status === 404) return null;
      throw error;
    },
  );
  return skill === null ? null : skillCopyRefusal(skill, host);
}

async function shownCopyFolder(
  api: Api,
  brainId: string,
  name: unknown,
  host: unknown,
  options: CallOptions,
): Promise<{ readonly folderId?: string } | Response> {
  if (typeof host !== 'string') return {};
  const skill = await readBrainSkill(api.skills, ref(brainId, { name }), options).catch(
    (error: unknown) => {
      if (refusalOf(error)?.status === 404) return null;
      throw error;
    },
  );
  if (skill === null) return {};
  const shown =
    locateServedSkillPath(skill.path)?.host === host
      ? skill.path
      : skill.forks.find((fork) => fork.host === host)?.path;
  if (shown === undefined) return skillCopyGone();
  const copy = shown.replace(/\/SKILL\.md$/u, '');
  const folder = await api.folders
    .lookup({ brainId, path: copy }, options)
    .catch((error: unknown) => {
      const refusal = refusalOf(error);
      if (refusal?.status === 404 && refusal.data.resource === 'folder') return null;
      throw error;
    });
  return folder === null || folder.path !== copy ? skillCopyGone() : { folderId: folder.id };
}

function skillCopyGone() {
  return problemResponse({
    status: 409,
    message: t`That copy changed or is gone, so nothing was changed. Refresh and try again.`,
    type: 'invalid-request',
    data: {},
  });
}

function skillCopyRefusal(skill: PublicApiOutputs['brains']['skills']['get'], host: unknown) {
  if (typeof host !== 'string' || locateServedSkillPath(skill.path)?.host === host) return null;
  const folder = skill.path.split('/').slice(0, -2).join('/');
  if (!skill.forks.some((fork) => fork.host === host)) return skillCopyGone();
  return problemResponse({
    status: 409,
    message: t`This skill has a different copy in ${folder}. Rename or delete that copy first.`,
    type: 'invalid-request',
    data: {},
  });
}

async function skillWritePath(api: Api, brainId: string, body: Body, options: CallOptions) {
  const { fileAttempt, name, host } = body;
  const within = (directory: string) => (path: unknown) => `${directory}/${String(path)}`;
  if (fileAttempt?.retry === 'replay' && fileAttempt.directory !== undefined)
    return within(fileAttempt.directory);
  const skill = await lookupNotSent(readBrainSkill(api.skills, ref(brainId, { name }), options));
  const refusal = skillCopyRefusal(skill, host);
  if (refusal !== null) return refusal;
  const directory = skill.path.replace(/\/SKILL\.md$/, '');
  if (fileAttempt?.directory !== undefined && fileAttempt.directory !== directory)
    return skillFileChanged();
  if (fileAttempt !== undefined) fileAttempt.directory = directory;
  return within(directory);
}

async function sendSkillWrite<T>(attempt: SkillFileAttempt | undefined, send: () => Promise<T>) {
  if (attempt === undefined || attempt.retry === 'replay') return send();
  attempt.retry = 'replay';
  try {
    return await send();
  } catch (error) {
    if (publicApiWriteDidNotApply(classifyPublicApiError(error))) attempt.retry = 'revalidate';
    throw error;
  }
}

function notFound(error: unknown): boolean {
  return refusalOf(error)?.status === 404;
}

function failedRead(response: Response) {
  return problemResponse({
    status: response.status,
    message: `HTTP ${response.status}`,
    type: response.status === 404 ? 'not-found' : 'internal',
    data: {},
  });
}

async function getSkillFile(
  api: Api,
  brainId: string,
  query: URLSearchParams,
  options: CallOptions,
  scope: BrainRequestScope | undefined,
) {
  const path = query.get('path') ?? '';
  const skill = await readBrainSkill(api.skills, ref(brainId, queried(query, ['name'])), options);
  const full = `${skill.path.replace(/\/SKILL\.md$/, '')}/${path}`;
  const wantsBytes = query.get('bytes') === '1';
  if (!wantsBytes) {
    try {
      const { content } = await api.documents.content.lookup(ref(brainId, { path: full }), options);
      return { path, text: content };
    } catch (error) {
      if (!notFound(error)) throw error;
    }
  }
  const downloadPath = contentPathOf(full);
  let source = downloadPath;
  if (isCloudBrain()) {
    const asset = linkedAsset(
      await api.assets.lookup(ref(brainId, { path: full, includeDownloadLink: true }), options),
    );
    if (!wantsBytes && asset.size > SKILL_COMPANION_TEXT_MAX_BYTES)
      return { path, text: '', asset: { size: asset.size, digest: asset.etag, downloadPath } };
    source = asset.link;
  }
  const response =
    scope === undefined || source !== downloadPath
      ? await fetch(source, options)
      : await fetchWithinScope(source, options, scope);
  if (!response.ok) return failedRead(response);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const encoded = await encodeSkillCompanion(path, bytes);
  if (wantsBytes) return encoded;
  return {
    path,
    text: decodeWholeFileUtf8(bytes) ?? '',
    asset: { size: bytes.byteLength, digest: `sha256:${encoded.sha256}`, downloadPath },
  };
}

function contentPathOf(full: string): string {
  return `/${full.split('/').map(encodeURIComponent).join('/')}`;
}

function skillFileChanged(): Response {
  return problemResponse({
    status: 409,
    message: t`This file changed since the edit started, so nothing was written. Read its current text and save again.`,
    type: 'concurrent-operation',
    data: {},
  });
}

async function resolveSkillSave(
  api: Api,
  brainId: string,
  full: string,
  base: unknown,
  options: CallOptions,
  scope: BrainRequestScope | undefined,
): Promise<SkillSaveTarget | Response> {
  try {
    const current = await api.documents.content.lookup(ref(brainId, { path: full }), options);
    if (typeof base === 'string' && current.content !== base) return skillFileChanged();
    return {
      kind: 'document',
      id: current.document.id,
      ...(typeof base === 'string' ? { ifMatch: current.etag } : {}),
    };
  } catch (error) {
    if (!notFound(error)) throw error;
  }
  const cloud = isCloudBrain();
  const stored = await api.assets.lookup(
    ref(brainId, { path: full, includeDownloadLink: cloud }),
    options,
  );
  const { etag } = stored;
  if (etag === null) return skillFileChanged();
  if (typeof base === 'string') {
    const current = cloud
      ? await fetch(linkedAsset(stored).link, options)
      : scope === undefined
        ? await fetch(contentPathOf(full), options)
        : await fetchWithinScope(contentPathOf(full), options, scope);
    if (!current.ok) return failedRead(current);
    if (decodeWholeFileUtf8(new Uint8Array(await current.arrayBuffer())) !== base)
      return skillFileChanged();
  }
  return { kind: 'asset', id: stored.id, ifMatch: etag };
}

async function replaceStoredSkillFile(
  target: Extract<SkillSaveTarget, { kind: 'asset' }>,
  content: string,
  idempotencyKey: string | undefined,
  attempt: SkillFileAttempt | undefined,
  options: CallOptions,
  scope: BrainRequestScope | undefined,
) {
  const file = new Blob([content]);
  const replace = (signal?: AbortSignal) =>
    runUpload({
      client: cloudUploadClient,
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      source: {
        size: file.size,
        readPart: async ({ start, end }) =>
          new Uint8Array(await file.slice(start, end).arrayBuffer()),
      },
      request: {
        target: { kind: 'replace', assetId: target.id, ifMatch: target.ifMatch },
        size: file.size,
        contentType: '',
      },
      ...(signal === undefined ? {} : { signal }),
    });
  const replaying = attempt?.retry === 'replay';
  const outcome = await sendSkillWrite(attempt, () =>
    scope === undefined ? replace(options.signal) : sendWithinScope(scope, options.signal, replace),
  );
  if (outcome.kind === 'completed' || outcome.kind === 'deduped') return undefined;
  if (outcome.kind === 'aborted') throw endedScopeInFlight();
  if (
    !replaying &&
    attempt !== undefined &&
    outcome.kind === 'refused' &&
    outcome.phase !== 'complete'
  )
    attempt.retry = 'revalidate';
  if (
    outcome.kind === 'refused' &&
    outcome.failure.kind === 'problem' &&
    outcome.failure.problem.type === 'urn:openknowledge:error:sync-not-active'
  )
    return problemResponse({
      status: 409,
      message: folderSyncPausedReason(),
      type: 'sync-not-active',
      data: {},
    });
  const status =
    outcome.kind === 'refused' && 'status' in outcome.failure ? outcome.failure.status : 500;
  if (status === 412 || status === 409) return skillFileChanged();
  return problemResponse({
    status,
    message: `HTTP ${status}`,
    type: 'internal',
    data: {},
  });
}

async function putSkillFile(
  api: Api,
  brainId: string,
  body: Body,
  options: CallOptions,
  scope: BrainRequestScope | undefined,
) {
  const { createOnly, path, content, base } = fields(body);
  const within = await skillWritePath(api, brainId, body, options);
  if (within instanceof Response) return within;
  const full = within(path);
  const change = keyed(body);
  const attempt = body.fileAttempt;
  if (createOnly === true) {
    try {
      await sendSkillWrite(attempt, () =>
        api.documents.create(ref(brainId, { path: full, content, ...change }), options),
      );
    } catch (error) {
      if (refusalOf(error)?.status !== 409) throw error;
      const effective = String(path);
      return problemResponse({
        status: 409,
        message: t`A file named ${effective} already exists in this skill.`,
        type: 'document-already-exists',
        data: {},
      });
    }
    return { path, created: true };
  }
  const previous = attempt?.save;
  const target =
    attempt?.retry === 'replay' && previous !== undefined
      ? previous
      : await lookupNotSent(resolveSkillSave(api, brainId, full, base, options, scope));
  if (target instanceof Response) return target;
  if (
    previous !== undefined &&
    (previous.kind !== target.kind ||
      previous.id !== target.id ||
      previous.ifMatch !== target.ifMatch)
  )
    return skillFileChanged();
  if (attempt !== undefined) attempt.save = target;
  if (target.kind === 'asset') {
    return (
      (await replaceStoredSkillFile(
        target,
        String(content),
        change.idempotencyKey,
        attempt,
        options,
        scope,
      )) ?? { path, created: false }
    );
  }
  try {
    await sendSkillWrite(attempt, () =>
      api.documents.content.write(
        ref(brainId, {
          documentId: target.id,
          content,
          mode: 'replace',
          ...change,
          ...(target.ifMatch === undefined ? {} : { ifMatch: target.ifMatch }),
        }),
        options,
      ),
    );
  } catch (error) {
    const refusal = refusalOf(error);
    if (refusal?.status === 412 || (refusal?.status === 409 && refusal.data.reason === 'conflict'))
      return skillFileChanged();
    throw error;
  }
  return { path, created: false };
}

async function deleteSkillFile(
  api: Api,
  brainId: string,
  query: URLSearchParams,
  options: CallOptions,
) {
  const within = await skillWritePath(api, brainId, queried(query, ['name', 'host']), options);
  if (within instanceof Response) return within;
  const path = within(query.get('path'));
  const file = await storedFileAt(api, brainId, path, options);
  if (file === undefined) return { existed: false };
  try {
    if (file.kind === 'document')
      await api.documents.delete({ params: { brainId, documentId: file.id } }, options);
    else await api.assets.delete({ params: { brainId, assetId: file.id } }, options);
    return { existed: true };
  } catch (error) {
    if (!notFound(error)) throw error;
    return { existed: false };
  }
}

const MARKDOWN_REFERENCE = /^references\/.+\.mdx?$/i;

async function moveSkillFile(api: Api, brainId: string, body: Body, options: CallOptions) {
  const { from, to } = fields(body);
  const within = await skillWritePath(api, brainId, body, options);
  if (within instanceof Response) return within;
  const attempt = body.fileAttempt;
  let file = attempt?.move;
  if (file === undefined || attempt?.retry !== 'replay') {
    const source = await storedFileAt(api, brainId, within(from), options);
    if (source === undefined) return skillFileGone(String(from));
    if (file !== undefined && (file.kind !== source.kind || file.id !== source.id))
      return skillFileChanged();
    file = { ...source, path: within(to) };
    if (attempt !== undefined) attempt.move = file;
  }
  const request = { path: file.path, ...keyed(body) };
  await sendSkillWrite(attempt, async () => {
    if (file.kind === 'document')
      await api.documents.move(
        { params: { brainId, documentId: file.id }, body: request },
        options,
      );
    else await api.assets.move({ params: { brainId, assetId: file.id }, body: request }, options);
  });
  const referencePath = (path: unknown) =>
    !isCloudBrain() && MARKDOWN_REFERENCE.test(String(path)) ? within(path) : undefined;
  const [fromDocumentPath, toDocumentPath] = [referencePath(from), referencePath(to)];
  return {
    from,
    to,
    ...(fromDocumentPath === undefined ? {} : { fromDocumentPath }),
    ...(toDocumentPath === undefined ? {} : { toDocumentPath }),
  };
}

function lookupNotSent<T>(lookup: Promise<T>): Promise<T> {
  return lookup.catch((error: unknown) => {
    if (!publicApiCallMayHaveApplied(classifyPublicApiError(error))) throw error;
    throw publicApiCallNotSent(
      new Error(error instanceof Error ? error.message : String(error), { cause: error }),
    );
  });
}

async function documentIdOf(
  api: Api,
  brainId: string,
  documentPath: unknown,
  options: CallOptions,
): Promise<string> {
  const located = await lookupNotSent(
    api.documents.lookup(ref(brainId, { path: storedDocumentPath(String(documentPath)) }), options),
  );
  return located.id;
}

function legacyUndoSteps(scope: unknown, count: unknown): number | 'all' {
  if (scope === 'session' || scope === 'file') return 'all';
  return scope === 'count' && typeof count === 'number' ? count : 1;
}

async function undo(api: Api, brainId: string, body: Body, options: CallOptions) {
  const { documentPath, connectionId, count, undoAttempt } = fields(body);
  const documentId =
    undoAttempt?.documentId ?? (await documentIdOf(api, brainId, documentPath, options));
  if (undoAttempt !== undefined) undoAttempt.documentId = documentId;
  const answer = await api.documents.undo(
    ref(brainId, {
      documentId,
      sessionId: connectionId,
      steps: legacyUndoSteps(body.scope, count),
      ...keyed(body),
    }),
    options,
  );
  return {
    ...answer,
    ...(answer.outcome === undefined ? {} : { outcome: hyphenated(answer.outcome) }),
    ...(answer.nextStep === undefined ? {} : { nextStep: hyphenated(answer.nextStep) }),
  };
}

type SkillListPage = PublicApiOutputs['brains']['skills']['list'];

const SKILL_LIST_REREADS = 2;

async function readEverySkill(
  list: (cursor: string | undefined) => Promise<SkillListPage>,
): Promise<SkillListPage> {
  for (let rereads = 0; ; rereads += 1) {
    const etags = new Set<string | null>();
    const { first, items } = await readListPages(async (cursor) => {
      const page = await list(cursor);
      if (!('nextCursor' in page)) {
        warnUnreadablePublicApiResponse('skills', 'brains.skills.list', null, ['nextCursor']);
        throw new Error(unreadableAnswerGuidance());
      }
      etags.add(page.etag);
      return page;
    });
    const unchanged = etags.size === 1;
    if (unchanged || rereads >= SKILL_LIST_REREADS)
      return { ...first, items, nextCursor: null, etag: unchanged ? first.etag : null };
  }
}

type RegistryOperation = (
  registry: PublicApiClient['skillRegistry'],
  query: URLSearchParams,
  options: CallOptions,
) => Promise<unknown>;

const SKILL_REGISTRY_READS = {
  search: async (registry, query, options) => {
    const found = await registry.search({ query: query.get('q') ?? '', limit: 30 }, options);
    return {
      items: found.items.map((row) => ({
        ...row,
        id: `${row.source}/${row.name}`,
        description: row.description ?? '',
        publisher: ownerOf(row.source),
      })),
      backend: found.degraded ? 'github_fallback' : 'skills.sh',
      degraded: found.degraded,
    };
  },
  card: async (registry, query, options) => {
    const { source, name } = queried(query, ['source', 'name']) as { source: string; name: string };
    const links = skillsShSkillLinks(source, name);
    const card = await registry.get({ source, name }, options);
    return {
      ...card,
      description: card.description ?? '',
      ...(links === null ? {} : { sourceKind: links.sourceKind, sourceUrl: links.sourceUrl }),
    };
  },
  content: async (registry, query, options) => {
    const { source, name } = queried(query, ['source', 'name']) as {
      source: string;
      name?: string;
    };
    const skill = await registry.get(
      { source, ...(name === undefined ? {} : { name }), includeContent: true },
      options,
    );
    const [skillMd, ...files] = skill.files ?? [];
    const text = skillMd?.text ?? '';
    const frontmatter = parseFrontmatterRecord(text) ?? {};
    return {
      name: typeof frontmatter.name === 'string' ? frontmatter.name : (name ?? skill.title),
      description:
        typeof frontmatter.description === 'string' ? frontmatter.description : skill.description,
      skillMd: text,
      files: files.map((file) => ({ relPath: file.path, content: file.text })),
    };
  },
  discover: async (registry, query, options) => {
    const found = await registry.discover(queried(query, ['source']) as never, options);
    return { skills: found.items };
  },
} satisfies Record<string, RegistryOperation>;

type FileActionKind = 'file' | 'folder' | 'asset';

function fileActionKind(kind: unknown): FileActionKind {
  if (kind === 'file' || kind === 'folder' || kind === 'asset') return kind;
  throw new Error(`Unknown file kind: ${String(kind)}`);
}

function parentFolderOf(path: string): string {
  const at = path.lastIndexOf('/');
  return at < 0 ? '' : path.slice(0, at);
}

async function listedIdAt(
  api: Api,
  brainId: string,
  kind: 'asset' | 'symlink',
  path: string,
  options: CallOptions,
): Promise<string | undefined> {
  const folderPath = parentFolderOf(path);
  try {
    const { items } = await readListPages(async (cursor) => {
      const answer = await api.files.list(
        {
          params: { brainId },
          query: {
            kind: [kind],
            limit: FILE_LIST_MAX_LIMIT,
            ...(folderPath === '' ? {} : { folderPath }),
            ...(cursor === undefined ? {} : { cursor }),
          },
        },
        options,
      );
      if (answer.status !== 200) throw new Error('The file listing answered without a page');
      return answer.body;
    });
    return knownRows(items).find((item) => item.kind === kind && item.path === path)?.id;
  } catch (error) {
    const refusal = refusalOf(error);
    if (refusal?.status === 404 && refusal.data.resource === 'folder') return undefined;
    throw error;
  }
}

function goneFromBrain(name: string): Response {
  return problemResponse({
    status: 404,
    message: t`${name} is no longer in this brain.`,
    type: 'not-found',
    data: { resource: 'asset' },
  });
}

function skillFileGone(path: string): Response {
  return problemResponse({
    status: 404,
    message: t`${path} is no longer in this skill`,
    type: 'not-found',
    data: {},
  });
}

async function storedFileAt(
  api: Api,
  brainId: string,
  path: string,
  options: CallOptions,
): Promise<{ readonly kind: 'document' | 'asset'; readonly id: string } | undefined> {
  try {
    const document = await lookupNotSent(api.documents.lookup({ brainId, path }, options));
    return { kind: 'document', id: document.id };
  } catch (error) {
    if (!notFound(error)) throw error;
  }
  const assetId = await lookupNotSent(listedIdAt(api, brainId, 'asset', path, options));
  return assetId === undefined ? undefined : { kind: 'asset', id: assetId };
}

interface LinkAt {
  readonly symlinkId: string;
}

async function folderIdOf(
  api: Api,
  brainId: string,
  path: string,
  options: CallOptions,
): Promise<string | LinkAt> {
  const folder = await lookupNotSent(api.folders.lookup({ brainId, path }, options));
  if (folder.path === path) return folder.id;
  const parent = parentFolderOf(path);
  const resolvedParent =
    parent === ''
      ? ''
      : (await lookupNotSent(api.folders.lookup({ brainId, path: parent }, options))).path;
  const resolvedPath = joinFolderPath(resolvedParent, path.slice(path.lastIndexOf('/') + 1));
  if (folder.path === resolvedPath) return folder.id;
  const symlinkId = await lookupNotSent(listedIdAt(api, brainId, 'symlink', resolvedPath, options));
  if (symlinkId !== undefined) return { symlinkId };
  throw publicApiCallNotSent(new Error(`${path} no longer leads to the folder or link it named`));
}

function joinFolderPath(folder: string, name: string): string {
  return folder === '' ? name : `${folder}/${name}`;
}

async function fileIdOf(
  api: Api,
  brainId: string,
  kind: FileActionKind,
  path: unknown,
  known: unknown,
  options: CallOptions,
): Promise<string | LinkAt | Response> {
  if (typeof known === 'string' && known !== '') return known;
  if (kind === 'file') return documentIdOf(api, brainId, path, options);
  if (kind === 'folder') return folderIdOf(api, brainId, String(path), options);
  const assetId = await lookupNotSent(listedIdAt(api, brainId, 'asset', String(path), options));
  return assetId ?? goneFromBrain(String(path));
}

function refusalWithoutId(found: LinkAt | Response): Response {
  return found instanceof Response ? found : linkActionRefusal();
}

function keyed(body: Body) {
  const idempotencyKey = body.fileAttempt?.idempotencyKey ?? body.idempotencyKey;
  return {
    ...(typeof idempotencyKey === 'string' ? { idempotencyKey } : {}),
    ...(typeof body.summary === 'string' ? { summary: body.summary } : {}),
  };
}

function legacyLinks(links: LinkReport) {
  return {
    rewrittenDocs: links.rewritten.map(({ document, rewrites }) => ({
      path: document.path,
      rewrites,
    })),
    skippedDocs: links.skipped.map(({ document, reason }) => ({
      path: document.path,
      reason,
    })),
    linksNotRewritten: links.incomplete === null ? null : { reason: links.incomplete.reason },
  };
}

function linkActionRefusal(): Response {
  return problemResponse({
    status: 400,
    message: linkOnlyDeletableMessage(),
    type: 'symlink-refused',
    data: {},
  });
}

async function moveById(api: Api, brainId: string, body: Body, options: CallOptions) {
  if (typeof body.symlinkId === 'string') return linkActionRefusal();
  const kind = fileActionKind(body.kind);
  const fromPath = String(body.fromPath);
  const id = await fileIdOf(api, brainId, kind, fromPath, body.id, options);
  if (typeof id !== 'string') return refusalWithoutId(id);
  const request = { path: String(body.toPath), ...keyed(body) };
  if (kind === 'file') {
    const { document, links } = await api.documents.move(
      { params: { brainId, documentId: id }, body: request },
      options,
    );
    return {
      renamed: [{ fromPath, toPath: document.path }],
      renamedAssets: [],
      ...legacyLinks(links),
    };
  }
  if (kind === 'asset') {
    const { asset, links } = await api.assets.move(
      { params: { brainId, assetId: id }, body: request },
      options,
    );
    return {
      renamed: [],
      renamedAssets: [{ fromPath, toPath: asset.path }],
      ...legacyLinks(links),
    };
  }
  const { links } = await api.folders.move(
    { params: { brainId, folderId: id }, body: request },
    options,
  );
  return { renamed: [], renamedAssets: [], ...legacyLinks(links) };
}

async function duplicateById(api: Api, brainId: string, body: Body, options: CallOptions) {
  if (typeof body.symlinkId === 'string') return linkActionRefusal();
  const kind = fileActionKind(body.kind);
  const id = await fileIdOf(api, brainId, kind, body.path, body.id, options);
  if (typeof id !== 'string') return refusalWithoutId(id);
  const request = keyed(body);
  if (kind === 'file') {
    const document = await api.documents.duplicate(
      { params: { brainId, documentId: id }, body: request },
      options,
    );
    return { kind, path: document.path, duplicatedPaths: [document.path] };
  }
  if (kind === 'asset') {
    const asset = await api.assets.duplicate(
      { params: { brainId, assetId: id }, body: request },
      options,
    );
    return { kind, path: asset.path, duplicatedPaths: [] };
  }
  const { folder } = await api.folders.duplicate(
    { params: { brainId, folderId: id }, body: request },
    options,
  );
  return {
    kind,
    path: folder.path,
    folderId: folder.id,
    hasChildren: folder.hasChildren,
    duplicatedPaths: [],
  };
}

function trashEntryFields(trashEntry: PublicApiOutputs['brains']['trash']['get'] | null) {
  const entry =
    trashEntry?.kind === 'unknown'
      ? ReadableTrashEntrySchema.safeParse(trashEntry).data
      : trashEntry;
  return entry == null
    ? { trashEntryId: null }
    : { trashEntryId: entry.id, trashEntryExpiresAt: entry.expiresAt };
}

async function deleteLink(api: Api, brainId: string, symlinkId: string, options: CallOptions) {
  await api.symlinks.delete({ params: { brainId, symlinkId } }, options);
  return { deletedPaths: [], trashEntryId: null };
}

async function deleteById(api: Api, brainId: string, body: Body, options: CallOptions) {
  if (typeof body.symlinkId === 'string') return deleteLink(api, brainId, body.symlinkId, options);
  const kind = fileActionKind(body.kind);
  const id = await fileIdOf(api, brainId, kind, body.path, body.id, options);
  if (id instanceof Response) return id;
  if (typeof id !== 'string') return deleteLink(api, brainId, id.symlinkId, options);
  const query = body.permanent === true ? { permanent: true } : {};
  if (kind === 'file') {
    const { document, trashEntry } = await api.documents.delete(
      { params: { brainId, documentId: id }, query },
      options,
    );
    return {
      deletedPaths: [document.path],
      ...trashEntryFields(trashEntry),
    };
  }
  if (kind === 'asset') {
    const { trashEntry } = await api.assets.delete(
      { params: { brainId, assetId: id }, query },
      options,
    );
    return { deletedPaths: [], ...trashEntryFields(trashEntry) };
  }
  const { trashEntry } = await api.folders.delete(
    { params: { brainId, folderId: id }, query },
    options,
  );
  return { deletedPaths: [], ...trashEntryFields(trashEntry) };
}

async function createFolderById(api: Api, brainId: string, body: Body, options: CallOptions) {
  const folder = await api.folders.create(
    { params: { brainId }, body: { path: String(body.path), ...keyed(body) } },
    options,
  );
  return { path: folder.path };
}

const BRAIN_FILE_OPERATIONS = {
  createPage: async (api, id, _q, body, options) => {
    const created = await api.documents.create(ref(id, { content: '', ...fields(body) }), options);
    return typeof created.document?.path === 'string'
      ? { documentPath: created.document.path, documentId: created.document.id }
      : created;
  },
  moveItem: (api, id, _q, body, options) => moveById(api, id, body, options),
  deleteItem: (api, id, _q, body, options) => deleteById(api, id, body, options),
  createFolder: (api, id, _q, body, options) => createFolderById(api, id, body, options),
  duplicateItem: (api, id, _q, body, options) => duplicateById(api, id, body, options),
  restoreVersion: async (api, id, _q, body, options) => {
    const { documentPath, ...restore } = fields(body);
    const documentId = await documentIdOf(api, id, documentPath, options);
    return api.documents.versions.restore(ref(id, { ...restore, documentId }), options);
  },
  undoAgentEdits: (api, id, _q, body, options) => undo(api, id, body, options),
} satisfies Record<string, Operation>;

function skillWriteFields({ name, frontmatter, body, listChanges, createOnly }: Body) {
  return {
    name,
    frontmatter,
    body,
    ...(listChanges !== undefined && { listChanges }),
    ...(createOnly !== undefined && { createOnly }),
  };
}

function writeBrainSkill(operation: 'replace' | 'update'): Operation {
  return async (api, id, _q, body, options) => {
    const copy = await shownCopyFolder(api, id, body.name, body.host, options);
    if (copy instanceof Response) return copy;
    const input = ref(id, { ...skillWriteFields(body), summary: body.summary, ...copy });
    return storedSkillPut(await api.skills[operation](input, options));
  };
}

const BRAIN_SKILL_OPERATIONS = {
  list: async (api, id, _q, _body, options) =>
    storedSkillsList(
      await readEverySkill((cursor) => api.skills.list(ref(id, nextPageQuery(cursor)), options)),
    ),
  get: async (api, id, query, _body, options) =>
    storedSkillContent(
      await readBrainSkill(
        api.skills,
        ref(id, { ...queried(query, ['name', 'folderId']), includeContent: true }),
        options,
      ),
    ),
  replace: writeBrainSkill('replace'),
  update: writeBrainSkill('update'),
  move: async (api, id, _q, body, options) => {
    const copy = await shownCopyFolder(api, id, body.fromName, body.host, options);
    if (copy instanceof Response) return copy;
    const { path, warnings } = await api.skills.rename(
      ref(id, { name: body.fromName, toName: body.toName, ...copy }),
      options,
    );
    return {
      to: path.replace(/\/SKILL\.md$/, ''),
      committed: true,
      warnings: storedWarnings(warnings).warnings,
    };
  },
  delete: async (api, id, query, _body, options) => {
    const name = query.get('name') ?? '';
    const shown = query.get('path');
    if (shown === null) {
      const refusal = await differingCopyRefusal(api, id, name, query.get('host'), options);
      if (refusal !== null) return refusal;
    }
    const named =
      shown ??
      (
        await readBrainSkill(api.skills, ref(id, { name }), options).catch((error: unknown) => {
          const refusal = refusalOf(error);
          if (refusal?.status === 404 && refusal.data.resource !== 'brain') return null;
          throw error;
        })
      )?.path;
    if (named === undefined) return { existed: false, path: `.agents/skills/${name}` };
    const copy = named.replace(/\/SKILL\.md$/u, '');
    const folder = await api.folders
      .lookup({ brainId: id, path: copy }, options)
      .catch((error: unknown) => {
        const refusal = refusalOf(error);
        if (refusal?.status === 404 && refusal.data.resource === 'folder') return null;
        throw error;
      });
    if (folder === null || folder.path !== copy) return { existed: false, path: copy };
    const { existed, skill, warnings } = await api.skills.delete(
      { params: { brainId: id, name }, query: { folderId: folder.id } },
      options,
    );
    return {
      existed,
      path: skill?.path.replace(/\/SKILL\.md$/, '') ?? `.agents/skills/${name}`,
      ...storedWarnings(warnings),
    };
  },
  fileGet: (api, id, query, _body, options, scope) => getSkillFile(api, id, query, options, scope),
  filePut: (api, id, _q, body, options, scope) => putSkillFile(api, id, body, options, scope),
  fileDelete: (api, id, query, _body, options) => deleteSkillFile(api, id, query, options),
  fileMove: (api, id, _q, body, options) => moveSkillFile(api, id, body, options),
  moveToAgents: async (api, id, _q, body, options) => {
    if (body.source !== 'agents')
      return problemResponse({
        status: 400,
        message: t`This action is unavailable on this server`,
        type: 'invalid-request',
        data: {},
      });
    const name = String(body.name);
    const { moved, symlinkedHosts, warnings } = await api.skills.moveToAgents(
      ref(id, { name }),
      options,
    );
    return {
      name,
      hosts: ['agents', ...symlinkedHosts],
      scripts: false,
      ...storedWarnings(warnings),
      ...(moved ? { sourceMovedTo: `.agents/skills/${name}` } : {}),
    };
  },
  duplicate: async (api, id, _q, body, options) => {
    const copy = await shownCopyFolder(api, id, body.name, body.host, options);
    if (copy instanceof Response) return copy;
    const { name } = await api.skills.duplicate(
      ref(id, { name: body.name, toName: body.toName, ...copy }),
      options,
    );
    return { name };
  },
  import: async (api, id, _q, body, options) =>
    storedSkillImport(await api.skills.import(ref(id, importFields(body)), options), body.source),
  importEach: (api, id, _q, body, options) =>
    importEach((input) => api.skills.import(ref(id, input), options), body, options),
  reimportEach: (api, id, _q, body, options) =>
    reimportEach(
      (body.names as readonly string[] | undefined) ?? [],
      (name) => api.skills.reimport({ params: { brainId: id, name } }, options),
      options.signal,
    ),

  resolveRef: (api, id, query, _body, options) =>
    resolveRef(api, id, query.get('ref') ?? '', options),
} satisfies Record<string, Operation>;

type DeviceSkills = LocalEndpointClient['device']['skills'];
type DeviceOperation = (
  skills: DeviceSkills,
  query: URLSearchParams,
  body: Body,
  options: CallOptions,
) => Promise<unknown>;

const sent = (input: Body) => input as never;

async function putDeviceSkillFile(skills: DeviceSkills, body: Body, options: CallOptions) {
  const { createOnly, name, path, content, base } = fields(body);
  let ifMatch: string | undefined;
  if (createOnly !== true && typeof base === 'string') {
    const current = await skills.files.get(sent({ name, path }), options);
    if (current.text !== base) return skillFileChanged();
    ifMatch = current.etag;
  }
  try {
    const saved = await skills.files.replace(
      sent({
        params: { name },
        query: { path },
        body: {
          text: content,
          ...(createOnly === true ? { ifNoneMatch: '*' } : {}),
          ...(ifMatch === undefined ? {} : { ifMatch }),
        },
      }),
      options,
    );
    return { path: saved.path };
  } catch (error) {
    if (refusalOf(error)?.status !== 412) throw error;
    if (createOnly !== true) return skillFileChanged();
    const effective = String(path);
    return problemResponse({
      status: 409,
      message: t`A file named ${effective} already exists in this skill.`,
      type: 'document-already-exists',
      data: {},
    });
  }
}

const DEVICE_SKILL_OPERATIONS = {
  list: async (skills, _q, _body, options) => {
    const listed = storedSkillsList(
      await readEverySkill((cursor) => skills.list(nextPageQuery(cursor), options)),
      'global',
    );
    const home = globalThis.window?.okDesktop?.config.homeDirectory;
    return home === undefined
      ? listed
      : {
          ...listed,
          skills: listed.skills.map((skill) => ({
            ...skill,
            absolutePath: `${home}/${skill.path}`,
          })),
        };
  },
  get: async (skills, query, _body, options) =>
    storedSkillContent(
      await skills.get(
        sent({ ...queried(query, ['name', 'host']), includeContent: true }),
        options,
      ),
      'global',
    ),
  replace: async (skills, _q, body, options) =>
    storedSkillPut(
      await skills.replace(sent({ ...skillWriteFields(body), host: body.host }), options),
    ),
  update: async (skills, _q, body, options) =>
    storedSkillPut(
      await skills.update(sent({ ...skillWriteFields(body), host: body.host }), options),
    ),
  move: async (skills, _q, body, options) => {
    const { path, warnings } = await skills.rename(
      sent({ name: body.fromName, host: body.host, toName: body.toName }),
      options,
    );
    return {
      to: path.replace(/\/SKILL\.md$/, ''),
      committed: true,
      warnings: storedWarnings(warnings).warnings,
    };
  },
  delete: async (skills, query, _body, options) => {
    const name = query.get('name') ?? '';
    const shown = query.get('path');
    const named = query.get('host') ?? (shown === null ? undefined : globalSkillPathHost(shown));
    const host = named === undefined ? undefined : SkillHostIdArgSchema.safeParse(named);
    if (host?.success === false)
      return problemResponse({
        status: 400,
        message: t`This action is unavailable on this server`,
        type: 'invalid-request',
        data: {},
      });
    const { existed, skill } = await skills.delete(
      { params: { name }, query: host === undefined ? {} : { host: host.data } },
      options,
    );
    return {
      existed,
      path: skill?.path.replace(/\/SKILL\.md$/, '') ?? `.agents/skills/${name}`,
    };
  },
  fileGet: async (skills, query, _body, options) => {
    const { path, text, etag } = await skills.files.get(
      sent(queried(query, ['name', 'path'])),
      options,
    );
    if (text === null)
      return problemResponse({
        status: 415,
        message: 'HTTP 415',
        type: 'invalid-request',
        data: {},
      });
    if (query.get('revision') === etag) return new Response(null, { status: 204 });
    return { path, text, revision: etag };
  },
  filePut: (skills, _q, body, options) => putDeviceSkillFile(skills, body, options),
  fileDelete: async (skills, query, _body, options) => {
    const { existed } = await skills.files.delete(
      sent({ params: queried(query, ['name']), query: queried(query, ['path']) }),
      options,
    );
    return { existed };
  },
  fileMove: async (skills, _q, body, options) => {
    const { name, from, to } = fields(body);
    const moved = await skills.files.move(sent({ name, from, to }), options);
    return { from, to: moved.path };
  },
  moveToAgents: async (skills, _q, body, options) => {
    const name = String(body.name);
    const { moved, symlinkedHosts, warnings } = await skills.moveToAgents({ name }, options);
    return {
      name,
      hosts: ['agents', ...symlinkedHosts],
      scripts: false,
      ...storedWarnings(warnings),
      ...(moved ? { sourceMovedTo: `.agents/skills/${name}` } : {}),
    };
  },
  duplicate: async (skills, _q, body, options) => {
    const { name } = await skills.duplicate(
      sent({ name: body.name, host: body.host, toName: body.toName }),
      options,
    );
    return { name };
  },
  import: async (skills, _q, body, options) =>
    storedSkillImport(await skills.import(sent(importFields(body)), options), body.source),
  importEach: (skills, _q, body, options) =>
    importEach((input) => skills.import(sent(input), options), body, options),
  reimportEach: (skills, _q, body, options) =>
    reimportEach(
      (body.names as readonly string[] | undefined) ?? [],
      (name) => skills.reimport({ name }, options),
      options.signal,
    ),
  resolveRef: async (skills, query, _body, options) => {
    const name = query.get('ref') ?? '';
    try {
      const skill = await skills.get({ name }, options);
      return { kind: 'local', scope: 'global', name, dir: skill.path.replace(/\/SKILL\.md$/, '') };
    } catch (error) {
      if (notFound(error)) return { kind: 'none' };
      throw error;
    }
  },
} satisfies Record<BrainSkillOperation, DeviceOperation>;

const FILE_CHANGE_OPERATIONS = [
  'createFolder',
  'createPage',
  'moveItem',
  'deleteItem',
  'duplicateItem',
] as const satisfies readonly BrainFileOperation[];

export type FileChangeOperation = (typeof FILE_CHANGE_OPERATIONS)[number];

function fileChangeUnconfirmed(operationKey: string, refusal: Refusal): boolean {
  if (!FILE_CHANGE_OPERATIONS.some((operation) => operation === operationKey)) return false;
  return (
    writeOutcomeUnknown(refusal) ||
    (operationKey !== 'deleteItem' && appliedBeforeFailing(refusal.data))
  );
}

function problemResponse(
  { status, message, type, data }: Refusal,
  retryAfter: string | null = null,
): Response {
  const { reason: _reason, type: _type, ...extensions } = data;
  return Response.json(
    {
      ...extensions,
      type: `urn:openknowledge:error:${type}`,
      title: message,
      status,
    },
    {
      status,
      headers: {
        'Content-Type': 'application/problem+json',
        ...(retryAfter === null ? {} : { 'Retry-After': retryAfter }),
      },
    },
  );
}

export type BrainFileOperation = keyof typeof BRAIN_FILE_OPERATIONS;

export function callBrainFiles(
  operation: BrainFileOperation,
  {
    body,
    signal,
    scope,
    undoAttempt,
  }: {
    readonly body: Readonly<Record<string, unknown>>;
    readonly signal?: AbortSignal | null;
    readonly scope?: BrainRequestScope;
    readonly undoAttempt?: UndoAttempt;
  },
): Promise<Response> {
  return runOperation(
    operation,
    BRAIN_FILE_OPERATIONS[operation],
    new URLSearchParams(),
    { ...body, ...(undoAttempt === undefined ? {} : { undoAttempt }) },
    signal,
    scope,
  );
}

export type BrainSkillOperation = keyof typeof BRAIN_SKILL_OPERATIONS;
export type SkillRegistryRead = keyof typeof SKILL_REGISTRY_READS;

interface SkillCallRequest {
  readonly query?: Readonly<Record<string, string>>;
  readonly body?: Body;
  readonly signal?: AbortSignal;
  readonly scope?: BrainRequestScope;
}

export function callBrainSkills(
  operation: BrainSkillOperation,
  { query, body, signal, scope }: SkillCallRequest = {},
): Promise<Response> {
  return runOperation(
    operation,
    BRAIN_SKILL_OPERATIONS[operation],
    new URLSearchParams(query),
    body ?? {},
    signal,
    scope,
  );
}

export async function callDeviceSkills(
  operation: BrainSkillOperation,
  { query, body, signal }: Omit<SkillCallRequest, 'scope'> = {},
): Promise<Response> {
  const skills = deviceSkills();
  if (skills === null)
    return problemResponse({
      status: 501,
      message: t`This action is unavailable on this server`,
      type: 'feature-disabled',
      data: {},
    });
  try {
    const result = await DEVICE_SKILL_OPERATIONS[operation](
      skills,
      new URLSearchParams(query),
      body ?? {},
      signal ? { signal } : {},
    );
    return result instanceof Response ? result : Response.json(result);
  } catch (error) {
    const refusal = refusalOf(error);
    if (refusal === undefined) throw error;
    return problemResponse(refusal.status === 503 ? { ...refusal, status: 500 } : refusal);
  }
}

export function readSkillRegistry(
  read: SkillRegistryRead,
  query: Readonly<Record<string, string>>,
  signal?: AbortSignal,
): Promise<Response> {
  return runOperation(read, SKILL_REGISTRY_READS[read], new URLSearchParams(query), {}, signal);
}

function runOperation(
  operationKey: string,
  operation: Operation | RegistryOperation,
  query: URLSearchParams,
  body: Body,
  signal: AbortSignal | null | undefined,
  scope?: BrainRequestScope,
): Promise<Response> {
  const registryRead = Object.values<RegistryOperation>(SKILL_REGISTRY_READS).find(
    (read) => read === operation,
  );
  if (registryRead === undefined && presentedPendingBrain() !== null)
    return Promise.resolve(
      problemResponse({
        status: 501,
        message: brainSetupUnavailableCopy(),
        type: 'feature-disabled',
        data: {},
      }),
    );
  return (async () => {
    let retryAfter: string | null = null;
    const observe = (response: Response) => {
      retryAfter = response.headers.get('Retry-After');
    };
    try {
      const options = signal ? { signal } : {};
      let result: unknown;
      if (registryRead !== undefined) {
        const api = await requirePublicApiClient(() =>
          connectPublicApi({ validation: 'except-outputs', observe }),
        );
        result = await registryRead(api.skillRegistry, query, options);
      } else {
        const { brainId, api } = await connectBrainApi('except-outputs', {
          observe,
          ...(scope === undefined ? {} : { scope }),
        });
        result = await (operation as Operation)(api.brains, brainId, query, body, options, scope);
      }
      return result instanceof Response ? result : Response.json(result);
    } catch (error) {
      if (error instanceof BrainApiUnavailableError)
        throw publicApiCallNotSent(new Error(cloudActionOfflineCopy(), { cause: error }));
      const refusal = refusalOf(error);
      if (refusal === undefined) throw error;
      if (!fileChangeUnconfirmed(operationKey, refusal))
        return problemResponse(refusal, retryAfter);
      emitDocumentsChanged(['files', 'backlinks', 'graph']);
      return problemResponse({ ...refusal, message: unconfirmedFileChangeGuidance() }, retryAfter);
    }
  })();
}
