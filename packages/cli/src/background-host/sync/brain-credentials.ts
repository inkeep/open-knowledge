import { parseCloudBrainUrl } from '@inkeep/openknowledge-core';
import type { AccountToken, NativeAccountAuth } from '@inkeep/openknowledge-core/cloud-auth';
import { accountTokenOrThrow, CloudAuthError } from '@inkeep/openknowledge-core/cloud-auth';
import type { CloudAuthState } from '@inkeep/openknowledge-core/desktop-bridge';
import {
  classifyPublicApiError,
  cloudBrainApiAddress,
  createPublicApiClient,
  isPublicApiAnswerObject,
  isPublicApiRouteNotFound,
  type PublicApiErrorClassification,
} from '@inkeep/openknowledge-core/public-api';
import type { CloudCredential } from '@inkeep/openknowledge-daemon/bindings';
import { tokenSubject } from '../../brain/token-subject.ts';
import type { HostFrontDoor } from '../auth/host-auth.ts';
import {
  BRAIN_CREDENTIAL_UNREAD,
  type BrainCredentialEvent,
  type BrainCredentialState,
  type BrainCredentialTimer,
  stepBrainCredential,
  usableCredential,
} from './brain-credential-state.ts';

const BRAIN_READ_TIMEOUT_MS = 10_000;

export interface HostBrainCredentials {
  currentCredential(brainUrl: string): CloudCredential | null;
  apiOrigin(brainUrl: string): string | null;
  currentPrincipal(brainUrl: string): string | null;
  onAuthState(listener: (state: CloudAuthState) => void): () => void;
  ensure(brainUrl: string, trigger?: 'automatic' | 'manual'): Promise<void>;
  refreshFailed(brainUrl: string): boolean;
  rejected(brainUrl: string): void;
  brainDeleted(brainUrl: string): void;
  onBrainDeleted(listener: (brainUrl: string) => void): () => void;
  close(): void;
}

export interface HostBrainCredentialsOptions {
  readonly frontDoor: Pick<NativeAccountAuth, 'apiToken'> &
    Partial<Pick<HostFrontDoor, 'onAccountChange'>>;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  readonly log?: (message: string) => void;
}

interface Entry {
  state: BrainCredentialState;
  timer?: ReturnType<typeof setTimeout>;
  pending?: Promise<void>;
  signIns: number;
}

function confirmsDeletion(failure: PublicApiErrorClassification): boolean {
  return (
    failure.defined &&
    failure.code === 'NOT_FOUND' &&
    isPublicApiAnswerObject(failure.data) &&
    typeof failure.data.deletedAt === 'string'
  );
}

export function createHostBrainCredentials(
  options: HostBrainCredentialsOptions,
): HostBrainCredentials {
  const now = options.now ?? Date.now;
  const send = options.fetch ?? fetch;
  const log = options.log ?? (() => undefined);
  const entries = new Map<string, Entry>();
  const listeners = new Set<(state: CloudAuthState) => void>();
  const deletionListeners = new Set<(brainUrl: string) => void>();
  let closed = false;

  const emit = (
    brainUrl: string,
    entry: Entry,
    unauthenticated: CloudAuthState['phase'] = 'idle',
  ) => {
    const { revision, held } = entry.state;
    const principal = held.kind === 'held' ? held.principal : null;
    const authenticated = principal !== null;
    const state: CloudAuthState = {
      collaboration: authenticated
        ? { revision, availability: 'available', principalId: principal }
        : { revision, availability: 'blocked', principalId: principal },
      projectUrl: brainUrl,
      phase: authenticated ? 'authenticated' : unauthenticated,
      issuer: null,
      issuerTrusted: false,
      authorizeUrl: null,
      accountEmail: null,
      credentialBackend: null,
      error: null,
    };
    for (const listener of listeners) listener(state);
  };

  const readBrain = async (brainUrl: string, token: string): Promise<void> => {
    const address = cloudBrainApiAddress(brainUrl);
    if (!address) return;
    const api = createPublicApiClient({
      connection: { connectionType: 'folder_sync' },
      validation: 'except-outputs',
      origin: address.origin,
      headers: { accept: 'application/json', authorization: `Bearer ${token}` },
      fetch: (url, init) => send(String(url), { ...init, cache: 'no-store' }),
    });
    const brain = await api.brains.get(
      { brainId: address.projectId },
      { signal: AbortSignal.timeout(BRAIN_READ_TIMEOUT_MS) },
    );
    if (brain.kind !== 'cloud' || brain.status !== 'ready')
      throw new Error('The brain is not open to this account yet');
  };

  const schedule = (brainUrl: string, entry: Entry, delayMs: number) => {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => void ensure(brainUrl, 'timer'), Math.max(1_000, delayMs));
    entry.timer.unref?.();
  };

  const applyTimer = (brainUrl: string, entry: Entry, timer: BrainCredentialTimer) => {
    switch (timer.kind) {
      case 'renew':
      case 'retry':
        schedule(brainUrl, entry, timer.inMs);
        break;
      case 'cancel':
        if (entry.timer) clearTimeout(entry.timer);
        entry.timer = undefined;
        break;
      case 'keep':
        break;
      default: {
        const unhandled: never = timer;
        throw new Error(`unhandled credential timer: ${JSON.stringify(unhandled)}`);
      }
    }
  };

  const apply = (brainUrl: string, entry: Entry, event: BrainCredentialEvent) => {
    const { next, timer, announce } = stepBrainCredential(entry.state, event, now());
    entry.state = next;
    if (announce) emit(brainUrl, entry);
    applyTimer(brainUrl, entry, timer);
  };

  const entryFor = (brainUrl: string): Entry => {
    const held = entries.get(brainUrl);
    if (held) return held;
    const created: Entry = { state: BRAIN_CREDENTIAL_UNREAD, signIns: 0 };
    entries.set(brainUrl, created);
    return created;
  };

  const deleted = (entry: Entry) => entry.state.refresh.kind === 'deleted';

  const brainDeleted = (brainUrl: string) => {
    if (closed) return;
    const entry = entryFor(brainUrl);
    if (deleted(entry)) return;
    apply(brainUrl, entry, { kind: 'deleted' });
    for (const listener of deletionListeners) listener(brainUrl);
  };

  const stillCurrent = (brainUrl: string, entry: Entry, signIns: number) =>
    !closed && !deleted(entry) && entries.get(brainUrl) === entry && entry.signIns === signIns;

  const refresh = async (brainUrl: string, entry: Entry) => {
    const parts = parseCloudBrainUrl(brainUrl);
    if (!parts) return;
    const signIns = entry.signIns;
    const superseded = () => !stillCurrent(brainUrl, entry, signIns);
    if (superseded()) return;
    let token: AccountToken | null = null;
    try {
      token = accountTokenOrThrow(
        await options.frontDoor.apiToken(parts.origin, {
          interactive: false,
        }),
      );
      if (superseded()) return;
      if (!token) {
        apply(brainUrl, entry, { kind: 'signed-out' });
        return;
      }
      const principal = tokenSubject(token.accessToken) ?? null;
      if (entry.state.held.kind === 'held' && entry.state.held.principal !== principal)
        apply(brainUrl, entry, { kind: 'reset' });
      await readBrain(brainUrl, token.accessToken);
      if (superseded()) return;
      apply(brainUrl, entry, {
        kind: 'authorized',
        credential: { mode: 'bearer', accessToken: token.accessToken, expiresAt: token.expiresAt },
        principal,
      });
    } catch (error) {
      const failure = classifyPublicApiError(error);
      if (confirmsDeletion(failure)) {
        brainDeleted(brainUrl);
        return;
      }
      if (superseded()) return;
      const reason =
        error instanceof CloudAuthError && error.code === 'sign-in-required'
          ? 'sign-in-required'
          : token &&
              failure.defined &&
              failure.code === 'NOT_FOUND' &&
              !isPublicApiRouteNotFound(error)
            ? 'not-found'
            : 'other';
      apply(brainUrl, entry, { kind: 'refresh-failed', reason });
      const wait =
        entry.state.refresh.kind === 'not-found'
          ? `, next check in ${entry.state.refresh.inMs / 1_000}s`
          : '';
      log(
        `project credential refresh failed for ${brainUrl} (${reason}${wait}): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  const ensure = (
    brainUrl: string,
    trigger: 'automatic' | 'manual' | 'timer' = 'automatic',
  ): Promise<void> => {
    if (closed) return Promise.resolve();
    const entry = entryFor(brainUrl);
    if (!entry.pending) {
      if (trigger === 'automatic' && entry.state.refresh.kind === 'not-found')
        return Promise.resolve();
      track(entry, () => refresh(brainUrl, entry));
    }
    return settled(entry);
  };

  const track = (entry: Entry, read: () => Promise<void>) => {
    const run: Promise<void> = read().finally(() => {
      if (entry.pending === run) entry.pending = undefined;
    });
    entry.pending = run;
  };

  const settled = async (entry: Entry) => {
    while (entry.pending) await entry.pending;
  };

  const readAfterSignIn = (brainUrl: string, entry: Entry) => {
    entry.signIns += 1;
    const earlier = entry.pending;
    if (!earlier) {
      void ensure(brainUrl, 'manual');
      return;
    }
    const signIns = entry.signIns;
    track(entry, async () => {
      await earlier;
      if (stillCurrent(brainUrl, entry, signIns)) await refresh(brainUrl, entry);
    });
  };

  const reset = (
    brainUrl: string,
    entry: Entry,
    fetchAgain: boolean,
    phase: CloudAuthState['phase'] = 'idle',
  ) => {
    const {
      next: state,
      timer,
      announce,
    } = stepBrainCredential(entry.state, { kind: 'reset' }, now());
    applyTimer(brainUrl, entry, timer);
    const next: Entry = { state, signIns: 0 };
    entries.set(brainUrl, next);
    if (announce) emit(brainUrl, next, phase);
    if (fetchAgain) void ensure(brainUrl);
  };

  const accountChanged = (origin: string, signedIn: boolean) => {
    if (closed) return;
    for (const [brainUrl, entry] of entries) {
      if (parseCloudBrainUrl(brainUrl)?.origin !== origin) continue;
      if (signedIn) readAfterSignIn(brainUrl, entry);
      else reset(brainUrl, entry, false);
    }
  };
  const unsubscribeAccount = options.frontDoor.onAccountChange?.(accountChanged);

  const currentCredential = (brainUrl: string): CloudCredential | null => {
    const entry = entries.get(brainUrl);
    return entry === undefined ? null : usableCredential(entry.state, now());
  };

  return {
    currentCredential,
    apiOrigin: (brainUrl) => {
      if (currentCredential(brainUrl) === null) return null;
      return parseCloudBrainUrl(brainUrl)?.origin ?? null;
    },
    currentPrincipal: (brainUrl) => {
      const held = entries.get(brainUrl)?.state.held;
      return currentCredential(brainUrl) && held?.kind === 'held' ? held.principal : null;
    },
    onAuthState: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    ensure,
    refreshFailed: (brainUrl) => {
      const entry = entries.get(brainUrl);
      return entry !== undefined && entry.state.refresh.kind !== 'ok';
    },
    rejected: (brainUrl) => {
      const entry = entries.get(brainUrl);
      if (closed || !entry || deleted(entry)) return;
      log(`project credential was rejected for ${brainUrl}; fetching a new one`);
      reset(brainUrl, entry, true, 'refreshing');
    },
    brainDeleted,
    onBrainDeleted: (listener) => {
      deletionListeners.add(listener);
      return () => deletionListeners.delete(listener);
    },
    close: () => {
      closed = true;
      unsubscribeAccount?.();
      for (const entry of entries.values()) if (entry.timer) clearTimeout(entry.timer);
      listeners.clear();
      deletionListeners.clear();
    },
  };
}
