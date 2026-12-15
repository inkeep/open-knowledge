import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import {
  INSTANCE_SECRET_HEADER,
  LOCAL_SERVER_RETIRE_PATH,
  localServerContract,
} from '@inkeep/openknowledge-core/local-api';
import { implement } from '@orpc/server';
import { Hono } from 'hono';
import { tracedMkdir, tracedRename, tracedRm, tracedWriteFile } from './fs-traced.ts';
import { respondForbidden, respondInstanceSecretRefused } from './http/api-boundary.ts';
import { createPublicApiNodeHandler } from './http/public-api-node.ts';
import {
  admitRequestOrigin,
  HOST_NOT_ADMITTED_REMEDIATION,
  isHostAdmitted,
  isPeerAdmitted,
  tripsForwardedHeaderTripwire,
} from './ingress-policy.ts';
import { getLogger } from './logger.ts';
import { createPublicApiPolicyHandler, publicApiRouteNotFound } from './public-api/handler.ts';

export const RETIRE_SECRET_FILE = 'retire.secret';
export const SHUTDOWN_RECEIPT_FILE = 'shutdown-receipt.json';

const HANDLER = 'local-retire';

export interface ShutdownReceipt {
  readonly version: 1;
  readonly clean: boolean;
  readonly reason: 'retire';
  readonly at: string;
  readonly phaseErrors: readonly string[];
}

export function retireSecretPath(lockDir: string): string {
  return join(lockDir, RETIRE_SECRET_FILE);
}

export function shutdownReceiptPath(lockDir: string): string {
  return join(lockDir, SHUTDOWN_RECEIPT_FILE);
}

async function writePrivateFileAtomically(path: string, contents: string): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  await tracedWriteFile(temporary, contents, { flag: 'wx', mode: 0o600, flush: true });
  try {
    await tracedRename(temporary, path);
  } finally {
    await tracedRm(temporary, { force: true });
  }
}

export async function publishRetireSecret(lockDir: string): Promise<string> {
  await tracedMkdir(lockDir, { recursive: true, mode: 0o700 });
  await tracedRm(shutdownReceiptPath(lockDir), { force: true });
  const secret = randomBytes(32).toString('hex');
  await writePrivateFileAtomically(retireSecretPath(lockDir), `${secret}\n`);
  return secret;
}

export async function readRetireSecret(lockDir: string): Promise<string | null> {
  try {
    const path = retireSecretPath(lockDir);
    const entry = await lstat(path);
    if (!entry.isFile()) return null;
    const handle = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const file = await handle.stat();
      if (!file.isFile() || file.dev !== entry.dev || file.ino !== entry.ino || file.size !== 65)
        return null;
      const bytes = Buffer.alloc(65);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      const value = bytes.toString('latin1');
      return bytesRead === 65 && /^[0-9a-f]{64}\n$/.test(value) ? value.trimEnd() : null;
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

export async function removeRetireSecret(lockDir: string): Promise<void> {
  await tracedRm(retireSecretPath(lockDir), { force: true });
}

export async function writeShutdownReceipt(
  lockDir: string,
  outcome: { readonly phaseErrors: readonly string[] },
): Promise<ShutdownReceipt> {
  const receipt: ShutdownReceipt = {
    version: 1,
    clean: outcome.phaseErrors.length === 0,
    reason: 'retire',
    at: new Date().toISOString(),
    phaseErrors: [...outcome.phaseErrors],
  };
  await writePrivateFileAtomically(
    shutdownReceiptPath(lockDir),
    `${JSON.stringify(receipt, null, 2)}\n`,
  );
  return receipt;
}

export async function readShutdownReceipt(lockDir: string): Promise<ShutdownReceipt | null> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(shutdownReceiptPath(lockDir), 'utf8'));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  if (
    value.version !== 1 ||
    typeof value.clean !== 'boolean' ||
    value.reason !== 'retire' ||
    typeof value.at !== 'string' ||
    !Array.isArray(value.phaseErrors) ||
    !value.phaseErrors.every((entry) => typeof entry === 'string')
  )
    return null;
  return {
    version: 1,
    clean: value.clean,
    reason: 'retire',
    at: value.at,
    phaseErrors: value.phaseErrors as string[],
  };
}

export function retireSecretMatches(expected: string, presented: unknown): boolean {
  const candidate = Array.isArray(presented) ? undefined : presented;
  const digest = (value: string) => createHash('sha256').update(value).digest();
  const matches = timingSafeEqual(
    digest(typeof candidate === 'string' ? candidate : ''),
    digest(expected),
  );
  return matches && typeof candidate === 'string' && expected.length > 0;
}

export function admitLocalRetireRequest(
  request: IncomingMessage,
  response: ServerResponse,
): boolean {
  if (tripsForwardedHeaderTripwire(request)) {
    respondForbidden(request, response, 'host-not-allowed', 'Proxied request refused.', {
      handler: HANDLER,
    });
    return false;
  }
  const origin = admitRequestOrigin(request.headers.origin, request.method, request.headers.host);
  if (!origin.admitted) {
    respondForbidden(request, response, 'origin-not-allowed', 'Origin not allowed.', {
      handler: HANDLER,
      detail: origin.detail,
    });
    return false;
  }
  const peer = request.socket?.remoteAddress;
  if (peer !== undefined && !isPeerAdmitted(peer)) {
    respondForbidden(request, response, 'loopback-required', 'Loopback required.', {
      handler: HANDLER,
    });
    return false;
  }
  if (!isHostAdmitted(request.headers.host)) {
    respondForbidden(request, response, 'host-not-allowed', 'Host header not allowed.', {
      handler: HANDLER,
      detail: HOST_NOT_ADMITTED_REMEDIATION,
    });
    return false;
  }
  return true;
}

export interface LocalRetireEndpoint {
  readonly requested: boolean;
  handle(request: IncomingMessage, response: ServerResponse): Promise<void>;
}

export function createLocalRetireEndpoint(options: {
  readonly secret: string;
  readonly onAccepted: () => void;
}): LocalRetireEndpoint {
  let requested = false;
  let triggered = false;
  const triggerOnceRequested = (): void => {
    if (!requested || triggered) return;
    triggered = true;
    options.onAccepted();
  };
  const retire = implement(localServerContract.server.retire).handler(() => {
    requested = true;
    return { accepted: true as const };
  });
  const handler = createPublicApiPolicyHandler({ retire });
  const app = new Hono();
  app.post(
    LOCAL_SERVER_RETIRE_PATH,
    async (context) => (await handler.handle(context.req.raw, {})) ?? publicApiRouteNotFound(),
  );
  app.notFound(() => publicApiRouteNotFound());
  const serve = createPublicApiNodeHandler(
    { app, routeLabel: handler.routeLabel },
    { log: getLogger(HANDLER) },
  );
  return {
    get requested() {
      return requested;
    },
    async handle(request, response) {
      if (!retireSecretMatches(options.secret, request.headers[INSTANCE_SECRET_HEADER])) {
        respondInstanceSecretRefused(request, response, 'Retire request refused.', {
          handler: HANDLER,
        });
        return;
      }
      response.setHeader('Connection', 'close');
      const triggerIfAccepted = (): void => {
        if (response.statusCode === 200) triggerOnceRequested();
      };
      try {
        await serve(request, response);
      } finally {
        if (response.writableFinished || response.destroyed) triggerIfAccepted();
        else {
          response.once('finish', triggerIfAccepted);
          response.once('close', triggerIfAccepted);
        }
      }
    },
  };
}
