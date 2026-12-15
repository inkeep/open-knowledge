import { parseCloudBrainUrl } from '@inkeep/openknowledge-core';
import type {
  CloudConvertAliasPreviewInput,
  CloudConvertAliasPreviewResult,
  CloudConvertPlanLimit,
  CloudConvertPlanLimitBilling,
  CloudConvertWorkspace,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { workspaceSettingsPathById } from '@inkeep/openknowledge-core/notifications-api';
import {
  type BrainAudience,
  blockedOnlyBy,
  type Capabilities,
  type CloudBrain,
  can,
  classifyPublicApiError,
  createPublicApiClient,
  decodeRefusal,
  isAccountDeactivatedRefusal,
  onlyCloudBrain,
  PlanLimitSchema,
  type PublicApiClient,
  paginate,
  readWorkspaceCapabilities,
  ScopeNotFoundSchema,
  type WorkspaceCapabilityAction,
  whyNot,
} from '@inkeep/openknowledge-core/public-api';
import { knownWorkspaceKind } from '@inkeep/openknowledge-core/public-api-values';
import { ConvertProblemError, isConvertSignal } from './errors.ts';

export type ConvertFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface ConvertAccountApi {
  readonly client: PublicApiClient;
  readonly apiOrigin: string;
  readonly token: () => Promise<string>;
  readonly fetch: ConvertFetch;
}

export function createConvertAccountApi(input: {
  readonly apiOrigin: string;
  readonly token: () => Promise<string>;
  readonly fetch: ConvertFetch;
}): ConvertAccountApi {
  return {
    ...input,
    client: createPublicApiClient({
      connection: { connectionType: 'desktop' },
      validation: 'except-outputs',
      origin: input.apiOrigin,
      token: input.token,
      fetch: (url, init) => input.fetch(String(url), init),
    }),
  };
}

const CREATE_BRAIN_TIMEOUT_MS = 120_000;

export async function readConvertAccount(api: ConvertAccountApi): Promise<{
  readonly userId: string;
  readonly email: string;
  readonly workspaces: readonly CloudConvertWorkspace[];
}> {
  const me = await api.client.me.get();
  const workspaces: CloudConvertWorkspace[] = [];
  for await (const workspace of paginate(api.client.workspaces.list, {
    limit: 100,
    sortOrder: 'asc' as const,
  })) {
    const capabilities = readWorkspaceCapabilities(workspace.capabilities);
    workspaces.push({
      workspaceId: workspace.id,
      name: workspace.name,
      alias: workspace.alias,
      kind: knownWorkspaceKind(workspace.kind) ?? null,
      canCreate: can(capabilities, 'createBrains'),
      readOnly: whyNot(capabilities, 'createBrains').includes('workspace_read_only'),
      ...(blockedOnlyBy(whyNot(capabilities, 'createBrains'), 'plan_limit')
        ? { brainLimit: { billing: billingAccessOf(api, workspace) } }
        : {}),
    });
  }
  return { userId: me.userId, email: me.email, workspaces };
}

type PublicApiFailure = ReturnType<typeof classifyPublicApiError>;

export class ConvertAccountRequestError extends Error {
  override readonly name = 'ConvertAccountRequestError';
  readonly status: number | null;
  readonly requestId: string | null;
  readonly kind: PublicApiFailure['kind'];
  readonly source: PublicApiFailure['source'];
  readonly cloudUnavailable: boolean;
  readonly transient: boolean;
  constructor(step: string, cause: unknown) {
    const failure = classifyPublicApiError(cause);
    const status = failure.status ?? null;
    const requestId = requestIdOf(cause);
    super(
      `${step} failed${
        status === null ? `: ${causeSummary(cause, failure.kind)}` : ` with HTTP ${status}`
      }${requestId === null ? '' : ` (request ${requestId})`}`,
      { cause },
    );
    this.status = status;
    this.requestId = requestId;
    this.kind = failure.kind;
    this.source = failure.source;
    const answered = failure.source === 'api' || failure.source === 'gateway';
    this.cloudUnavailable =
      answered &&
      (failure.kind === 'unavailable' ||
        failure.kind === 'rate-limited' ||
        failure.kind === 'internal' ||
        failure.kind === 'timeout');
    this.transient =
      this.cloudUnavailable || failure.kind === 'network' || failure.kind === 'timeout';
  }
}

function causeSummary(cause: unknown, kind: string): string {
  const message = cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : '';
  return message.length > 0 ? message : kind;
}

function requestIdOf(err: unknown): string | null {
  if (typeof err !== 'object' || err === null) return null;
  const data = (err as { data?: unknown }).data;
  if (typeof data !== 'object' || data === null) return null;
  const requestId = (data as { requestId?: unknown }).requestId;
  return typeof requestId === 'string' && requestId.length > 0 ? requestId : null;
}

export async function accountRequest<T>(step: string, request: () => Promise<T>): Promise<T> {
  try {
    return await request();
  } catch (error) {
    if (isConvertSignal(error)) throw error;
    throw new ConvertAccountRequestError(step, error);
  }
}

export interface CreatedImportBrain {
  readonly projectId: string;
  readonly projectUrl: string;
}

export class ConvertCreateError extends Error {
  override readonly name = 'ConvertCreateError';
  readonly reason: 'conflict' | 'forbidden' | 'failed' | 'timeout';
  constructor(reason: 'conflict' | 'forbidden' | 'failed' | 'timeout', message: string) {
    super(message);
    this.reason = reason;
  }
}

export class ConvertPlanLimitError extends Error {
  override readonly name = 'ConvertPlanLimitError';
  readonly planLimit: CloudConvertPlanLimit;
  constructor(planLimit: CloudConvertPlanLimit, message: string) {
    super(message);
    this.planLimit = planLimit;
  }
}

function billingAccessOf(
  api: ConvertAccountApi,
  workspace: {
    readonly id: string;
    readonly capabilities: Capabilities<WorkspaceCapabilityAction>;
  },
): CloudConvertPlanLimitBilling {
  return can(readWorkspaceCapabilities(workspace.capabilities), 'manageBilling')
    ? {
        access: 'manage',
        url: new URL(workspaceSettingsPathById(workspace.id, 'billing'), api.apiOrigin).href,
      }
    : { access: 'none' };
}

async function workspaceBillingAccess(
  api: ConvertAccountApi,
  workspaceId: string,
): Promise<CloudConvertPlanLimitBilling> {
  for await (const workspace of paginate(api.client.workspaces.list, { limit: 100 }))
    if (workspace.id === workspaceId) return billingAccessOf(api, workspace);
  return { access: 'none' };
}

async function planLimitRefusal(
  api: ConvertAccountApi,
  workspaceId: string,
  err: unknown,
): Promise<ConvertPlanLimitError | null> {
  const failure = classifyPublicApiError(err);
  if (!failure.defined || failure.code !== 'CONFLICT') return null;
  const refusal = PlanLimitSchema.safeParse(failure.data);
  if (!refusal.success) return null;
  const { limit, maximum } = refusal.data;
  const reached = `This workspace has reached its plan limit (${limit}: ${maximum}).`;
  try {
    const billing = await workspaceBillingAccess(api, workspaceId);
    return new ConvertPlanLimitError({ limit, maximum, billing }, reached);
  } catch (lookupError) {
    return new ConvertPlanLimitError(
      { limit, maximum, billing: { access: 'unknown' } },
      `${reached} Checking who can manage billing failed: ${
        lookupError instanceof Error ? lookupError.message : String(lookupError)
      }`,
    );
  }
}

function readOnlyRefusal(err: unknown): boolean {
  const failure = classifyPublicApiError(err);
  return (
    failure.defined &&
    failure.code === 'CONFLICT' &&
    decodeRefusal(failure.data).reason === 'workspace_read_only'
  );
}

function workspaceUnavailable(err: unknown): boolean {
  const failure = classifyPublicApiError(err);
  return (
    failure.source === 'api' &&
    failure.code === 'NOT_FOUND' &&
    failure.defined &&
    ScopeNotFoundSchema.safeParse(failure.data).data?.resource === 'workspace'
  );
}

const WORKSPACE_UNAVAILABLE = 'This workspace is no longer available.';

function errorKind(err: unknown): 'conflict' | 'forbidden' | null {
  const { kind } = classifyPublicApiError(err);
  return kind === 'conflict' || kind === 'forbidden' ? kind : null;
}

export async function previewConvertAlias(
  api: ConvertAccountApi,
  input: CloudConvertAliasPreviewInput,
  logger: { warn(payload: Record<string, unknown>, message: string): void },
  reusable?: { readonly userId: string; readonly alias: string },
): Promise<CloudConvertAliasPreviewResult> {
  try {
    if (reusable) {
      const { userId } = await api.client.me.get();
      if (reusable.userId === userId) return { ok: true, alias: reusable.alias };
    }
    const { alias } = await api.client.workspaces.brainAliases.preview(input);
    return { ok: true, alias };
  } catch (err) {
    const failure = classifyPublicApiError(err);
    if (failure.source === 'api' && failure.code === 'UNAUTHORIZED')
      return { ok: false, reason: 'sign-in-required' };
    if (isAccountDeactivatedRefusal(err)) return { ok: false, reason: 'sign-in-required' };
    if (workspaceUnavailable(err)) return { ok: false, reason: 'unavailable' };
    if (failure.source === 'api' && failure.code === 'FORBIDDEN')
      return { ok: false, reason: 'forbidden' };
    logger.warn(
      {
        source: failure.source,
        kind: failure.kind,
        code: failure.code,
        status: failure.status,
        err,
      },
      'cloud.convert.alias-preview-failed',
    );
    return { ok: false, reason: 'failed' };
  }
}

export async function createImportBrain(
  api: ConvertAccountApi,
  input: {
    readonly workspaceId: string;
    readonly name: string;
    readonly description: string;
    readonly alias: string;
    readonly audience: BrainAudience;
    readonly idempotencyKey: string;
    readonly signal: AbortSignal;
    readonly sleep: (ms: number) => Promise<void>;
    readonly onAccepted: (brainId: string) => void;
    readonly onEnded: () => void;
    readonly now: () => number;
  },
): Promise<CreatedImportBrain> {
  let brain: CloudBrain;
  try {
    brain = await api.client.brains.create({
      workspaceId: input.workspaceId,
      name: input.name,
      ...(input.description === '' ? {} : { description: input.description }),
      alias: input.alias,
      audience: input.audience,
      idempotencyKey: input.idempotencyKey,
      contentSource: 'local_import',
    });
  } catch (err) {
    if (workspaceUnavailable(err))
      throw new ConvertProblemError('workspace-unavailable', WORKSPACE_UNAVAILABLE);
    const planLimit = await planLimitRefusal(api, input.workspaceId, err);
    if (planLimit !== null) throw planLimit;
    if (readOnlyRefusal(err))
      throw new ConvertProblemError(
        'workspace-read-only',
        'This workspace is read-only until a workspace owner subscribes.',
      );
    const kind = errorKind(err);
    if (kind === 'conflict') {
      input.onEnded();
      const failure = classifyPublicApiError(err);
      if (failure.defined && decodeRefusal(failure.data).reason === 'idempotency_conflict')
        throw new ConvertProblemError('create-unconfirmed', 'Cloud creation key conflict.');
      throw new ConvertCreateError('conflict', 'That brain address is already taken.');
    }
    if (kind === 'forbidden')
      throw new ConvertCreateError(
        'forbidden',
        'You do not have permission to create brains here.',
      );
    throw err;
  }
  const projectId = brain.id;
  if (brain.status !== 'failed') input.onAccepted(projectId);
  const { now } = input;
  const deadline = now() + CREATE_BRAIN_TIMEOUT_MS;
  for (let reads = 0; ; reads += 1) {
    if (brain.status === 'failed') {
      input.onEnded();
      input.signal.throwIfAborted();
      throw new ConvertCreateError('failed', 'Cloud could not create the brain.');
    }
    input.signal.throwIfAborted();
    const settled = brain.status !== 'pending';
    if (settled && brain.origin !== null) break;
    if (now() > deadline) {
      if (settled)
        throw new ConvertCreateError('failed', 'The new cloud brain has no reachable address.');
      throw new ConvertCreateError('timeout', 'Creating the cloud brain took too long.');
    }
    if (reads > 0) {
      await input.sleep(1_000);
      input.signal.throwIfAborted();
    }
    brain = onlyCloudBrain(await api.client.brains.get({ brainId: projectId }));
  }
  const parsed = parseCloudBrainUrl(brain.origin);
  if (parsed === null)
    throw new ConvertCreateError('failed', 'The new cloud brain has no reachable address.');
  return { projectId, projectUrl: parsed.projectUrl };
}

export async function removeImportBrain(
  api: ConvertAccountApi,
  brainId: string,
  keepReady: boolean,
): Promise<'removed' | 'kept-ready'> {
  const brain = onlyCloudBrain(await api.client.brains.get({ brainId }));
  if (keepReady && brain.status === 'ready') return 'kept-ready';
  await api.client.brains.delete({
    params: { brainId },
    query: { expectedWorkspaceId: brain.workspaceId },
  });
  return 'removed';
}
