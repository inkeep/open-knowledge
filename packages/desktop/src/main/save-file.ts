import { open, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import type {
  SavedFileSource,
  SaveFileRequest,
  SaveFileResult,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { PUBLIC_API_CLIENT_TIMEOUT_MS } from '@inkeep/openknowledge-core/public-api/contract-client';
import { atomicTempPath } from '@inkeep/openknowledge-core/server';
import { stripNameForDownload } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { z } from 'zod';
import type { AppWindow, AppWindowHandle, AppWindowSender } from './app-windows/registry.ts';
import type { CloudBrainIdentity } from './cloud/local-render.ts';
import { type ShownCloudWindows, showsUnder } from './cloud/shown-cloud-windows.ts';
import type { DesktopLogger } from './desktop-logger.ts';
import { accountIdFor, type SignedInAccount } from './endpoint-client/account-read.ts';
import { boundedCauseFacts } from './ipc-log.ts';

type CloudFileSource = Extract<SavedFileSource, { readonly host: 'cloud' }>;

const MAX_TEMP_TARGET_NAME_BYTES = 200;

interface FileSaverDeps<W extends AppWindowHandle> {
  readonly windowOf: (event: AppWindowSender) => AppWindow<W> | undefined;
  readonly shownCloudBrain: ShownCloudWindows['brain'];
  readonly localServerShownBy: (window: AppWindow<W>) => { readonly origin: string } | null;
  readonly account: () => SignedInAccount;
  readonly chooseLocation: (window: W, name: string) => Promise<string | null>;
  readonly cloudLink: ReturnType<typeof createCloudFileLinks>;
  readonly fetchFile: (address: string, signal: AbortSignal) => Promise<Response>;
  readonly quarantine: (path: string) => Promise<void>;
  readonly logger: Pick<DesktopLogger, 'warn'>;
}

const SaveFileRequestSchema = z.strictObject({
  name: z.string().min(1),
  source: z.discriminatedUnion('host', [
    z.strictObject({ host: z.literal('device'), address: z.string().min(1) }),
    z.strictObject({
      host: z.literal('cloud'),
      path: z.string().min(1),
      version: z.string().min(1).optional(),
    }),
  ]),
}) satisfies z.ZodType<SaveFileRequest>;

/** @lintignore Consumed only by save-file.type-tests.ts, which knip treats as an unused file. */
export type SaveFileSchemaInput = z.input<typeof SaveFileRequestSchema>;

type SavePhase =
  | 'sender'
  | 'request'
  | 'not-the-shown-brain'
  | 'account'
  | 'dialog'
  | 'file-lookup'
  | 'link-read'
  | 'file-read'
  | 'write'
  | 'cleanup';

class SaveReadError extends Error {
  constructor(cause: unknown) {
    super('The download could not be read.', { cause });
  }
}

class LinkReadError extends Error {
  readonly phase: Extract<SavePhase, 'file-lookup' | 'link-read'>;
  readonly status: number | undefined;

  constructor(phase: LinkReadError['phase'], cause: unknown, status: number | undefined) {
    super('The download link could not be read.', { cause });
    this.phase = phase;
    this.status = status;
  }
}

class DownloadIdleTimeout extends Error {
  override readonly name = 'DownloadIdleTimeout';
  readonly code = 'ETIMEDOUT';
}

function createIdleRead() {
  const controller = new AbortController();
  const { signal } = controller;
  return {
    signal,
    abort: () => controller.abort(),
    async wait<T>(read: () => Promise<T>): Promise<T> {
      const timer = setTimeout(
        () => controller.abort(new DownloadIdleTimeout()),
        PUBLIC_API_CLIENT_TIMEOUT_MS,
      );
      try {
        const value = await read();
        signal.throwIfAborted();
        return value;
      } catch (error) {
        signal.throwIfAborted();
        throw error;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

type IdleRead = ReturnType<typeof createIdleRead>;

type SavePlan =
  | { readonly kind: 'address'; readonly address: string }
  | {
      readonly kind: 'cloud';
      readonly brain: CloudBrainIdentity;
      readonly accountId: string;
      readonly file: CloudFileSource;
    };

async function* readChunks(
  body: ReadableStream<Uint8Array>,
  idle: IdleRead,
): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  const cancel = () => void reader.cancel().catch(() => undefined);
  idle.signal.addEventListener('abort', cancel, { once: true });
  let complete = false;
  try {
    for (;;) {
      const chunk = await idle
        .wait(async () => {
          for (;;) {
            const next = await reader.read();
            if (next.done || next.value.byteLength > 0) return next;
          }
        })
        .catch((error: unknown) => {
          throw new SaveReadError(error);
        });
      if (chunk.done) {
        complete = true;
        return;
      }
      yield chunk.value;
    }
  } finally {
    idle.signal.removeEventListener('abort', cancel);
    if (!complete && !idle.signal.aborted) cancel();
    reader.releaseLock();
  }
}

async function writeAtomically(
  target: string,
  body: ReadableStream<Uint8Array>,
  idle: IdleRead,
  mark: ((path: string) => Promise<void>) | undefined,
  cleanupFailed: (error: unknown) => void,
): Promise<void> {
  let namePrefix = '';
  let nameBytes = 0;
  for (const character of basename(target)) {
    nameBytes += Buffer.byteLength(character);
    if (nameBytes > MAX_TEMP_TARGET_NAME_BYTES) break;
    namePrefix += character;
  }
  const partial = atomicTempPath(join(dirname(target), `.ok-download.${namePrefix}`));
  const file = await open(partial, 'wx');
  try {
    try {
      await file.writeFile(readChunks(body, idle));
    } finally {
      await file.close();
    }
    await mark?.(partial);
    await rename(partial, target);
  } catch (error) {
    await rm(partial, { force: true }).catch(cleanupFailed);
    throw error;
  }
}

export function createFileSaver<W extends AppWindowHandle>(
  deps: FileSaverDeps<W>,
): (event: AppWindowSender, request: unknown) => Promise<SaveFileResult> {
  const failed = (
    phase: SavePhase,
    host: SavedFileSource['host'] | 'unknown',
    error?: unknown,
    status?: number,
  ): SaveFileResult => {
    const facts = boundedCauseFacts(error);
    if (facts.errCode !== undefined && !/^[a-z0-9_-]{1,64}$/iu.test(facts.errCode)) {
      delete facts.errCode;
    }
    if (phase === 'file-read' && facts.errCode === undefined && error instanceof Error) {
      const match = /^net::ERR_[A-Z0-9_]+$/u.exec(error.message);
      if (match !== null) facts.errCode = match[0];
    }
    deps.logger.warn(
      { event: 'desktop-save-file-failed', phase, host, status, ...facts },
      'a file the window asked to save was not saved',
    );
    return { status: 'failed' };
  };
  const markCloudDownload = async (partial: string): Promise<void> => {
    try {
      await deps.quarantine(partial);
    } catch (err) {
      deps.logger.warn(
        { event: 'desktop-cloud-download-quarantine-failed', ...boundedCauseFacts(err) },
        'could not mark a cloud download as downloaded from the internet',
      );
    }
  };
  return async (event, request) => {
    const appWindow = deps.windowOf(event);
    if (appWindow === undefined) return failed('sender', 'unknown');
    const parsed = SaveFileRequestSchema.safeParse(request);
    if (!parsed.success) return failed('request', 'unknown');
    const { name, source } = parsed.data;
    const { host } = source;
    let plan: SavePlan;
    if (host === 'cloud') {
      const shown = deps.shownCloudBrain(appWindow.webContentsId);
      if (shown === null) return failed('not-the-shown-brain', host);
      const accountId = accountIdFor(deps.account(), shown.brain.server);
      if (accountId === null || !showsUnder(shown, accountId)) {
        return failed('account', host);
      }
      plan = { kind: 'cloud', brain: shown.brain, accountId, file: source };
    } else {
      const shown = deps.localServerShownBy(appWindow);
      if (shown === null || URL.parse(source.address)?.origin !== new URL(shown.origin).origin) {
        return failed('not-the-shown-brain', host);
      }
      plan = { kind: 'address', address: source.address };
    }
    let target: string | null;
    try {
      target = await deps.chooseLocation(appWindow.window, basename(stripNameForDownload(name)));
    } catch (error) {
      return failed('dialog', host, error);
    }
    if (target === null) return { status: 'cancelled' };
    let address: string;
    try {
      address =
        plan.kind === 'address'
          ? plan.address
          : await deps.cloudLink(plan.brain, plan.file, plan.accountId);
    } catch (error) {
      return error instanceof LinkReadError
        ? failed(error.phase, host, error.cause, error.status)
        : failed('link-read', host, error);
    }
    let response: Response;
    const idle = createIdleRead();
    try {
      response = await idle.wait(() => deps.fetchFile(address, idle.signal));
    } catch (error) {
      return failed('file-read', host, error);
    }
    if (!response.ok || response.body === null) {
      idle.abort();
      void response.body?.cancel().catch(() => undefined);
      return failed('file-read', host, undefined, response.status);
    }
    try {
      await writeAtomically(
        target,
        response.body,
        idle,
        plan.kind === 'cloud' ? markCloudDownload : undefined,
        (error) => failed('cleanup', host, error, response.status),
      );
    } catch (error) {
      idle.abort();
      return error instanceof SaveReadError
        ? failed('file-read', host, error.cause, response.status)
        : failed('write', host, error, response.status);
    }
    return { status: 'saved' };
  };
}

export function createCloudFileLinks(
  send: (url: URL | string, init: RequestInit) => Promise<Response>,
): (brain: CloudBrainIdentity, file: CloudFileSource, accountId: string) => Promise<string> {
  return async (brain, file, accountId) => {
    let status: number | undefined;
    const api = createPublicApiClient({
      connection: { connectionType: 'desktop' },
      validation: 'full',
      origin: brain.server,
      fetch: async (url, init) => {
        const response = await send(url, init);
        status = response.status;
        return response;
      },
      headers: { [CLOUD_REQUEST_HEADER.expectedPrincipalId]: accountId },
    });
    const { version } = file;
    const lookupPhase = version === undefined ? 'link-read' : 'file-lookup';
    let asset: Awaited<ReturnType<typeof api.brains.assets.lookup>>;
    try {
      asset = await api.brains.assets.lookup({
        brainId: brain.brainId,
        path: file.path,
        includeDownloadLink: true,
      });
    } catch (error) {
      throw new LinkReadError(lookupPhase, error, status);
    }
    if (version === undefined) {
      if (typeof asset.link === 'string') return asset.link;
      throw new LinkReadError(
        lookupPhase,
        new Error(`The file is ${asset.status}, so it has no download link.`),
        status,
      );
    }
    status = undefined;
    try {
      const read = await api.brains.assets.versions.get({
        params: { brainId: brain.brainId, assetId: asset.id, version },
        query: { includeDownloadLink: true },
      });
      if (read.link === undefined) throw new Error('The version read answered no link.');
      return read.link;
    } catch (error) {
      throw new LinkReadError('link-read', error, status);
    }
  };
}
