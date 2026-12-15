import { parseCloudBrainUrl } from '@inkeep/openknowledge-core';
import type { NativeAccountAuth } from '@inkeep/openknowledge-core/cloud-auth';
import { accountTokenOrThrow, CloudAuthError } from '@inkeep/openknowledge-core/cloud-auth';
import type { CloudAuthState } from '@inkeep/openknowledge-core/desktop-bridge';
import { cloudBrainApiAddress, createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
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

const RETRY_MS = 30_000;
const BRAIN_READ_TIMEOUT_MS = 10_000;

export interface HostBrainCredentials {
  currentCredential(brainUrl: string): CloudCredential | null;
  apiOrigin(brainUrl: string): string | null;
  currentPrincipal(brainUrl: string): string | null;
  onAuthState(listener: (state: CloudAuthState) => void): () => void;
  ensure(brainUrl: string): Promise<void>;
  refreshFailed(brainUrl: string): boolean;
  rejected(brainUrl: string): void;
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
}

export function createHostBrainCredentials(
  options: HostBrainCredentialsOptions,
): HostBrainCredentials {
  const now = options.now ?? Date.now;
  const send = options.fetch ?? fetch;
  const log = options.log ?? (() => undefined);
  const entries = new Map<string, Entry>();
  const listeners = new Set<(state: CloudAuthState) => void>();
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

  const principalFor = async (brainUrl: string, token: string): Promise<string | null> => {
    const address = cloudBrainApiAddress(brainUrl);
    if (!address) return null;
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
    return tokenSubject(token) ?? null;
  };

  const schedule = (brainUrl: string, entry: Entry, delayMs: number) => {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => void ensure(brainUrl), Math.max(1_000, delayMs));
    entry.timer.unref?.();
  };

  const applyTimer = (brainUrl: string, entry: Entry, timer: BrainCredentialTimer) => {
    switch (timer.kind) {
      case 'renew':
        schedule(brainUrl, entry, timer.inMs);
        break;
      case 'retry':
        schedule(brainUrl, entry, RETRY_MS);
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

  const refresh = async (brainUrl: string, entry: Entry) => {
    const parts = parseCloudBrainUrl(brainUrl);
    if (!parts) return;
    try {
      const token = accountTokenOrThrow(
        await options.frontDoor.apiToken(parts.origin, {
          interactive: false,
        }),
      );
      if (entries.get(brainUrl) !== entry) return;
      if (!token) {
        apply(brainUrl, entry, { kind: 'signed-out' });
        return;
      }
      const principal = await principalFor(brainUrl, token.accessToken);
      if (entries.get(brainUrl) !== entry) return;
      apply(brainUrl, entry, {
        kind: 'authorized',
        credential: { mode: 'bearer', accessToken: token.accessToken, expiresAt: token.expiresAt },
        principal,
      });
    } catch (error) {
      if (entries.get(brainUrl) !== entry) return;
      log(
        `project credential refresh failed for ${brainUrl}: ${error instanceof Error ? error.message : String(error)}`,
      );
      apply(brainUrl, entry, {
        kind: 'refresh-failed',
        signInRequired: error instanceof CloudAuthError && error.code === 'sign-in-required',
      });
    }
  };

  const ensure = (brainUrl: string): Promise<void> => {
    if (closed) return Promise.resolve();
    let entry = entries.get(brainUrl);
    if (!entry) {
      entry = { state: BRAIN_CREDENTIAL_UNREAD };
      entries.set(brainUrl, entry);
    }
    const active = entry;
    active.pending ??= refresh(brainUrl, active).finally(() => {
      active.pending = undefined;
    });
    return active.pending;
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
    const next: Entry = { state };
    entries.set(brainUrl, next);
    if (announce) emit(brainUrl, next, phase);
    if (fetchAgain) void ensure(brainUrl);
  };

  const accountChanged = (origin: string, signedIn: boolean) => {
    if (closed) return;
    for (const [brainUrl, entry] of entries)
      if (parseCloudBrainUrl(brainUrl)?.origin === origin) reset(brainUrl, entry, signedIn);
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
    refreshFailed: (brainUrl) => entries.get(brainUrl)?.state.refresh === 'retrying',
    rejected: (brainUrl) => {
      const entry = entries.get(brainUrl);
      if (closed || !entry) return;
      log(`project credential was rejected for ${brainUrl}; fetching a new one`);
      reset(brainUrl, entry, true, 'refreshing');
    },
    close: () => {
      closed = true;
      unsubscribeAccount?.();
      for (const entry of entries.values()) if (entry.timer) clearTimeout(entry.timer);
      listeners.clear();
    },
  };
}
