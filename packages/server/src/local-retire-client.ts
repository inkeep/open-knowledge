import { join } from 'node:path';
import { createLocalApiClient, INSTANCE_SECRET_HEADER } from '@inkeep/openknowledge-core/local-api';
import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import { RETIRE_SECRET_FILE, SHUTDOWN_RECEIPT_FILE } from './local-retire.ts';

export interface RetireDeps {
  readonly readLock: (
    lockDir: string,
  ) => { readonly port: number; readonly url?: string; readonly pid?: number } | null;
  readonly readFile: (path: string) => string | null;
  readonly removeFile: (path: string) => void;
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
}

export type RetireRefusal = 'not-asked' | 'no-answer' | 'rejected';

export type RetireOutcome = (
  | { readonly kind: 'not-running' }
  | { readonly kind: 'retired'; readonly clean: boolean; readonly phaseErrors: readonly string[] }
  | { readonly kind: 'refused'; readonly reason: RetireRefusal; readonly message: string }
  | { readonly kind: 'timeout' }
) & { readonly targetPid?: number };

interface ShutdownReceipt {
  readonly clean: boolean;
  readonly phaseErrors: readonly string[];
}

function parseReceipt(raw: string | null): ShutdownReceipt | null {
  if (raw === null) return null;
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (typeof value.clean !== 'boolean') return null;
    return {
      clean: value.clean,
      phaseErrors: Array.isArray(value.phaseErrors)
        ? value.phaseErrors.filter((entry): entry is string => typeof entry === 'string')
        : [],
    };
  } catch {
    return null;
  }
}

function loopbackOrigin(lock: { readonly port: number; readonly url?: string }): string {
  if (lock.url !== undefined) {
    try {
      const url = new URL(lock.url);
      if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return url.origin;
    } catch {}
  }
  return `http://127.0.0.1:${lock.port}`;
}

export async function retireLocalServer(
  lockDir: string,
  deps: RetireDeps,
  options: { readonly timeoutMs?: number; readonly deadlineAt?: number } = {},
): Promise<RetireOutcome> {
  const lock = deps.readLock(lockDir);
  if (lock === null) return { kind: 'not-running' };
  const target = lock.pid === undefined ? {} : { targetPid: lock.pid };
  const secret = deps.readFile(join(lockDir, RETIRE_SECRET_FILE))?.trim();
  if (!secret)
    return {
      kind: 'refused',
      reason: 'not-asked',
      message: 'The running brain server cannot be stopped safely.',
      ...target,
    };
  const receiptPath = join(lockDir, SHUTDOWN_RECEIPT_FILE);
  deps.removeFile(receiptPath);
  const client = createLocalApiClient({
    origin: loopbackOrigin(lock),
    validation: 'full',
    headers: { [INSTANCE_SECRET_HEADER]: secret },
    fetch: (url, init) => deps.fetch(String(url), { ...init, redirect: 'manual' }),
  });
  try {
    await client.server.retire();
  } catch (error) {
    const failure = classifyPublicApiError(error);
    if (failure.source === 'transport')
      return deps.readLock(lockDir) === null
        ? { kind: 'not-running', ...target }
        : {
            kind: 'refused',
            reason: 'no-answer',
            message: 'The brain server did not answer the stop request.',
            ...target,
          };
    return {
      kind: 'refused',
      reason: 'rejected',
      message:
        failure.status === undefined
          ? 'The brain server refused to stop.'
          : `The brain server refused to stop (HTTP ${failure.status}).`,
      ...target,
    };
  }
  const deadline = options.deadlineAt ?? deps.now() + (options.timeoutMs ?? 60_000);
  for (;;) {
    const receipt = parseReceipt(deps.readFile(receiptPath));
    if (receipt !== null && deps.readLock(lockDir) === null)
      return { kind: 'retired', clean: receipt.clean, phaseErrors: receipt.phaseErrors, ...target };
    if (deps.now() >= deadline) return { kind: 'timeout', ...target };
    await deps.sleep(250);
  }
}
