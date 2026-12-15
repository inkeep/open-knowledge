import type { BrainDb } from './open.ts';

const PROBE_TIMEOUT_MS = 10_000;

export class BrainDbUnreachableError extends Error {
  constructor(cause: unknown) {
    super('cloud storage cannot reach its database; refusing to start');
    this.name = 'ProjectDbUnreachableError';
    this.cause = cause;
  }
}

export class BrainDbProbeTimeoutError extends Error {
  readonly laneDepth: number;
  readonly timeoutMs: number;

  constructor(laneDepth: number, timeoutMs: number) {
    super(
      `cloud storage reachability probe went unanswered for ${timeoutMs}ms with laneDepth=${laneDepth}; the write lane is not draining`,
    );
    this.laneDepth = laneDepth;
    this.timeoutMs = timeoutMs;
    this.name = 'ProjectDbProbeTimeoutError';
  }
}

export interface AssertDbReachableOptions {
  readonly timeoutMs?: number;
}

export async function assertDbReachable(
  db: BrainDb,
  options: AssertDbReachableOptions = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;
  const probe = db.query('SELECT 1');
  probe.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new BrainDbProbeTimeoutError(db.laneDepth, timeoutMs));
    }, timeoutMs);
    timer.unref?.();
  });
  try {
    await Promise.race([probe, expiry]);
  } catch (cause) {
    throw new BrainDbUnreachableError(cause);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
