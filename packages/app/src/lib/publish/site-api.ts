import {
  classifyPublicApiError,
  type PublicApiErrorKind,
  type PublicApiOutputs,
  publicApiCallNotSent,
} from '@inkeep/openknowledge-core/public-api';
import type { SITE_SNAPSHOT_STATUSES } from '@inkeep/openknowledge-core/public-api-values';
import { connectPublicApi } from '@/lib/public-api-client';
import {
  type PublicApiCall,
  publicApiCall,
  publicApiFailureReason,
  type SharedPublicApiFailureReason,
  thrownAsLostConnection,
  warnUnlabelledPublicApiFailure,
} from '@/lib/public-api-failure';
import { abortableDelay } from './abortable-delay';

export type SitePage = PublicApiOutputs['brains']['site']['pages']['get'];
export type SiteSnapshot = PublicApiOutputs['brains']['site']['snapshots']['get'];

export interface PublishDiagram {
  readonly sourceHash: string;
  readonly light: string;
  readonly dark: string;
}

export type SiteFailureReason =
  | SharedPublicApiFailureReason
  | 'not-found'
  | 'publish-in-progress'
  | 'request-failed';

export type SiteResult<Value> =
  | { readonly ok: true; readonly value: Value }
  | { readonly ok: false; readonly reason: SiteFailureReason; readonly status: number | null };

const SITE_REASONS: ReadonlyMap<PublicApiErrorKind, 'not-found' | 'publish-in-progress'> = new Map([
  ['not-found', 'not-found'],
  ['conflict', 'publish-in-progress'],
]);

const LIST_PAGES = publicApiCall((api) => api.brains.site.pages.list);
const PUBLISH_PAGE = publicApiCall((api) => api.brains.site.pages.publish);
const READ_SNAPSHOT = publicApiCall((api) => api.brains.site.snapshots.get);
const UNPUBLISH_PAGE = publicApiCall((api) => api.brains.site.pages.unpublish);

const SETTLED: ReadonlyMap<string, boolean> = new Map(
  Object.entries({
    queued: false,
    building: false,
    ready: true,
    retained: true,
    failed: true,
    cancelled: true,
  } satisfies Record<(typeof SITE_SNAPSHOT_STATUSES)[number], boolean>),
);
const TRANSIENT_READ_FAILURES: ReadonlySet<SiteFailureReason> = new Set([
  'unavailable',
  'unreachable',
  'gateway',
]);
const POLL_DELAY_MS = 1500;
const POLL_RETRY_MAX_MS = 15_000;
const POLL_MAX_MS = 180_000;

function pollDelay(failures: number): number {
  if (failures === 0) return POLL_DELAY_MS;
  const base = Math.min(POLL_DELAY_MS * 2 ** failures, POLL_RETRY_MAX_MS);
  return Math.round(base * (0.5 + Math.random()));
}

async function request<Procedure, Value>(
  call: PublicApiCall<Procedure>,
  run: (procedure: Procedure) => Promise<Value>,
): Promise<SiteResult<Value>> {
  try {
    const api = await connectPublicApi({ validation: 'except-outputs' }).catch((error: unknown) => {
      throw publicApiCallNotSent(error);
    });
    if (api === undefined) return { ok: false, reason: 'unavailable', status: null };
    return { ok: true, value: await run(call.select(api)) };
  } catch (error) {
    const classification = classifyPublicApiError(error);
    return {
      ok: false,
      reason: siteFailureReason(call, classification, error),
      status: classification.status ?? null,
    };
  }
}

function siteFailureReason<Procedure>(
  call: PublicApiCall<Procedure>,
  classification: ReturnType<typeof classifyPublicApiError>,
  error: unknown,
): SiteFailureReason {
  warnUnlabelledPublicApiFailure('publish', call.procedure, classification, error);
  return publicApiFailureReason(classification, SITE_REASONS, call);
}

function callOptions(signal: AbortSignal | undefined): { signal: AbortSignal } | undefined {
  return signal === undefined ? undefined : { signal };
}

export async function readPageForDocument(
  brainId: string,
  documentId: string,
  signal?: AbortSignal,
): Promise<SiteResult<SitePage | null>> {
  const result = await request(LIST_PAGES, async (list) => {
    const { items } = await list({ brainId, documentId }, callOptions(signal));
    return items[0] ?? null;
  });
  if (result.ok && result.value !== null && result.value.documentId !== documentId)
    return { ok: false, reason: 'unreadable', status: null };
  return result;
}

export async function publishPage(
  input: {
    readonly brainId: string;
    readonly documentId: string;
    readonly card: string;
    readonly diagrams: readonly PublishDiagram[];
    readonly idempotencyKey: string;
  },
  signal: AbortSignal,
): Promise<SiteResult<SiteSnapshot>> {
  const body = { ...input, diagrams: [...input.diagrams] };
  let resending = false;
  const result = await request(PUBLISH_PAGE, async (publish) => {
    try {
      return await publish(body, { signal });
    } catch (error) {
      if (signal.aborted || !thrownAsLostConnection(error)) throw error;
      resending = true;
      return publish(body, { signal });
    }
  });
  return resending && !result.ok ? { ...result, reason: 'unconfirmed' } : result;
}

export function readSnapshot(
  brainId: string,
  snapshotId: string,
  signal?: AbortSignal,
): Promise<SiteResult<SiteSnapshot>> {
  return request(READ_SNAPSHOT, (get) => get({ brainId, snapshotId }, callOptions(signal)));
}

export function unpublishPage(input: {
  readonly brainId: string;
  readonly pageId: string;
}): Promise<SiteResult<SitePage>> {
  return request(UNPUBLISH_PAGE, (unpublish) =>
    unpublish({ brainId: input.brainId, pageId: input.pageId }),
  );
}

function endsPolling(result: SiteResult<SiteSnapshot>): boolean {
  return result.ok
    ? (SETTLED.get(result.value.status) ?? false)
    : !TRANSIENT_READ_FAILURES.has(result.reason);
}

export async function waitForSnapshot(
  brainId: string,
  snapshotId: string,
  signal?: AbortSignal,
  onRead?: (snapshot: SiteSnapshot) => void,
): Promise<SiteResult<SiteSnapshot>> {
  const deadline = Date.now() + POLL_MAX_MS;
  let failures = 0;
  for (;;) {
    const result = await readSnapshot(brainId, snapshotId, signal);
    if (result.ok) onRead?.(result.value);
    if (endsPolling(result)) return result;
    if (signal?.aborted || Date.now() >= deadline)
      return result.ok ? { ok: false, reason: 'unreachable', status: null } : result;
    failures = result.ok ? 0 : failures + 1;
    const delay = Math.min(pollDelay(failures), deadline - Date.now());
    if (delay <= 0) return result.ok ? { ok: false, reason: 'unreachable', status: null } : result;
    await abortableDelay(delay, signal);
  }
}
