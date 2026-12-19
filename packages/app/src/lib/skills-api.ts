import { externalSkillLivePath, skillScopeNameOf } from '@inkeep/openknowledge-core/constants/cc1';
import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import type {
  ProblemType,
  SkillFrontmatter,
  SkillGetSuccess,
  SkillInstallSuccess,
  SkillMoveFailureOutcome,
  SkillScope,
  SkillsImportBulkSuccess,
  SkillsListEntry,
  SkillsReimportBulkSuccess,
} from '@inkeep/openknowledge-core/schemas/api';
import {
  interpretSkillMoveFailure,
  isSkillMoveRetainedDestinationCode,
  normalizeApiWarnings,
  SkillFileGetSuccessSchema,
  SkillOriginSchema,
  SkillPluginIdentitySchema,
  SkillsListEntrySchema,
  SkillsListSuccessSchema,
} from '@inkeep/openknowledge-core/schemas/api';
import { SkillUserTargetEditorSchema } from '@inkeep/openknowledge-core/skill-targets/schema';
import type { SkillCompanionBytes } from '@inkeep/openknowledge-core/skills-catalog/companion-bytes';
import type {
  CatalogSkill,
  SkillDetail,
  SkillDiscover,
  SkillPreview,
  SkillRefResolution,
  SkillsInstalledSuccess,
  SkillsSearchSuccess,
} from '@inkeep/openknowledge-core/skills-catalog/schema';
import {
  isReservedSkillName,
  type SkillUnservableReason,
} from '@inkeep/openknowledge-core/skills-catalog/served-skill';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import type { MessageDescriptor } from '@lingui/core';
import { msg, t } from '@lingui/core/macro';
import { createElement, Fragment, type ReactElement } from 'react';
import { z } from 'zod';
import { renderEntityName, renderFilePath } from '@/components/entity-name';
import {
  type BrainSkillOperation,
  callBrainSkills,
  callDeviceSkills,
  readSkillRegistry,
  type SkillFileAttempt,
} from '@/lib/brain-api-fetch';
import { BrainApiUnavailableError, callBrainApi, connectBrainApi } from '@/lib/brain-api-support';
import { cloudActionOfflineCopy, isCloudBrain } from '@/lib/cloud-connection-copy';
import { cloudLoadErrorMessage, isCloudNetworkError } from '@/lib/cloud-network-error';
import { deviceDetectedSkills, deviceSkills } from '@/lib/device-skills';
import { emitSkillsChanged } from '@/lib/documents-events';
import { resolveErrorMessage } from '@/lib/error-state';
import { nextPageQuery, readEveryPage } from '@/lib/list-pages';
import { connectLocalApi } from '@/lib/local-api-client';
import { messageText, namedMessage } from '@/lib/named-message';
import { appliedBeforeFailing, isNameTakenRefusal, parseApiError } from '@/lib/parse-api-error';
import {
  type BrainRequestScope,
  type ScopeCut,
  scopeCutOf,
  sendWithinScope,
  takeBrainRequestScope,
} from '@/lib/public-api-client';
import {
  brainOpenRefusalTitle,
  publicApiCall,
  thrownWriteMayHaveApplied,
  writeOutcomeUnknown,
} from '@/lib/public-api-failure';
import { clientOutdatedGuidance } from '@/lib/public-api-guidance';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { statusMayClearByWaiting } from '@/lib/server-info-read';
import { hasServerSkillMoves } from '@/lib/server-skill-moves';
import { skillScopeLabel } from '@/lib/skill-scope';
import { skillUnservableReasonText } from '@/lib/skill-unservable-reason';
import {
  readSkillUpload,
  type SkillUploadBundle,
  type SkillUploadRefusal,
} from '@/lib/skill-upload-bundle';
import { isNoticeActive, type ToastId, toast, toastId } from '@/lib/toast';

const recordedOrNull = <T extends z.ZodType>(schema: T) =>
  schema.nullish().transform((value) => value ?? null);

export const SkillsListResponseSchema = z.object({
  ...SkillsListSuccessSchema.shape,
  skills: z.array(
    z.object({
      ...SkillsListEntrySchema.shape,
      unservableReason: z
        .custom<SkillUnservableReason>((value) => typeof value === 'string' && value !== '')
        .optional(),
      origin: z
        .object({
          ...SkillOriginSchema.shape,
          publisher: recordedOrNull(z.string()),
          skill: recordedOrNull(z.string()),
          autoUpdate: recordedOrNull(z.boolean()),
        })
        .optional(),
      plugin: z
        .object({ ...SkillPluginIdentitySchema.shape, url: recordedOrNull(z.string()) })
        .optional(),
    }),
  ),
});

interface SkillsCall {
  readonly query?: Readonly<Record<string, string>>;
  readonly body?: Record<string, unknown>;
  readonly signal?: AbortSignal;
  readonly requestScope?: BrainRequestScope;
}

function callSkills(
  operation: BrainSkillOperation,
  scope: SkillScope | undefined,
  { query, body, signal, requestScope }: SkillsCall = {},
): Promise<Response> {
  return scope === 'global'
    ? callDeviceSkills(operation, { query, body, signal })
    : callBrainSkills(operation, { query, body, signal, scope: requestScope });
}

async function readErrorBody(res: Response): Promise<string> {
  const body = (await res.json().catch(() => null)) as unknown;
  return parseApiError(body) ?? `HTTP ${res.status}`;
}

const PATH_ESCAPE_PROBLEM = 'urn:openknowledge:error:path-escape' satisfies ProblemType;
const SYMLINK_LOOP_PROBLEM = 'urn:openknowledge:error:symlink-loop' satisfies ProblemType;

function skillLinkRefusalText(problem: unknown): string | undefined {
  const type = readField(problem, 'type');
  if (type === PATH_ESCAPE_PROBLEM) return t`A link can only point to something inside this brain.`;
  if (type === SYMLINK_LOOP_PROBLEM) return t`That link would loop back on itself.`;
  return undefined;
}

type WriteResult<T> =
  | ({ ok: true } & T)
  | { ok: false; error: string; committed?: boolean; cut?: ScopeCut };

function cutOf(error: unknown): { cut?: ScopeCut } {
  const cut = scopeCutOf(error);
  return cut === null ? {} : { cut };
}

function localServerMissing(): { ok: false; error: string } {
  return { ok: false, error: t`This action is unavailable on this server` };
}

function connectLocalSkills(scope?: BrainRequestScope) {
  return connectLocalApi({
    validation: 'except-outputs',
    ...(scope === undefined ? {} : { scope }),
  });
}

async function getJson<T extends object>(response: Promise<Response>): Promise<WriteResult<T>> {
  try {
    const res = await response;
    if (!res.ok) return { ok: false, error: await readErrorBody(res) };
    const body = (await res.json()) as T;
    return { ok: true, ...body };
  } catch (err) {
    return { ok: false, error: cloudLoadErrorMessage(err, String(err)) };
  }
}

export async function searchSkills(query: string): Promise<WriteResult<SkillsSearchSuccess>> {
  const q = query.trim();
  if (q.length < 2) return { ok: true, items: [], backend: 'skills.sh', degraded: false };
  return getJson<SkillsSearchSuccess>(readSkillRegistry('search', { q }));
}

export async function listSkills(
  scope?: SkillScope,
  signal?: AbortSignal,
): Promise<{ ok: true; skills: SkillsListEntry[] } | { ok: false; error: string }> {
  const res = await getJson<Record<string, unknown>>(
    callSkills('list', scope, { query: scope ? { scope } : undefined, signal }),
  );
  if (!res.ok) return res;
  const { ok: _envelope, ...body } = res;
  const parsed = SkillsListResponseSchema.safeParse(body);
  return parsed.success
    ? { ok: true, skills: parsed.data.skills }
    : { ok: false, error: t`The skills list did not match its schema.` };
}

export async function fetchSkillDetail(input: {
  source: string;
  name: string;
}): Promise<WriteResult<SkillDetail>> {
  return getJson<SkillDetail>(
    readSkillRegistry('card', { source: input.source, name: input.name }),
  );
}

export async function fetchSkillPreview(
  input: { source: string; name: string },
  signal?: AbortSignal,
): Promise<WriteResult<SkillPreview>> {
  if (input.source.startsWith('/') || /^[A-Za-z]:[\\/]/.test(input.source))
    return { ok: false, error: t`This action is unavailable on this server` };
  return getJson<SkillPreview>(
    readSkillRegistry('content', { source: input.source, name: input.name }, signal),
  );
}

export async function fetchDetectedSkillPreview(
  input: { scope: SkillScope; source: string },
  signal?: AbortSignal,
): Promise<WriteResult<SkillPreview>> {
  try {
    const detected =
      input.scope === 'global'
        ? deviceDetectedSkills()
        : hasServerSkillMoves()
          ? (await connectLocalSkills())?.detectedSkills
          : undefined;
    if (detected == null) return { ok: false, error: t`This action is unavailable on this server` };
    const options = signal ? { signal } : {};
    const { items } = await readEveryPage((cursor) =>
      detected.list(nextPageQuery(cursor), options),
    );
    const item = items.find((skill) => skill.path === input.source);
    if (item === undefined) {
      const device = input.scope === 'global' ? deviceSkills() : null;
      const listed =
        device == null
          ? undefined
          : await readEveryPage((cursor) => device.list(nextPageQuery(cursor), options));
      const copy = listed?.items
        .flatMap((skill) => skill.forks.map((fork) => ({ name: skill.name, fork })))
        .find(({ fork }) => fork.path === input.source);
      if (copy === undefined) return { ok: false, error: t`This skill is no longer detected.` };
      const file = await detected.files.get({ skillPath: input.source, path: 'SKILL.md' }, options);
      return {
        ok: true,
        name: copy.name,
        description: copy.fork.description ?? '',
        skillMd: file.text ?? '',
        files: [],
      };
    }
    const [skillMd, ...files] = await Promise.all(
      ['SKILL.md', ...item.filePaths.filter((path) => path !== 'SKILL.md')].map((path) =>
        detected.files.get({ skillPath: item.path, path }, options),
      ),
    );
    return {
      ok: true,
      name: item.name,
      description: item.description,
      skillMd: skillMd?.text ?? '',
      files: files.map((file) => ({ relPath: file.path, content: file.text })),
      ...(item.plugin === null
        ? {}
        : {
            plugin: {
              provider: item.plugin.provider,
              plugin: item.plugin.name,
              version: null,
              marketplace: item.plugin.marketplace,
              repositoryUrl: item.plugin.url,
            },
          }),
    };
  } catch (err) {
    return { ok: false, error: cloudLoadErrorMessage(err, String(err)) };
  }
}

export async function resolveGlobalSkillFork(input: {
  name: string;
  keep: string;
}): Promise<WriteResult<{ warnings: string[] }>> {
  const device = deviceSkills();
  const editor = SkillUserTargetEditorSchema.safeParse(input.keep);
  if (device === null || (input.keep !== 'agents' && !editor.success))
    return { ok: false, error: t`This action is unavailable on this server` };
  try {
    const { warnings = [] } = await device.resolveFork({
      name: input.name,
      keep: editor.success ? editor.data : 'agents',
    });
    emitSkillsChanged();
    return { ok: true, warnings: warnings.map((warning) => warning.detail) };
  } catch (err) {
    return { ok: false, error: resolveErrorMessage(err, String(err)) };
  }
}

export async function fetchInstalledSkillPreview(
  input: { scope: SkillScope; name: string },
  signal?: AbortSignal,
): Promise<WriteResult<SkillPreview>> {
  const [detail, skillMd] = await Promise.all([
    getJson<SkillGetSuccess>(
      callSkills('get', input.scope, { query: { name: input.name, scope: input.scope }, signal }),
    ),
    getSkillFile({ ...input, path: 'SKILL.md', signal }),
  ]);
  if (!detail.ok) return detail;
  if (!skillMd.ok) return { ok: false, error: skillMd.error };
  return {
    ok: true,
    name: detail.skill.name,
    description: detail.skill.frontmatter.description || null,
    skillMd: skillMd.text,
    files: (detail.skill.files ?? []).map((file) => ({ relPath: file.path, content: file.text })),
  };
}

export async function resolveSkillRef(
  input: { ref: string; scope: SkillScope; from: string },
  signal?: AbortSignal,
): Promise<WriteResult<SkillRefResolution>> {
  const resolveIn = (scope: SkillScope) =>
    getJson<SkillRefResolution>(callSkills('resolveRef', scope, { query: { ...input }, signal }));
  if (input.scope === 'global') {
    const global = await resolveIn('global');
    if (!global.ok || global.kind !== 'none') return global;
  }
  return resolveIn('project');
}

export async function discoverSkillsInSource(
  source: string,
  signal?: AbortSignal,
): Promise<WriteResult<SkillDiscover>> {
  return getJson<SkillDiscover>(readSkillRegistry('discover', { source }, signal));
}

type DetectedSkill = Awaited<
  ReturnType<NonNullable<ReturnType<typeof deviceDetectedSkills>>['list']>
>['items'][number];

function detectedCatalogSkill(item: DetectedSkill, scope: SkillScope): CatalogSkill {
  return {
    name: item.name,
    description: item.description ?? '',
    files: {
      skillMd: `${item.path}/SKILL.md`,
      scripts: [],
      references: item.filePaths
        .filter((file) => file !== 'SKILL.md')
        .map((file) => `${item.path}/${file}`),
    },
    sourceHarness: item.hosts[0] ?? '',
    sourceHarnesses: item.hosts,
    home: item.path,
    provenance: {
      scope: scope === 'global' ? 'user' : 'project',
      ...(item.plugin === null
        ? {}
        : {
            plugin: item.plugin.name,
            marketplace: item.plugin.marketplace,
            pluginProvider: item.plugin.provider,
            ...(item.plugin.url === null ? {} : { repositoryUrl: item.plugin.url }),
          }),
    },
    inert: { commands: false, hooks: false, mcp: false },
    ...(scope === 'project' && item.outsideBrain ? { outsideProject: true } : {}),
  };
}

async function listBrainDetectedSkills(): Promise<CatalogSkill[]> {
  const api = await connectLocalSkills();
  if (api === undefined) return [];
  try {
    const { items } = await readEveryPage((cursor) =>
      api.detectedSkills.list(nextPageQuery(cursor)),
    );
    return items.map((item) => detectedCatalogSkill(item, 'project'));
  } catch (err) {
    console.warn('[skills] the brain detected skills could not be listed:', err);
    return [];
  }
}

export async function listDetectedSkills(): Promise<WriteResult<SkillsInstalledSuccess>> {
  const device = deviceDetectedSkills();
  try {
    const [brain, global] = await Promise.all([
      listBrainDetectedSkills(),
      device === null
        ? { items: [] }
        : readEveryPage((cursor) => device.list(nextPageQuery(cursor))),
    ]);
    return {
      ok: true,
      skills: [...brain, ...global.items.map((item) => detectedCatalogSkill(item, 'global'))],
      packs: [],
    };
  } catch (err) {
    return { ok: false, error: cloudLoadErrorMessage(err, String(err)) };
  }
}

export type EditExternalSkillResult =
  | { ok: true; documentPath: string }
  | { ok: false; error: string; excludedFromProject?: true };

export async function editExternalSkill(input: {
  name: string;
  home: string;
}): Promise<EditExternalSkillResult> {
  try {
    const api = await connectLocalSkills();
    if (api === undefined) return localServerMissing();
    const opened = await api.skills.openExternal({ name: input.name, path: input.home });
    const path = readField(opened, 'path');
    const id = readField(opened, 'id');
    if (typeof path !== 'string' || (id !== null && typeof id !== 'string')) {
      return { ok: false, error: t`Server returned a malformed response.` };
    }
    return {
      ok: true,
      documentPath: id === null ? externalSkillLivePath(input.name) : path,
    };
  } catch (err) {
    const error = resolveErrorMessage(err, String(err));
    return classifyPublicApiError(err).cause === 'EXCLUDED_FROM_BRAIN'
      ? { ok: false, error, excludedFromProject: true }
      : { ok: false, error };
  }
}

export async function saveSkill(input: {
  scope: SkillScope;
  name: string;
  host?: string;
  frontmatter: SkillFrontmatter;
  body: string;
  createOnly?: true;
}): Promise<SkillFileWriteResult<{ warnings: string[]; path?: string }>> {
  try {
    const res = await callSkills('replace', input.scope, { body: input });
    if (!res.ok) {
      const problem: unknown = await res.json().catch(() => null);
      const error = parseApiError(problem) ?? `HTTP ${res.status}`;
      if (res.status === 409 && isNameTakenRefusal(problem)) {
        emitSkillsChanged();
        return { ok: false, error, exists: true };
      }
      return { ok: false, error };
    }
    const payload = (await res.json().catch(() => null)) as {
      warnings?: string[];
      path?: string;
    } | null;
    emitSkillsChanged();
    return {
      ok: true,
      warnings: payload?.warnings ?? [],
      ...(typeof payload?.path === 'string' ? { path: payload.path } : {}),
    };
  } catch (err) {
    return { ok: false, error: resolveErrorMessage(err, String(err)) };
  }
}

export async function importSkill(
  input: {
    source: string;
    skill?: string;
    scope?: SkillScope;
    install?: boolean;
    files?: readonly { path: string; text: string }[];
    companions?: readonly SkillCompanionBytes[];
    replace?: boolean;
  },
  requestScope?: BrainRequestScope,
): Promise<
  | {
      ok: true;
      name: string;
      path?: string;
      alreadyImported: boolean;
      warnings: string[];
    }
  | { ok: false; error: string; status?: number; skills?: string[] }
> {
  try {
    const res = await callSkills('import', input.scope, { body: input, requestScope });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as {
        title?: unknown;
        detail?: unknown;
      } | null;
      const invalid =
        /^Invalid skill bundle\. (\S+)$/.exec(String(body?.title ?? ''))?.[1] ??
        (body?.title === 'Invalid skill bundle.' ? body.detail : undefined);
      const reasonText =
        typeof invalid === 'string' ? skillUnservableReasonText(invalid) : undefined;
      const error = reasonText
        ? t`Invalid skill bundle: ${reasonText}`
        : (parseApiError(body) ?? `HTTP ${res.status}`);
      const skills =
        typeof body?.detail === 'string' && /multiple skills/i.test(String(body?.title ?? ''))
          ? String(body.detail)
              .split(', ')
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;
      return { ok: false, error, status: res.status, ...(skills ? { skills } : {}) };
    }
    const payload = (await res.json().catch(() => null)) as {
      name?: string;
      path?: string;
      alreadyImported?: boolean;
      warnings?: string[];
    } | null;
    if (!payload || typeof payload.name !== 'string') {
      return { ok: false, error: t`Server returned a malformed import response.` };
    }
    emitSkillsChanged();
    return {
      ok: true,
      name: payload.name,
      ...(typeof payload.path === 'string' && payload.alreadyImported !== true
        ? { path: payload.path }
        : {}),
      alreadyImported: payload?.alreadyImported ?? false,
      warnings: payload?.warnings ?? [],
    };
  } catch (err) {
    return { ok: false, error: resolveErrorMessage(err, String(err)) };
  }
}

export async function importSkillsBulk(
  input: {
    source: string;
    skills: string[];
    scope: SkillScope;
    install?: boolean;
  },
  requestScope?: BrainRequestScope,
): Promise<WriteResult<SkillsImportBulkSuccess>> {
  try {
    const res = await callSkills('importEach', input.scope, { body: input, requestScope });
    if (!res.ok) return { ok: false, error: await readErrorBody(res) };
    const payload = (await res.json().catch(() => null)) as SkillsImportBulkSuccess | null;
    if (!payload || !Array.isArray(payload.results)) {
      return { ok: false, error: t`Server returned a malformed import response.` };
    }
    emitSkillsChanged();
    return { ok: true, ...payload };
  } catch (err) {
    return { ok: false, error: resolveErrorMessage(err, String(err)) };
  }
}

const UPLOAD_REFUSAL_TEXT = {
  empty: () => t`No files uploaded.`,
  invalid_archive: () => t`Invalid or unsafe archive.`,
  too_large: () => t`The upload exceeds the size limits.`,
  unsafe_path: () => t`Unsafe file path in upload.`,
  no_skill: () => t`No SKILL.md found in the upload.`,
  multiple_skills: () => t`Upload contains multiple skills; upload one at a time.`,
  invalid_name: () => t`Invalid skill name.`,
} satisfies Record<SkillUploadRefusal, () => string>;

export async function uploadSkill(
  files: readonly File[],
  scope: SkillScope,
): Promise<
  WriteResult<{
    name: string;
    alreadyImported: boolean;
    warnings: string[];
  }>
> {
  let bundle: SkillUploadBundle;
  try {
    bundle = await readSkillUpload(files);
  } catch (err) {
    return { ok: false, error: resolveErrorMessage(err, String(err)) };
  }
  if (!bundle.ok) return { ok: false, error: UPLOAD_REFUSAL_TEXT[bundle.reason]() };
  const { name, label } = bundle;
  const imported = await importSkill({
    source: `upload:${label}`,
    skill: name,
    scope,
    files: bundle.files,
    ...(bundle.companions.length > 0 ? { companions: bundle.companions } : {}),
  });
  if (imported.ok) return imported;
  return {
    ok: false,
    error:
      imported.status === 409 && scope !== 'global'
        ? t`A skill named ${name} already exists in this brain. Delete it in the Skills sidebar, or rename the skill in the bundle and upload again.`
        : imported.error,
  };
}

function nextCopyName(base: string, existing: ReadonlySet<string>): string {
  const first = `${base}-copy`;
  if (!existing.has(first)) return first;
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${base}-copy-${i}`;
    if (!existing.has(candidate)) return candidate;
  }
  return `${base}-copy-${existing.size + 1}`;
}

export async function duplicateSkill(input: {
  scope: SkillScope;
  name: string;
  host?: string;
  existingNames: ReadonlySet<string>;
}): Promise<WriteResult<{ name: string }>> {
  try {
    const toName = nextCopyName(input.name, input.existingNames);
    const res = await callSkills('duplicate', input.scope, {
      body: {
        scope: input.scope,
        name: input.name,
        ...(input.host === undefined ? {} : { host: input.host }),
        toName,
      },
    });
    if (!res.ok) return { ok: false, error: await readErrorBody(res) };
    const payload = (await res.json().catch(() => null)) as { name?: unknown } | null;
    if (typeof payload?.name !== 'string') {
      return { ok: false, error: t`Server returned a malformed duplicate response.` };
    }
    emitSkillsChanged();
    return { ok: true, name: payload.name };
  } catch (err) {
    return { ok: false, error: resolveErrorMessage(err, String(err)) };
  }
}

export type MoveSkillScopeResult =
  | {
      ok: true;
      scope: SkillScope;
      path?: string;
      droppedLocations: string[];
      warnings?: string[];
    }
  | {
      ok: false;
      error: string;
      outcome: SkillMoveFailureOutcome;
      droppedLocations: string[];
      cut?: ScopeCut;
    };

export function skillMoveMayHaveApplied(result: MoveSkillScopeResult): boolean {
  if (result.ok) return false;
  if (result.cut === 'in-flight') return true;
  const { outcome } = result;
  if (outcome.kind === 'coherent' && outcome.moveState === 'partially_applied') return true;
  if (result.cut === 'not-sent') return false;
  return !(outcome.kind === 'coherent' && outcome.moveState === 'nothing_written');
}

function skillMoveRetainedToastId(toScope: SkillScope, name: string): ToastId {
  return toastId(`skill-move-retained:${toScope}:${name}`);
}

function skillMoveRetainedBatchToastId(toScope: SkillScope): ToastId {
  return toastId(`skill-move-retained-batch:${toScope}`);
}

interface RetainedBatch {
  readonly destinations: Map<string, 'redundant' | 'uncertain'>;
  readonly title: ReactElement;
}

const retainedBatches = new Map<SkillScope, RetainedBatch>();

function clearSkillMoveRetained(scope: SkillScope, name: string): void {
  toast.clear(skillMoveRetainedToastId(scope, name));
  const batch = retainedBatches.get(scope);
  if (!batch?.destinations.delete(name)) return;
  const id = skillMoveRetainedBatchToastId(scope);
  if (batch.destinations.size === 0) {
    retainedBatches.delete(scope);
    toast.clear(id);
  } else if (isNoticeActive(id)) {
    toast.show(retainedBatchNotice(scope, batch));
  }
}

function skillMoveRetentionClass(
  outcome: SkillMoveFailureOutcome,
): 'none' | 'redundant' | 'uncertain' {
  if (outcome.kind === 'unverified') return 'uncertain';
  const retained =
    outcome.moveState !== undefined && isSkillMoveRetainedDestinationCode(outcome.moveState);
  if (!retained && outcome.retentionLedger === undefined) return 'none';
  if (outcome.retentionLedger !== undefined) return 'uncertain';
  return outcome.sourceState === 'intact' ? 'redundant' : 'uncertain';
}

interface RetainedSkillMoveNotice {
  readonly description: ReactElement;
  readonly id: ToastId;
  readonly lifetime: { readonly kind: 'until-closed' };
}

export function skillMoveRetainedCopyToast(input: {
  outcome: SkillMoveFailureOutcome;
  name: string;
  toScope: SkillScope;
}): RetainedSkillMoveNotice | undefined {
  const { outcome, name, toScope } = input;
  const retention = skillMoveRetentionClass(outcome);
  if (retention === 'none') return undefined;
  const id = skillMoveRetainedToastId(toScope, name);
  const scopeLabel = renderLocalizedMessage(skillScopeLabel[toScope]);
  const skillName = renderEntityName(name);
  if (outcome.kind === 'unverified') {
    const names = skillName;
    return {
      description: renderLocalizedMessage(
        msg({
          message:
            "A copy may remain in {scopeLabel} for: {names}. Don't delete anything there before comparing it with the original: it may hold the only copy of files a failed move already removed.",
        }),
        { scopeLabel, names },
      ),
      id,
      lifetime: { kind: 'until-closed' },
    };
  }
  if (outcome.retentionLedger !== undefined) {
    return {
      description: renderLocalizedMessage(
        msg({
          message:
            "Something named {name} is already in {scopeLabel}, and the server couldn't confirm what it is. An earlier failed move may have kept it there on purpose: compare it with the original before you delete or replace it.",
        }),
        { name: skillName, scopeLabel },
      ),
      id,
      lifetime: { kind: 'until-closed' },
    };
  }
  const description =
    retention === 'redundant'
      ? renderLocalizedMessage(
          msg({
            message:
              'The copy of {name} kept in {scopeLabel} is a redundant duplicate: the original was verified unchanged. Remove that copy, then retry the move.',
          }),
          { name: skillName, scopeLabel },
        )
      : renderLocalizedMessage(
          msg({
            message:
              "A copy of {name} was kept in {scopeLabel} on purpose. Don't delete it before comparing it with the original: it may hold the only copy of files the failed move already removed.",
          }),
          { name: skillName, scopeLabel },
        );
  return { description, id, lifetime: { kind: 'until-closed' } };
}

const RETAINED_NAMES_SHOWN = 3;

function retainedNamesText(names: readonly string[]) {
  const shown = createElement(
    Fragment,
    null,
    names
      .slice(0, RETAINED_NAMES_SHOWN)
      .map((name, index) =>
        createElement(Fragment, { key: name }, index === 0 ? null : ', ', renderEntityName(name)),
      ),
  );
  if (names.length <= RETAINED_NAMES_SHOWN) return shown;
  const more = names.length - RETAINED_NAMES_SHOWN;
  return renderLocalizedMessage(msg({ message: '{shown} and {more} more' }), { shown, more });
}

export function skillMoveRetainedBatchToast(input: {
  failures: readonly { name: string; outcome: SkillMoveFailureOutcome }[];
  moved: number;
  total: number;
  toScope: SkillScope;
}) {
  const { failures, moved, total, toScope } = input;
  const destinations: RetainedBatch['destinations'] = new Map();
  for (const { name, outcome } of failures) {
    const retention = skillMoveRetentionClass(outcome);
    if (retention !== 'none' && destinations.get(name) !== 'uncertain')
      destinations.set(name, retention);
  }
  if (destinations.size === 0) return undefined;
  const title = renderLocalizedMessage(
    msg({ message: 'Moved {moved} of {total} skills to {scopeLabel}' }),
    { moved, total, scopeLabel: renderLocalizedMessage(skillScopeLabel[toScope]) },
  );
  const batch = { title, destinations };
  retainedBatches.set(toScope, batch);
  return retainedBatchNotice(toScope, batch);
}

function retainedBatchNotice(toScope: SkillScope, { title, destinations }: RetainedBatch) {
  const scopeLabel = renderLocalizedMessage(skillScopeLabel[toScope]);
  const names = retainedNamesText([...destinations.keys()]);
  const description = [...destinations.values()].includes('uncertain')
    ? renderLocalizedMessage(
        msg({
          message:
            "A copy may remain in {scopeLabel} for: {names}. Don't delete anything there before comparing it with the original: it may hold the only copy of files a failed move already removed.",
        }),
        { scopeLabel, names },
      )
    : renderLocalizedMessage(
        msg({
          message:
            'A redundant copy was kept in {scopeLabel} for: {names}. Each original was verified unchanged, so remove those copies and retry the move.',
        }),
        { scopeLabel, names },
      );
  return {
    title,
    description,
    tone: 'warning',
    id: skillMoveRetainedBatchToastId(toScope),
    lifetime: { kind: 'until-closed' },
  } as const;
}

function readField(body: unknown, key: string): unknown {
  return body === null || typeof body !== 'object'
    ? undefined
    : (body as Record<string, unknown>)[key];
}

const RESERVED_NAME_PROBLEM =
  'urn:openknowledge:error:reserved-document-name' satisfies ProblemType;
const CLIENT_OUTDATED_PROBLEM = 'urn:openknowledge:error:client-outdated' satisfies ProblemType;
const SKILL_FOLDER_LINKED_PROBLEM =
  'urn:openknowledge:error:skill-folder-linked' satisfies ProblemType;
const SKILL_FORKED_PROBLEM = 'urn:openknowledge:error:skill-forked' satisfies ProblemType;
const DOCUMENT_ALREADY_EXISTS_PROBLEM =
  'urn:openknowledge:error:document-already-exists' satisfies ProblemType;
const CONCURRENT_OPERATION_PROBLEM =
  'urn:openknowledge:error:concurrent-operation' satisfies ProblemType;

function writeRefusalDescription(status: number, problem: unknown): string | undefined {
  const type = readField(problem, 'type');
  if (type === CLIENT_OUTDATED_PROBLEM) return clientOutdatedGuidance();
  if (status === 403 && type === 'urn:openknowledge:error:forbidden')
    return t`You don't have permission to change skills here.`;
  const opening = brainOpenRefusalTitle(problem);
  if (opening !== undefined) return opening;
  if (readField(problem, 'retryable') === false) return undefined;
  if (statusMayClearByWaiting(status)) return t`Try again.`;
  return undefined;
}

function unansweredWrite(err: unknown): string {
  if (err instanceof Error && err.cause instanceof BrainApiUnavailableError)
    return cloudActionOfflineCopy();
  return isCloudNetworkError(err) ? cloudActionOfflineCopy() : t`Try again.`;
}

function firstRenamedFolder(problem: unknown): string | undefined {
  const renamed = readField(problem, 'renamedPaths') ?? readField(problem, 'renamed');
  const folder = Array.isArray(renamed) ? readField(renamed[0], 'toPath') : undefined;
  return typeof folder === 'string' ? folder : undefined;
}

function parseDroppedLocations(body: unknown): string[] {
  const value = readField(body, 'droppedLocations');
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

function moveCopyRemoved(err: unknown): unknown {
  const data = readField(err, 'data');
  const sent = readField(data, 'copyRemoved');
  if (sent !== undefined) return sent;
  if (readField(data, 'committed') === false) return true;
  const failure = classifyPublicApiError(err);
  return failure.source === 'api' && failure.defined && failure.status < 500 ? true : undefined;
}

function scopeMove(name: string, fromScope: SkillScope, toScope: SkillScope) {
  return { name, fromScope: skillScopeNameOf(fromScope), toScope: skillScopeNameOf(toScope) };
}

async function moveDeviceSkillScope(
  name: string,
  fromScope: SkillScope,
  toScope: SkillScope,
  requestScope: BrainRequestScope,
): Promise<MoveSkillScopeResult> {
  const device = deviceSkills();
  const { brain } = requestScope;
  if (device === null || brain === null || brain.kind === 'lone-file')
    return { ...localServerMissing(), outcome: { kind: 'coherent' }, droppedLocations: [] };
  const { brainId } = brain.brain;
  try {
    const { path, warnings = [] } = await sendWithinScope(requestScope, null, (signal) =>
      device.moveScope({ ...scopeMove(name, fromScope, toScope), brainId }, { signal }),
    );
    return {
      ok: true,
      scope: toScope,
      ...(toScope === 'project' ? { path: path.replace(/\/SKILL\.md$/, '') } : {}),
      droppedLocations: [],
      ...(warnings.length > 0 ? { warnings: warnings.map(({ detail }) => detail) } : {}),
    };
  } catch (err) {
    const copyRemoved = moveCopyRemoved(err);
    const displayName = escapeNameForDisplay(name);
    const error = resolveErrorMessage(err, String(err));
    return {
      ...cutOf(err),
      ok: false,
      error:
        copyRemoved === false
          ? t`The move may be partially applied. Check both places for ${displayName}. ${error}`
          : error,
      outcome: {
        kind: 'coherent',
        ...(typeof copyRemoved === 'boolean'
          ? { moveState: copyRemoved ? 'nothing_written' : 'partially_applied' }
          : {}),
      },
      droppedLocations: [],
    };
  }
}

export async function moveSkillScope(
  input: {
    name: string;
    fromScope: SkillScope;
    toScope: SkillScope;
  },
  requestScope: BrainRequestScope = takeBrainRequestScope(),
): Promise<MoveSkillScopeResult> {
  const { name, fromScope, toScope } = input;
  if (fromScope === toScope) return { ok: true, scope: toScope, droppedLocations: [] };
  if (!hasServerSkillMoves()) {
    try {
      const moved = await moveDeviceSkillScope(name, fromScope, toScope, requestScope);
      if (moved.ok) clearSkillMoveRetained(toScope, name);
      return moved;
    } finally {
      emitSkillsChanged();
    }
  }
  try {
    const api = await connectLocalSkills(requestScope);
    if (api === undefined) {
      return { ...localServerMissing(), outcome: { kind: 'coherent' }, droppedLocations: [] };
    }
    const payload: unknown = await api.skills.moveScope(scopeMove(name, fromScope, toScope));
    const path = readField(payload, 'path');
    const sent = readField(payload, 'warnings');
    const warnings = normalizeApiWarnings(
      Array.isArray(sent) ? sent.map((warning) => readField(warning, 'detail')) : sent,
    );
    clearSkillMoveRetained(toScope, name);
    return {
      ok: true,
      scope: toScope,
      ...(typeof path === 'string' ? { path } : {}),
      droppedLocations: parseDroppedLocations(payload),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  } catch (err) {
    const failure = readField(err, 'data');
    const detail = readField(failure, 'detail');
    const message = resolveErrorMessage(err, String(err));
    return {
      ...cutOf(err),
      ok: false,
      error:
        typeof detail === 'string' && detail.length > 0 && !/^[A-Z][A-Z0-9_]*$/.test(detail)
          ? `${message} ${detail}`
          : message,
      outcome: interpretSkillMoveFailure(failure),
      droppedLocations: parseDroppedLocations(failure),
    };
  } finally {
    emitSkillsChanged();
  }
}

export async function moveSkill(
  input: {
    scope: SkillScope;
    fromName: string;
    toName: string;
    host?: string;
    frontmatter?: SkillFrontmatter;
    body?: string;
  },
  requestScope?: BrainRequestScope,
): Promise<
  | { ok: true; outcome: 'renamed'; committed: boolean; warnings: string[]; to?: string }
  | { ok: true; outcome: 'unfinished'; noticeTitle: ReactElement; warnings: string[]; to?: string }
  | { ok: false; error: string; noticeTitle: ReactElement; noticeDescription?: string }
> {
  const projectRequestScope = input.scope === 'project' ? requestScope : undefined;
  const reservedDestination =
    (input.scope === 'global' || isCloudBrain()) && isReservedSkillName(input.toName);
  const outcome = (descriptor: MessageDescriptor, description?: string) => {
    const message = namedMessage(descriptor, { oldName: input.fromName, newName: input.toName });
    const title = messageText(message);
    return {
      ok: false as const,
      error: description === undefined ? title : `${title} ${description}`,
      noticeTitle: message.rich,
      ...(description === undefined ? {} : { noticeDescription: description }),
    };
  };
  const refused = (reason?: string) =>
    outcome(msg({ message: "Couldn't rename {oldName} to {newName}." }), reason);
  try {
    const res = await callSkills('move', input.scope, {
      body: input,
      requestScope: projectRequestScope,
    });
    if (!res.ok) {
      const problem: unknown = await res.json().catch(() => null);
      if (readField(problem, 'committed') === true) {
        const kept = readField(problem, 'kept') ?? readField(problem, 'stranded');
        if (Array.isArray(kept) && kept.length > 0)
          return outcome(
            msg({
              message:
                'Only some copies of {oldName} were renamed to {newName}. The others kept the old name.',
            }),
          );
        if (!projectRequestScope?.signal.aborted) emitSkillsChanged();
        const to = firstRenamedFolder(problem);
        return {
          ok: true,
          outcome: 'unfinished',
          warnings: normalizeApiWarnings(readField(problem, 'warnings')),
          ...(to === undefined ? {} : { to }),
          noticeTitle: renderLocalizedMessage(
            input.scope === 'global'
              ? msg({ message: "Renamed {oldName} to {newName}. Couldn't update {path}." })
              : msg({
                  message: "{oldName} was renamed to {newName}, but a later step didn't finish.",
                }),
            {
              oldName: renderEntityName(input.fromName),
              newName: renderEntityName(input.toName),
              path: renderFilePath('SKILL.md'),
            },
          ),
        };
      }
      if (res.status === 409 && isNameTakenRefusal(problem))
        return outcome(
          msg({
            message: 'The name {newName} is already taken, so choose another name for {oldName}.',
          }),
        );
      const type = readField(problem, 'type');
      if (
        type === RESERVED_NAME_PROBLEM ||
        (res.status === 400 &&
          type === 'urn:openknowledge:error:invalid-request' &&
          reservedDestination)
      )
        return refused(t`That name is reserved. Choose another.`);
      return refused(writeRefusalDescription(res.status, problem));
    }
    const payload: unknown = await res.json().catch(() => null);
    const to = readField(payload, 'to');
    if (!projectRequestScope?.signal.aborted) emitSkillsChanged();
    return {
      ok: true,
      outcome: 'renamed',
      committed: readField(payload, 'committed') === true,
      warnings: normalizeApiWarnings(readField(payload, 'warnings')),
      ...(typeof to === 'string' ? { to } : {}),
    };
  } catch (err) {
    console.warn('[skill-rename] the rename request failed', err);
    return refused(unansweredWrite(err));
  }
}

export async function deleteSkill(
  scope: SkillScope,
  name: string,
  copy: { host?: string; path?: string },
  requestScope?: BrainRequestScope,
): Promise<WriteResult<{ existed: boolean; warnings: string[] }>> {
  const { host, path } = copy;
  try {
    const res = await callSkills('delete', scope, {
      query: { name, scope, ...(host ? { host } : {}), ...(path ? { path } : {}) },
      requestScope,
    });
    if (!res.ok) return { ok: false, error: await readErrorBody(res) };
    const payload = (await res.json().catch(() => null)) as { existed?: boolean } | null;
    emitSkillsChanged();
    if (host === undefined) clearSkillMoveRetained(scope, name);
    return {
      ok: true,
      existed: payload?.existed ?? false,
      warnings: normalizeApiWarnings(readField(payload, 'warnings')),
    };
  } catch (err) {
    return { ok: false, error: resolveErrorMessage(err, String(err)), ...cutOf(err) };
  }
}

function unsentSkillWrite(attempt: SkillFileAttempt | undefined) {
  return attempt !== undefined && attempt.retry === undefined ? { unsent: true as const } : {};
}

function skillFileWriteFailure(error: unknown, attempt: SkillFileAttempt | undefined) {
  return {
    ok: false as const,
    error: resolveErrorMessage(error, String(error)),
    ...(classifyPublicApiError(error).source === 'client'
      ? { unsent: true as const }
      : unsentSkillWrite(attempt)),
  };
}

type SkillFileWriteResult<T> =
  | ({ ok: true } & T)
  | {
      ok: false;
      error: string;
      noticeDescription?: string;
      conflict?: true;
      exists?: true;
      unsent?: true;
    };

export async function writeSkillFile(
  input: {
    fileAttempt?: SkillFileAttempt;
    scope: SkillScope;
    name: string;
    path: string;
    host?: string;
    content: string;
    base?: string;
    createOnly?: true;
  },
  requestScope?: BrainRequestScope,
): Promise<SkillFileWriteResult<{ path: string }>> {
  try {
    const res = await callSkills('filePut', input.scope, { body: input, requestScope });
    if (!res.ok) {
      const problem: unknown = await res.json().catch(() => null);
      const conflict =
        res.status === 409 && readField(problem, 'type') === CONCURRENT_OPERATION_PROBLEM;
      const exists =
        res.status === 409 && readField(problem, 'type') === DOCUMENT_ALREADY_EXISTS_PROBLEM;
      const description = input.createOnly
        ? writeRefusalDescription(res.status, problem)
        : undefined;
      return {
        ok: false,
        error: parseApiError(problem) ?? `HTTP ${res.status}`,
        ...unsentSkillWrite(input.fileAttempt),
        ...(description === undefined ? {} : { noticeDescription: description }),
        ...(conflict ? { conflict: true as const } : {}),
        ...(exists ? { exists: true as const } : {}),
      };
    }
    const payload = (await res.json().catch(() => null)) as {
      path?: string;
    } | null;
    emitSkillsChanged();
    return {
      ok: true,
      path: payload?.path ?? input.path,
    };
  } catch (err) {
    return {
      ...skillFileWriteFailure(err, input.fileAttempt),
      ...(input.createOnly ? { noticeDescription: unansweredWrite(err) } : {}),
    };
  }
}

export async function renameSkillFile(input: {
  fileAttempt?: SkillFileAttempt;
  scope: SkillScope;
  name: string;
  host?: string;
  from: string;
  to: string;
}): Promise<
  SkillFileWriteResult<{
    from: string;
    to: string;
    fromDocumentPath?: string;
    toDocumentPath?: string;
  }>
> {
  try {
    const res = await callSkills('fileMove', input.scope, { body: input });
    if (!res.ok)
      return {
        ok: false,
        error: await readErrorBody(res),
        ...unsentSkillWrite(input.fileAttempt),
      };
    const payload = (await res.json().catch(() => null)) as {
      from?: string;
      to?: string;
      fromDocumentPath?: string;
      toDocumentPath?: string;
    } | null;
    emitSkillsChanged();
    return {
      ok: true,
      from: payload?.from ?? input.from,
      to: payload?.to ?? input.to,
      ...(payload?.fromDocumentPath !== undefined
        ? { fromDocumentPath: payload.fromDocumentPath }
        : {}),
      ...(payload?.toDocumentPath !== undefined ? { toDocumentPath: payload.toDocumentPath } : {}),
    };
  } catch (err) {
    return skillFileWriteFailure(err, input.fileAttempt);
  }
}

export async function deleteSkillFile(input: {
  scope: SkillScope;
  name: string;
  path: string;
  host?: string;
}): Promise<{ ok: true; existed: boolean } | { ok: false; error: string; unconfirmed: boolean }> {
  try {
    const res = await callSkills('fileDelete', input.scope, {
      query: {
        scope: input.scope,
        name: input.name,
        path: input.path,
        ...(input.host !== undefined ? { host: input.host } : {}),
      },
    });
    if (!res.ok) {
      const problem: unknown = await res.json().catch(() => null);
      if (appliedBeforeFailing(problem)) {
        emitSkillsChanged();
        return { ok: true, existed: true };
      }
      return {
        ok: false,
        error: parseApiError(problem) ?? `HTTP ${res.status}`,
        unconfirmed: writeOutcomeUnknown(res),
      };
    }
    const payload = (await res.json().catch(() => null)) as { existed?: boolean } | null;
    emitSkillsChanged();
    return { ok: true, existed: payload?.existed ?? false };
  } catch (err) {
    return {
      ok: false,
      error: resolveErrorMessage(err, String(err)),
      unconfirmed: thrownWriteMayHaveApplied(err),
    };
  }
}

export type StoredSkillFile = { readonly assetPath: string };

const StoredSkillCompanionSchema = z.object(SkillFileGetSuccessSchema.shape.asset.unwrap().shape);

function storedSkillFileOf(downloadPath: string): StoredSkillFile {
  return {
    assetPath: downloadPath.replace(/^\/+/, '').split('/').map(decodeURIComponent).join('/'),
  };
}

type SkillFileReadResult =
  | { ok: true; text: string; revision?: string; storedFile?: StoredSkillFile }
  | { ok: false; status?: number; error: string };

async function getSkillFile(input: {
  scope: SkillScope;
  name: string;
  path: string;
  host?: string;
  signal?: AbortSignal;
}): Promise<SkillFileReadResult> {
  try {
    const res = await callSkills('fileGet', input.scope, {
      query: {
        name: input.name,
        scope: input.scope,
        path: input.path,
        ...(input.host ? { host: input.host } : {}),
      },
      signal: input.signal,
    });
    if (!res.ok) {
      return { ok: false, status: res.status, error: await readErrorBody(res) };
    }
    const detail = (await res.json().catch(() => null)) as {
      text?: unknown;
      revision?: unknown;
      asset?: unknown;
    } | null;
    if (typeof detail?.text !== 'string') {
      return { ok: false, status: res.status, error: `HTTP ${res.status}` };
    }
    const parsed =
      detail.asset !== undefined && detail.text === ''
        ? StoredSkillCompanionSchema.safeParse(detail.asset)
        : null;
    if (parsed?.success === false) {
      return { ok: false, status: res.status, error: `HTTP ${res.status}` };
    }
    const companion = parsed?.data.size === 0 ? null : parsed;
    return {
      ok: true,
      text: detail.text,
      ...(typeof detail.revision === 'string' ? { revision: detail.revision } : {}),
      ...(companion === null ? {} : { storedFile: storedSkillFileOf(companion.data.downloadPath) }),
    };
  } catch (err) {
    return { ok: false, error: cloudLoadErrorMessage(err, String(err)) };
  }
}

export type SkillFileCheck =
  | { readonly kind: 'unchanged' }
  | { readonly kind: 'changed'; readonly text: string; readonly revision?: string }
  | { readonly kind: 'failed'; readonly status?: number };

export async function checkSkillFileText(
  input: {
    scope: SkillScope;
    name: string;
    path: string;
    host?: string;
  },
  revision: string | undefined,
  signal: AbortSignal,
): Promise<SkillFileCheck> {
  try {
    const res = await callSkills('fileGet', input.scope, {
      query: {
        name: input.name,
        scope: input.scope,
        path: input.path,
        ...(input.host ? { host: input.host } : {}),
        ...(revision === undefined ? {} : { revision }),
      },
      signal,
    });
    if (res.status === 204) return { kind: 'unchanged' };
    if (!res.ok) return { kind: 'failed', status: res.status };
    const detail = (await res.json().catch(() => null)) as {
      text?: unknown;
      revision?: unknown;
    } | null;
    if (typeof detail?.text !== 'string') return { kind: 'failed', status: res.status };
    return {
      kind: 'changed',
      text: detail.text,
      ...(typeof detail.revision === 'string' ? { revision: detail.revision } : {}),
    };
  } catch {
    return { kind: 'failed' };
  }
}

export function loadSkillFileText(
  input: {
    scope: SkillScope;
    name: string;
    path: string;
    host?: string;
  },
  signal?: AbortSignal,
): Promise<
  | { ok: true; text: string; revision?: string; storedFile?: StoredSkillFile }
  | { ok: false; status?: number; message?: string }
> {
  return getSkillFile({ ...input, signal }).then((result) =>
    result.ok
      ? {
          ok: true,
          text: result.text,
          ...(result.revision === undefined ? {} : { revision: result.revision }),
          ...(result.storedFile === undefined ? {} : { storedFile: result.storedFile }),
        }
      : {
          ok: false,
          status: result.status,
          ...(isCloudNetworkError(result.error) ? { message: result.error } : {}),
        },
  );
}

export type SkillInstallRefusalReason =
  | 'name-taken'
  | 'folder-linked'
  | 'changed'
  | 'forbidden'
  | 'forked';

function installRefusalReason(
  status: number,
  problem: unknown,
): SkillInstallRefusalReason | undefined {
  if (status === 403) return 'forbidden';
  const type = readField(problem, 'type');
  if (type === SKILL_FOLDER_LINKED_PROBLEM) return 'folder-linked';
  if (type === SKILL_FORKED_PROBLEM) return 'forked';
  if (type === DOCUMENT_ALREADY_EXISTS_PROBLEM) return 'name-taken';
  if (type === CONCURRENT_OPERATION_PROBLEM && status === 409) return 'changed';
  return undefined;
}

export async function installSkill(
  input: {
    scope: SkillScope;
    name: string;
    host?: string;
    targets?: string[];
    source?: 'agents';
  },
  requestScope?: BrainRequestScope,
): Promise<
  | {
      ok: true;
      hosts: string[];
      scripts: boolean;
      warnings: string[];
      warningCodes: SkillInstallSuccess['warningCodes'];
    }
  | {
      ok: false;
      error: string;
      detail?: string;
      reason?: SkillInstallRefusalReason;
      outcome?: 'committed' | 'unknown';
      cut?: ScopeCut;
    }
> {
  try {
    const res = await callSkills('moveToAgents', input.scope, { body: input, requestScope });
    if (!res.ok) {
      const problem = (await res.json().catch(() => null)) as unknown;
      const outcome =
        readField(problem, 'committed') === true
          ? 'committed'
          : res.status === 500
            ? 'unknown'
            : undefined;
      if (outcome !== undefined) emitSkillsChanged();
      const detail = readField(problem, 'detail');
      return {
        ok: false,
        error: skillLinkRefusalText(problem) ?? parseApiError(problem) ?? `HTTP ${res.status}`,
        ...(typeof detail === 'string' && detail.includes(' ') ? { detail } : {}),
        reason: installRefusalReason(res.status, problem),
        ...(outcome === undefined ? {} : { outcome }),
      };
    }
    const payload = (await res.json().catch(() => null)) as {
      hosts?: string[];
      scripts?: boolean;
      warnings?: string[];
      warningCodes?: SkillInstallSuccess['warningCodes'];
    } | null;
    emitSkillsChanged();
    return {
      ok: true,
      hosts: payload?.hosts ?? [],
      scripts: payload?.scripts ?? false,
      warnings: payload?.warnings ?? [],
      warningCodes: payload?.warningCodes ?? [],
    };
  } catch (err) {
    const error = resolveErrorMessage(err, String(err));
    return { ok: false, error, ...cutOf(err) };
  }
}

const REIMPORT_SKILL = publicApiCall((api) => api.brains.skills.reimport);
const SKILL_UPSTREAM = publicApiCall((api) => api.brains.skills.upstream.get);
const REVERT_SKILL = publicApiCall((api) => api.brains.skills.revert);

export async function skillUpdateAvailable(name: string): Promise<boolean> {
  const brain = await connectBrainApi('except-outputs');
  const upstream = await callBrainApi(SKILL_UPSTREAM, brain, (get, brainId) =>
    get({ brainId, name }),
  );
  return upstream.updateAvailable;
}

export async function reimportSkill(input: { name: string }) {
  const brain = await connectBrainApi('except-outputs');
  const result = await callBrainApi(REIMPORT_SKILL, brain, (reimport, brainId) =>
    reimport({ params: { brainId, name: input.name } }),
  );
  emitSkillsChanged();
  return result;
}

export async function revertSkill(input: { name: string }) {
  const brain = await connectBrainApi('except-outputs');
  const result = await callBrainApi(REVERT_SKILL, brain, (revert, brainId) =>
    revert({ params: { brainId, name: input.name } }),
  );
  emitSkillsChanged();
  return result;
}

export async function reimportSkillsBulk(input: {
  names: string[];
  scope: SkillScope;
}): Promise<WriteResult<SkillsReimportBulkSuccess>> {
  try {
    const res = await callSkills('reimportEach', input.scope, { body: input });
    if (!res.ok) return { ok: false, error: await readErrorBody(res) };
    const payload = (await res.json().catch(() => null)) as SkillsReimportBulkSuccess | null;
    if (!payload || !Array.isArray(payload.results)) {
      return { ok: false, error: t`Server returned a malformed update response.` };
    }
    emitSkillsChanged();
    return { ok: true, ...payload };
  } catch (err) {
    return { ok: false, error: resolveErrorMessage(err, String(err)) };
  }
}
