import { getBrainScopeGeneration, registerBrainScopeReset } from './brain-scope';
import { pageAccountChangeNoted, pageAccountId } from './page-account';

const EARLY_BRAIN_DATA_USABLE_MS = 10_000;

interface EarlyBrainRequests {
  readonly config: Promise<Response>;
}

interface EarlyAnswers {
  readonly config: Response | null;
}

type EarlyAnswerSlots = {
  -readonly [Key in keyof EarlyAnswers]: Promise<EarlyAnswers[Key]> | null;
};

interface EarlyBrainData extends EarlyAnswerSlots {
  readonly brainId: string;
  readonly principalId: string;
  readonly scopeGeneration: number;
  readonly startedAt: number;
}

let held: EarlyBrainData | null = null;

registerBrainScopeReset(() => {
  held = null;
});

function stillUsable(data: EarlyBrainData, brainId: string | null): boolean {
  return (
    data.brainId === brainId &&
    data.principalId === pageAccountId() &&
    !pageAccountChangeNoted() &&
    data.scopeGeneration === getBrainScopeGeneration() &&
    performance.now() - data.startedAt <= EARLY_BRAIN_DATA_USABLE_MS
  );
}

function heldFor(brainId: string | null): EarlyBrainData | null {
  if (held !== null && !stillUsable(held, brainId)) held = null;
  return held;
}

export function startEarlyBrainData(
  brainId: string,
  principalId: string,
  send: () => EarlyBrainRequests,
): void {
  if (heldFor(brainId) !== null) return;
  const { config } = send();
  held = {
    brainId,
    principalId,
    scopeGeneration: getBrainScopeGeneration(),
    startedAt: performance.now(),
    config: config.then(
      (response) => (response.status === 200 ? response : null),
      () => null,
    ),
  };
}

function untilAborted<T>(answer: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return answer;
  signal.throwIfAborted();
  const aborted = Promise.withResolvers<never>();
  const onAbort = () => aborted.reject(signal.reason);
  signal.addEventListener('abort', onAbort, { once: true });
  return Promise.race([answer, aborted.promise]).finally(() =>
    signal.removeEventListener('abort', onAbort),
  );
}

async function take<Key extends keyof EarlyAnswers>(
  brainId: string | null,
  key: Key,
  signal: AbortSignal | undefined,
): Promise<EarlyAnswers[Key] | null> {
  const data = heldFor(brainId);
  if (data === null) return null;
  const slots: EarlyAnswerSlots = data;
  const answer = slots[key];
  if (answer === null) return null;
  slots[key] = null;
  try {
    const value = await untilAborted(answer, signal);
    signal?.throwIfAborted();
    return value;
  } catch (error) {
    slots[key] = answer;
    throw error;
  }
}

export function takeEarlyBrainConfig(
  brainId: string | null,
  signal?: AbortSignal,
): Promise<Response | null> {
  return take(brainId, 'config', signal);
}
