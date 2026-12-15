import type { CommentMentionCandidate } from '@inkeep/openknowledge-core/comments-api';
import {
  classifyPublicApiError,
  readSearchUnavailable,
  retryAfterMs,
} from '@inkeep/openknowledge-core/public-api';
import { MENTION_TRIGGER_CHARS } from '@/editor/mentions/mention-trigger-chars';
import { BrainApiUnavailableError } from '@/lib/brain-api-support';
import {
  type BrainSearchEntry,
  COMMAND_PALETTE_SEARCH_MAX_BRAIN_ID_POLLS,
  COMMAND_PALETTE_SEARCH_MAX_WARMING_POLLS,
  COMMAND_PALETTE_SEARCH_TIMEOUT_MS,
  COMMAND_PALETTE_SEARCH_WARMING_BUDGET_MS,
  COMMAND_PALETTE_SEARCH_WARMING_POLL_MS,
  fetchBrainSearchEntries,
  MENTION_PAGES_SEARCH,
  readMentionPages,
} from './command-palette-search.ts';

export const MENTION_QUERY_PREFIX = '@';

export function parseMentionPaletteQuery(query: string): string | null {
  const trigger = MENTION_TRIGGER_CHARS.find((char) => query.startsWith(char));
  if (trigger === undefined) return null;
  return query.slice(trigger.length).trim();
}

export function mentionPersonQuery(person: CommentMentionCandidate): string {
  return person.displayName.trim();
}

export type MentionSearchWaitReason = 'not-ready' | 'transient' | 'no-project-id';

export class MentionSearchWaitError extends Error {
  readonly reason: MentionSearchWaitReason;
  readonly serverWaitMs: number | undefined;

  constructor(reason: MentionSearchWaitReason, serverWaitMs?: number) {
    super(`Search cannot answer yet (${reason}).`);
    this.name = 'MentionSearchWaitError';
    this.reason = reason;
    this.serverWaitMs = serverWaitMs;
  }
}

export type MentionSearchStopReason = 'paused' | 'server-outdated';

export class MentionSearchStoppedError extends Error {
  readonly reason: MentionSearchStopReason;

  constructor(reason: MentionSearchStopReason) {
    super(`Search cannot answer (${reason}).`);
    this.name = 'MentionSearchStoppedError';
    this.reason = reason;
  }
}

function namedWaitMs(error: MentionSearchWaitError): number | undefined {
  return error.serverWaitMs !== undefined &&
    error.serverWaitMs >= COMMAND_PALETTE_SEARCH_WARMING_POLL_MS
    ? error.serverWaitMs
    : undefined;
}

export function mentionSearchRetryDelay(_failureCount: number, error: unknown): number {
  return (
    (error instanceof MentionSearchWaitError ? namedWaitMs(error) : undefined) ??
    COMMAND_PALETTE_SEARCH_WARMING_POLL_MS
  );
}

export function createMentionSearchRetry(
  now: () => number = Date.now,
): (failureCount: number, error: unknown) => boolean {
  let waitingSince: number | null = null;
  let unnamedWaits = 0;
  let brainIdPolls = 0;
  return (failureCount, error) => {
    if (failureCount === 0) {
      waitingSince = null;
      unnamedWaits = 0;
      brainIdPolls = 0;
    }
    if (!(error instanceof MentionSearchWaitError)) return false;
    if (error.reason === 'no-project-id') {
      if (brainIdPolls >= COMMAND_PALETTE_SEARCH_MAX_BRAIN_ID_POLLS) return false;
      brainIdPolls += 1;
      return true;
    }
    waitingSince ??= now();
    if (namedWaitMs(error) === undefined) {
      if (unnamedWaits >= COMMAND_PALETTE_SEARCH_MAX_WARMING_POLLS) return false;
      unnamedWaits += 1;
    }
    const delayMs = mentionSearchRetryDelay(failureCount, error);
    return now() + delayMs - waitingSince <= COMMAND_PALETTE_SEARCH_WARMING_BUDGET_MS;
  };
}

function mentionSearchFailure(error: unknown, headerWaitMs: number | undefined): unknown {
  if (error instanceof BrainApiUnavailableError) {
    if (error.reason === 'no-project-id') return new MentionSearchWaitError('no-project-id');
    if (error.reason === 'server-outdated') return new MentionSearchStoppedError('server-outdated');
    return error;
  }
  const failure = classifyPublicApiError(error);
  const refusal =
    failure.defined && failure.status === 503 ? readSearchUnavailable(failure.data) : undefined;
  const waitMs =
    refusal?.retryAfterSeconds === undefined ? headerWaitMs : refusal.retryAfterSeconds * 1000;
  switch (refusal?.reason) {
    case 'index_building':
      return new MentionSearchWaitError('not-ready', waitMs);
    case 'transient':
      return new MentionSearchWaitError('transient', waitMs);
    case 'index_paused':
      return new MentionSearchStoppedError('paused');
    default:
      return refusal?.retryable === true ? new MentionSearchWaitError('transient', waitMs) : error;
  }
}

export async function fetchDocsMentioning(
  userId: string,
  signal: AbortSignal,
): Promise<BrainSearchEntry[]> {
  let headerWaitMs: number | undefined;
  let answer: Awaited<ReturnType<typeof fetchBrainSearchEntries>>;
  try {
    answer = await fetchBrainSearchEntries(userId, {
      ...MENTION_PAGES_SEARCH,
      signal: AbortSignal.any([signal, AbortSignal.timeout(COMMAND_PALETTE_SEARCH_TIMEOUT_MS)]),
      observe: (response) => {
        headerWaitMs = retryAfterMs(response.headers.get('Retry-After'), Date.now());
      },
    });
  } catch (error) {
    throw mentionSearchFailure(error, headerWaitMs);
  }
  return readMentionPages(answer).entries;
}
