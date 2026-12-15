import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import type { FrontDoorAuth } from './cloud/front-door-auth.ts';

const ACCOUNT_EMAIL_READ_TIMEOUT_MS = 3_000;

export interface UninstallAccountEmailDeps {
  readonly account: Pick<FrontDoorAuth, 'apiToken'> | undefined;
  readonly origin: () => string | null;
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
  readonly warn: (err: unknown) => void;
  readonly timeoutMs?: number;
}

export class UninstallAccountEmailTimeout extends Error {
  override readonly name = 'UninstallAccountEmailTimeout';
  constructor(timeoutMs: number) {
    super(`The account email was not read within ${timeoutMs} ms`);
  }
}

async function lookUpAccountEmail(
  deps: UninstallAccountEmailDeps,
  signal: AbortSignal,
): Promise<string | undefined> {
  if (deps.account === undefined) return undefined;
  const origin = deps.origin();
  if (origin === null) return undefined;
  const answer = await deps.account.apiToken(origin, { interactive: false, signal });
  if (answer.kind !== 'token') return undefined;
  const token = answer.token.accessToken;
  const client = createPublicApiClient({
    connection: { connectionType: 'desktop' },
    origin,
    validation: 'except-outputs',
    token: () => token,
    fetch: (url, init) => deps.fetch(String(url), init),
  });
  const me = await client.me.get(undefined, { signal });
  return me.email;
}

export async function readUninstallAccountEmail(
  deps: UninstallAccountEmailDeps,
): Promise<string | undefined> {
  const timeoutMs = deps.timeoutMs ?? ACCOUNT_EMAIL_READ_TIMEOUT_MS;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const timeout = new UninstallAccountEmailTimeout(timeoutMs);
      controller.abort(timeout);
      reject(timeout);
    }, timeoutMs);
  });
  try {
    return await Promise.race([lookUpAccountEmail(deps, controller.signal), deadline]);
  } catch (err) {
    deps.warn(err);
    return undefined;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
