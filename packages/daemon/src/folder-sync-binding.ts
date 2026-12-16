import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createMachineTransitionLog } from '@inkeep/openknowledge-core/machine-transition-log';
import {
  classifyPublicApiError,
  FOLDER_SYNC_BINDING_NOT_CURRENT,
  FOLDER_SYNC_PROTOCOL,
  FOLDER_SYNC_REFUSAL_REACTIONS,
  type FolderSyncBinding,
  type FolderSyncIdentity,
  type FolderSyncWireRefusalClass,
  folderSyncIdentityHeaders,
  folderSyncWireName,
  readFolderSyncIdentity,
  readFolderSyncRefusal,
} from '@inkeep/openknowledge-core/public-api';
import { atomicWriteFileSync } from '@inkeep/openknowledge-core/server';
import { isMissingEntry } from './errno.ts';
import {
  FOLDER_SYNC_BINDING_TRANSITIONS,
  FOLDER_SYNC_UNREGISTERED,
  type FolderSyncBindingEvent,
  type FolderSyncBindingState,
  type FolderSyncBindingStep,
  type Registration,
  stepFolderSyncBinding,
} from './folder-sync-binding-machine.ts';
import { httpTimeoutSignal } from './http-timeout.ts';
import type { DaemonLogger } from './logger.ts';
import { daemonPublicApi, publicApiFailure } from './public-api.ts';
import type { DaemonTransport } from './transport.ts';

const FOLDER_SYNC_BINDING_FILE = 'folder-sync-binding.json';

// oxlint-disable-next-line ok/no-raw-uuid-validator -- a client binding ID is the token the daemon mints to name its binding; the server issues the bnd_ ID
const CLIENT_BINDING_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const BINDING_NOT_CURRENT = folderSyncWireName(FOLDER_SYNC_BINDING_NOT_CURRENT);

class RegistrationUnanswered extends Error {
  readonly answer: unknown;
  readonly requestId: string;

  constructor(answer: unknown, requestId: string) {
    super('Folder sync binding registration got no usable answer', { cause: answer });
    this.name = 'RegistrationUnanswered';
    this.answer = answer;
    this.requestId = requestId;
  }
}

function asError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isRefusalClass(value: unknown): value is FolderSyncWireRefusalClass {
  return typeof value === 'string' && Object.hasOwn(FOLDER_SYNC_REFUSAL_REACTIONS, value);
}

const REFUSAL_CLASS_BY_CODE: ReadonlyMap<string, FolderSyncWireRefusalClass> = new Map([
  ['UPGRADE_REQUIRED', 'upgrade_required'],
  ['FOLDER_SYNC_BINDING_NOT_CURRENT', 'binding_not_current'],
  ['FOLDER_SYNC_OPERATION_REQUIRED', 'operation_required'],
]);

export function folderSyncRefusalClassOf(body: unknown): FolderSyncWireRefusalClass | null {
  const refusal = isRecord(body) && isRecord(body.data) ? body.data : body;
  if (!isRecord(refusal) || typeof refusal.folderSyncRefusal !== 'string') return null;
  const byCode =
    isRecord(body) && typeof body.code === 'string'
      ? REFUSAL_CLASS_BY_CODE.get(body.code)
      : undefined;
  if (byCode !== undefined) return byCode;
  return isRefusalClass(refusal.reason) ? refusal.reason : null;
}

export function readClientBindingId(stateDir: string): string | null {
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(join(stateDir, FOLDER_SYNC_BINDING_FILE), 'utf-8'),
    );
    if (!isRecord(parsed) || parsed.version !== 1) return null;
    const { clientBindingId } = parsed;
    return typeof clientBindingId === 'string' && CLIENT_BINDING_ID.test(clientBindingId)
      ? clientBindingId
      : null;
  } catch (err) {
    if (isMissingEntry(err) || err instanceof SyntaxError) return null;
    throw err;
  }
}

function mintClientBindingId(stateDir: string): string {
  const clientBindingId = randomUUID();
  atomicWriteFileSync(
    join(stateDir, FOLDER_SYNC_BINDING_FILE),
    `${JSON.stringify({ version: 1, clientBindingId }, null, 2)}\n`,
    { mode: 0o600 },
  );
  return clientBindingId;
}

function isRevoked(err: unknown): boolean {
  const failure = classifyPublicApiError(err);
  return (
    failure.defined &&
    failure.code === 'CONFLICT' &&
    readFolderSyncRefusal(failure.data)?.reason === 'binding_revoked'
  );
}

function answersLater(err: unknown): boolean {
  const { status } = classifyPublicApiError(err);
  return (
    status === undefined || status === 408 || status === 429 || (status >= 500 && status !== 501)
  );
}

function untilAborted<T>(pending: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return pending;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    pending.then(
      (value) => {
        signal.removeEventListener('abort', abort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', abort);
        reject(err);
      },
    );
  });
}

export function withFolderSyncIdentity(
  transport: DaemonTransport,
  options: {
    readonly serverUrl: string;
    readonly stateDir: string;
    readonly log: DaemonLogger;
    readonly now?: () => number;
    readonly random?: () => number;
  },
): DaemonTransport {
  const { serverUrl, stateDir, log } = options;
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  let state: FolderSyncBindingState = FOLDER_SYNC_UNREGISTERED;
  const transitions = createMachineTransitionLog({
    machine: 'folder-sync.binding',
    transitions: FOLDER_SYNC_BINDING_TRANSITIONS,
    logger: log,
  });

  const send = (event: FolderSyncBindingEvent): FolderSyncBindingStep => {
    const from = state;
    const { step, next } = stepFolderSyncBinding(from, event);
    if (step.kind === 'refuse') {
      transitions.refused(event.kind, from.kind, step.refusal);
      return step;
    }
    state = next;
    transitions.moved(event.kind, from.kind, next.kind);
    return step;
  };

  const settleWith = (settled: Registration): void => {
    if (settled.kind === 'identified') send({ kind: 'registered', identity: settled.identity });
    else send({ kind: 'registration-refused', roll: random() });
  };

  const settle = (answer: FolderSyncBinding): Registration => {
    const reading = readFolderSyncIdentity(
      new Headers(
        folderSyncIdentityHeaders({ bindingId: answer.id, incarnationId: answer.incarnationId }),
      ),
    );
    if (reading.kind === 'refused') {
      log.warn(
        { event: 'folder-sync.binding.unusable', reason: reading.reason },
        'The cloud registered this folder without an identity the daemon can send; its writes stay unidentified',
      );
      return { kind: 'unidentified' };
    }
    log.info(
      { event: 'folder-sync.binding.registered', bindingId: reading.identity.bindingId },
      'Folder sync binding registered',
    );
    return { kind: 'identified', identity: reading.identity };
  };

  const register = async (): Promise<Registration> => {
    const { client, projectId: brainId, requestId } = daemonPublicApi(serverUrl, transport);
    const registerAs = (clientBindingId: string) =>
      client.brains.folderSync.bindings.register(
        { brainId, clientBindingId, protocol: FOLDER_SYNC_PROTOCOL },
        { signal: httpTimeoutSignal() },
      );
    const unidentifiedUnlessLater = (err: unknown): Registration => {
      if (answersLater(err)) throw new RegistrationUnanswered(err, requestId);
      log.warn(
        {
          event: 'folder-sync.binding.unavailable',
          status: classifyPublicApiError(err).status ?? null,
        },
        'The cloud did not register this folder for folder sync; its writes stay unidentified',
      );
      return { kind: 'unidentified' };
    };
    try {
      return settle(
        await registerAs(readClientBindingId(stateDir) ?? mintClientBindingId(stateDir)),
      );
    } catch (err) {
      if (!isRevoked(err)) return unidentifiedUnlessLater(err);
    }
    try {
      return settle(await registerAs(mintClientBindingId(stateDir)));
    } catch (err) {
      return unidentifiedUnlessLater(err);
    }
  };

  const startRegistration = (): Promise<Registration> => {
    const registration = register().catch((err: unknown) => {
      throw err instanceof RegistrationUnanswered
        ? publicApiFailure(err.answer, 'Folder sync binding registration', err.requestId)
        : err;
    });
    send({ kind: 'registration-started', at: now(), registration });
    registration.then(settleWith, () => send({ kind: 'registration-unanswered', roll: random() }));
    return registration;
  };

  const reprobe = (): void => {
    send({ kind: 'pause-over', at: now() });
    register().then(settleWith, (err: unknown) => {
      const cause = err instanceof RegistrationUnanswered ? err.answer : err;
      log.warn(
        {
          event: 'folder-sync.binding.reprobe-failed',
          status: classifyPublicApiError(cause).status ?? null,
          requestId: err instanceof RegistrationUnanswered ? err.requestId : null,
          err: asError(cause),
        },
        'A new folder sync registration failed; this folder stays unidentified and tries again after a longer pause',
      );
      send({ kind: 'registration-unanswered', roll: random() });
    });
  };

  const current = (signal: AbortSignal | undefined): Promise<FolderSyncIdentity | null> => {
    if (state.kind === 'identified') return Promise.resolve(state.identity);
    if (state.kind === 'reprobing') return Promise.resolve(null);
    if (state.kind === 'unidentified') {
      if (now() >= state.recheckAt) reprobe();
      return Promise.resolve(null);
    }
    const pending = state.kind === 'registering' ? state.registration : startRegistration();
    return untilAborted(pending, signal).then((settled) =>
      settled.kind === 'identified' ? settled.identity : null,
    );
  };

  return {
    ...transport,
    async fetch(input, init) {
      const identity = await current(init?.signal ?? undefined);
      if (identity === null) return transport.fetch(input, init);
      const headers = new Headers(init?.headers);
      for (const [name, value] of Object.entries(folderSyncIdentityHeaders(identity)))
        headers.set(name, value);
      const response = await transport.fetch(input, { ...init, headers });
      if (
        response.status === 409 &&
        folderSyncRefusalClassOf(
          await response
            .clone()
            .json()
            .catch(() => null),
        ) === BINDING_NOT_CURRENT
      )
        if (state.kind === 'identified' && state.identity === identity)
          send({ kind: 'binding-not-current' });
      return response;
    },
  };
}
