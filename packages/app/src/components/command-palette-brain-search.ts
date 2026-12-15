import {
  classifyPublicApiError,
  readSearchRefused,
  readSearchUnavailable,
} from '@inkeep/openknowledge-core/public-api';
import { abortableDelay } from '@/lib/publish/abortable-delay';
import {
  createConcurrencyLimiter,
  PALETTE_BRAINS_SEARCH_CONCURRENCY,
} from './command-palette-filters.ts';
import {
  type BrainSearchFetchResult,
  readMentionPages,
  type SearchRefusalHint,
  searchRefusalHint,
} from './command-palette-search.ts';
import {
  type PaletteBrainFilters,
  type PaletteBrainPages,
  type PaletteBrainRead,
  type PaletteBrainSearch,
  PaletteBrainSearchFailure,
} from './palette-brain-switch.ts';

const WAIT_RETRIES = 5;
const WAIT_RETRY_MS = 2_000;
const WAIT_RETRY_MAX_MS = 15_000;
const WAIT_RETRY_JITTER = 0.25;
const BAD_REQUEST = 400;
const TOO_MANY_REQUESTS = 429;
const SERVICE_UNAVAILABLE = 503;

export type BrainSearchWaitReason = 'index_building' | 'transient' | 'busy';

export class BrainSearchWaitError extends Error {
  readonly reason: BrainSearchWaitReason;
  readonly serverWaitMs: number | undefined;

  constructor(reason: BrainSearchWaitReason, serverWaitMs?: number, cause?: unknown) {
    super(`The brain search cannot answer yet (${reason}).`, { cause });
    this.name = 'BrainSearchWaitError';
    this.reason = reason;
    this.serverWaitMs = serverWaitMs;
  }
}

export class BrainSearchRefusedError extends Error {
  readonly hint: SearchRefusalHint;

  constructor(hint: SearchRefusalHint) {
    super('The brain refused this search text.');
    this.name = 'BrainSearchRefusedError';
    this.hint = hint;
  }
}

export class BrainSearchDisabledError extends Error {
  constructor() {
    super('Search is turned off for this brain.');
    this.name = 'BrainSearchDisabledError';
  }
}

// precedent #project-scope-as-one-unit app-wide: one limit for the brain reads this file defines (page search, tag list, tagged pages, people list), which both search dialogs send. The open-brain reads of the editor dialog are outside it.
const limitBrainSearches = createConcurrencyLimiter(PALETTE_BRAINS_SEARCH_CONCURRENCY);

function brainSearchFailure(thrown: unknown): unknown {
  const error = thrown instanceof PaletteBrainSearchFailure ? thrown.cause : thrown;
  const headerWaitMs =
    thrown instanceof PaletteBrainSearchFailure ? thrown.retryAfterMs : undefined;
  const failure = classifyPublicApiError(error);
  const refused =
    failure.defined && failure.status === BAD_REQUEST ? readSearchRefused(failure.data) : undefined;
  if (refused !== undefined) return new BrainSearchRefusedError(searchRefusalHint(refused.reason));
  const unavailable =
    failure.defined && failure.status === SERVICE_UNAVAILABLE
      ? readSearchUnavailable(failure.data)
      : undefined;
  if (unavailable?.reason === 'disabled') return new BrainSearchDisabledError();
  if (unavailable?.reason === 'index_paused') return error;
  const waitMs =
    unavailable?.retryAfterSeconds === undefined
      ? headerWaitMs
      : unavailable.retryAfterSeconds * 1000;
  if (unavailable?.reason === 'index_building')
    return new BrainSearchWaitError('index_building', waitMs, error);
  if (unavailable !== undefined)
    return unavailable.retryable ? new BrainSearchWaitError('transient', waitMs, error) : error;
  if (failure.status === TOO_MANY_REQUESTS) return new BrainSearchWaitError('busy', waitMs, error);
  return failure.status === SERVICE_UNAVAILABLE && headerWaitMs !== undefined
    ? new BrainSearchWaitError('transient', headerWaitMs, error)
    : error;
}

// precedent #project-scope-as-one-unit app-wide: the wait a server asked for, by brain, for every brain read this file defines, so a cancelled read that starts again, or a read with a new text, still waits. The open-brain reads of the editor dialog are outside it.
const serverWaitsUntil = new Map<string, number>();

function rememberServerWait(brainKey: string, waitMs: number | undefined): void {
  const now = performance.now();
  for (const [key, until] of serverWaitsUntil) if (until <= now) serverWaitsUntil.delete(key);
  if (waitMs !== undefined)
    serverWaitsUntil.set(brainKey, Math.max(serverWaitsUntil.get(brainKey) ?? 0, now + waitMs));
}

function serverWaitLeftMs(brainKey: string): number {
  return (serverWaitsUntil.get(brainKey) ?? 0) - performance.now();
}

async function waitOutServerWait(brainKey: string, signal: AbortSignal): Promise<void> {
  const remainingMs = serverWaitLeftMs(brainKey);
  if (remainingMs <= 0) return;
  await abortableDelay(remainingMs, signal);
  signal.throwIfAborted();
}

async function readBrain<Answer>(
  brainKey: string,
  read: (signal: AbortSignal) => Promise<Answer>,
  signal: AbortSignal,
): Promise<Answer> {
  for (;;) {
    await waitOutServerWait(brainKey, signal);
    const sent = await limitBrainSearches(signal, async () => {
      if (serverWaitLeftMs(brainKey) > 0) return null;
      try {
        return { answer: await read(signal) };
      } catch (error) {
        if (signal.aborted) {
          if (error instanceof PaletteBrainSearchFailure)
            rememberServerWait(brainKey, error.retryAfterMs);
          throw error;
        }
        const failure = brainSearchFailure(error);
        rememberServerWait(
          brainKey,
          failure instanceof BrainSearchWaitError ? failure.serverWaitMs : undefined,
        );
        throw failure;
      }
    });
    if (sent !== null) return sent.answer;
  }
}

function searchPages(answer: BrainSearchFetchResult): PaletteBrainPages {
  return { entries: answer.entries, truncated: false };
}

function waitRetryDelay(failureCount: number, error: unknown): number {
  const serverWaitMs = error instanceof BrainSearchWaitError ? error.serverWaitMs : undefined;
  const backoffMs = Math.min(WAIT_RETRY_MS * 2 ** failureCount, WAIT_RETRY_MAX_MS);
  const waitMs = Math.max(serverWaitMs ?? 0, backoffMs);
  return waitMs + Math.random() * WAIT_RETRY_JITTER * waitMs;
}

function brainReadQuery<Answer>(
  brainKey: string,
  queryKey: readonly unknown[],
  read: (signal: AbortSignal) => Promise<Answer>,
  enabled: boolean,
) {
  return {
    enabled,
    queryKey,
    queryFn: ({ signal }: { signal: AbortSignal }) => readBrain(brainKey, read, signal),
    retry: (failureCount: number, error: unknown) =>
      error instanceof BrainSearchWaitError && failureCount < WAIT_RETRIES,
    retryDelay: waitRetryDelay,
    networkMode: 'always' as const,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    meta: { diagnostic: 'command-palette-brains-search' },
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
  };
}

export function paletteBrainReadQuery<Subject, Answer>(
  source: PaletteBrainRead<Subject, Answer>,
  brainKey: string,
  subject: Subject,
  enabled: boolean,
) {
  return brainReadQuery(
    brainKey,
    source.queryKey(brainKey, subject),
    (signal) => source.read(brainKey, subject, signal),
    enabled,
  );
}

export function paletteBrainSearchQuery(
  brainSearch: PaletteBrainSearch,
  brainKey: string,
  query: string,
  enabled: boolean,
) {
  return brainReadQuery(
    brainKey,
    brainSearch.queryKey(brainKey, query),
    async (signal) => searchPages(await brainSearch.search(brainKey, query, signal)),
    enabled,
  );
}

export type PaletteBrainPagesFilter =
  | { readonly kind: 'tag'; readonly name: string; readonly text: string }
  | {
      readonly kind: 'mention';
      readonly userId: string;
      readonly name: string;
      readonly text: string;
    };

export function paletteBrainFilterPagesQuery(
  filters: PaletteBrainFilters,
  brainKey: string,
  filter: PaletteBrainPagesFilter,
  enabled: boolean,
) {
  if (filter.kind === 'tag')
    return paletteBrainReadQuery(filters.tagPages, brainKey, filter.name, enabled);
  const { mentionPages } = filters;
  return brainReadQuery(
    brainKey,
    mentionPages.queryKey(brainKey, filter.userId),
    async (signal) => {
      return readMentionPages(await mentionPages.read(brainKey, filter.userId, signal));
    },
    enabled,
  );
}
