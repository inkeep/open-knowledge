import { accountKey } from '@inkeep/openknowledge-core/names';
import { localItem, type StoredItem } from './browser-storage/web-storage';
import { subscribeAccountSession } from './page-account';
import { pageAccountForStorage, subscribePageBrain } from './storage-scope';

const SIGNED_IN_CONTACT_EMAIL_BASE = 'contact-email-v1';
const SIGNED_OUT_CONTACT_EMAIL_NAME = 'ok-contact-email-v1';

export const CONTACT_EMAIL_MAX_LENGTH = 320;

export interface ContactEmailState {
  readonly email: string | null;
}

export const DEFAULT_CONTACT_EMAIL_STATE: ContactEmailState = { email: null };

export interface ContactEmailStore {
  getSnapshot(): ContactEmailState;
  subscribe(listener: () => void): () => void;
  remember(email: string): void;
  forget(): void;
  syncFromStorage(): void;
  install(): void;
}

function asStoredEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '' || trimmed.length > CONTACT_EMAIL_MAX_LENGTH) return null;
  return trimmed;
}

function coerceState(parsed: unknown): ContactEmailState {
  if (typeof parsed !== 'object' || parsed === null) return DEFAULT_CONTACT_EMAIL_STATE;
  return { email: asStoredEmail((parsed as Record<string, unknown>).email) };
}

interface ContactEmailPlace {
  readonly owner: string;
  readonly item: StoredItem;
}

function contactEmailPlace(): ContactEmailPlace | null {
  const page = pageAccountForStorage();
  if (page === undefined) return null;
  const item = page.signedIn
    ? localItem(SIGNED_IN_CONTACT_EMAIL_BASE, { per: 'account', account: page.account })
    : localItem(SIGNED_OUT_CONTACT_EMAIL_NAME, {
        per: 'app',
        because: 'an address entered while signed out belongs to no account',
      });
  if (item === undefined) return null;
  return { owner: page.signedIn ? accountKey(page.account) : SIGNED_OUT_CONTACT_EMAIL_NAME, item };
}

function readStoredState(place: ContactEmailPlace | null): ContactEmailState {
  const raw = place?.item.read() ?? null;
  if (raw === null) return DEFAULT_CONTACT_EMAIL_STATE;
  try {
    return coerceState(JSON.parse(raw));
  } catch (err) {
    console.warn('[contact-email-store] the stored address is not JSON', err);
    return DEFAULT_CONTACT_EMAIL_STATE;
  }
}

function writeStoredState(place: ContactEmailPlace | null, state: ContactEmailState): void {
  if (place !== null && !place.item.write(JSON.stringify(state)))
    console.warn('[contact-email-store] the browser refused to store the address');
}

function watchContactEmail(onChange: () => void): void {
  let stopWatching = () => {};
  const watchCurrentPlace = () => {
    stopWatching();
    stopWatching = contactEmailPlace()?.item.watch(onChange) ?? (() => {});
  };
  watchCurrentPlace();
  subscribeAccountSession(watchCurrentPlace);
  subscribePageBrain(watchCurrentPlace);
}

export function createContactEmailStore(): ContactEmailStore {
  let place: ContactEmailPlace | null = null;
  let state: ContactEmailState | null = null;
  const listeners = new Set<() => void>();
  let installed = false;

  function notify(): void {
    for (const listener of listeners) listener();
  }

  function current(): ContactEmailState {
    const next = contactEmailPlace();
    if (state === null || next?.owner !== place?.owner) {
      place = next;
      state = readStoredState(place);
    }
    return state;
  }

  function commit(next: ContactEmailState): void {
    state = next;
    writeStoredState(place, state);
    notify();
  }

  function syncFromStorage(): void {
    place = contactEmailPlace();
    state = readStoredState(place);
    notify();
  }

  return {
    getSnapshot: current,

    subscribe(listener): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    remember(email): void {
      const next = asStoredEmail(email);
      if (next === null || next === current().email) return;
      commit({ email: next });
    },

    forget(): void {
      if (current().email === null) return;
      commit({ email: null });
    },

    syncFromStorage,

    install(): void {
      if (installed) return;
      installed = true;
      syncFromStorage();
      watchContactEmail(syncFromStorage);
    },
  };
}

export const contactEmailStore: ContactEmailStore = createContactEmailStore();

export function installContactEmailStore(): void {
  contactEmailStore.install();
}

export function commitContactEmail(
  shareEmail: boolean,
  email: string,
  store: ContactEmailStore = contactEmailStore,
): void {
  if (shareEmail) {
    store.remember(email);
    return;
  }
  store.forget();
}
