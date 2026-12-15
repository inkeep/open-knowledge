import {
  type CloudServer,
  parseCloudBrainId,
  parseCloudServer,
} from '@inkeep/openknowledge-core/names';
import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from './brain-capabilities';
import { enterBrain, switchBrainScope } from './brain-scope';
import { createContactEmailStore } from './contact-email-store';
import { installClients } from './data/clients/installed-clients';
import { createWebClients } from './data/clients/web-clients';
import { bindPageAccount, resetPageAccountForTests } from './page-account';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

const SERVER: CloudServer = issued(parseCloudServer(location.origin));
const ENCODED_SERVER = encodeURIComponent(location.origin);
const BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const ADDRESS_OF_USR_1A2B = `ok@${ENCODED_SERVER}/a/usr_1a2b:contact-email-v1`;
const ADDRESS_OF_USR_1 = `ok@${ENCODED_SERVER}/a/usr_1:contact-email-v1`;
const ADDRESS_OF_USR_12 = `ok@${ENCODED_SERVER}/a/usr_12:contact-email-v1`;
const ADDRESS_WHILE_SIGNED_OUT = 'ok-contact-email-v1';

function signInAs(accountId: string): void {
  resetPageAccountForTests();
  bindPageAccount(accountId);
}

function showCloudBrainSignedInAs(accountId: string): void {
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: SERVER, accountId },
      workspaceId: 'wsp_9z8y',
      brainId: issued(parseCloudBrainId(BRAIN_ID)),
    },
    name: 'Field notes',
  });
  setBrowserBrainId(BRAIN_ID);
  bindBrowserBrainPrincipal({
    id: accountId,
    displayName: accountId,
    displayEmail: '',
    display_name: accountId,
    display_email: '',
    source: 'authenticated',
    createdAt: '2026-10-01T00:00:00.000Z',
    ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
  });
}

function leaveBrain(): void {
  setBrowserBrainId(null);
  switchBrainScope({ brainPath: null });
}

const frames: HTMLIFrameElement[] = [];

function anotherWindow(): Window {
  const frame = document.createElement('iframe');
  document.body.append(frame);
  frames.push(frame);
  const view = frame.contentWindow;
  if (view === null) throw new Error('the second window did not open');
  return view;
}

beforeEach(() => {
  installClients(
    createWebClients({
      cloudServer: SERVER,
      onSignedIn: () => {},
    }),
  );
});

afterEach(() => {
  for (const frame of frames.splice(0)) frame.remove();
  resetPageAccountForTests();
  leaveBrain();
  localStorage.clear();
});

describe('the remembered contact address of a signed-in account', () => {
  test("is kept under the account's name", () => {
    signInAs('usr_1a2b');
    createContactEmailStore().remember('a@example.com');

    expect(Object.keys(localStorage)).toEqual([ADDRESS_OF_USR_1A2B]);
    expect(localStorage.getItem(ADDRESS_OF_USR_1A2B)).toBe(
      JSON.stringify({ email: 'a@example.com' }),
    );
  });

  test('is not offered to another account, including one whose id begins the same way', () => {
    signInAs('usr_12');
    createContactEmailStore().remember('b@example.com');
    expect(createContactEmailStore().getSnapshot().email).toBe('b@example.com');

    signInAs('usr_1');
    expect(createContactEmailStore().getSnapshot().email).toBeNull();
  });

  test('a store opened before the account is known reads for that account once it is bound', () => {
    signInAs('usr_1a2b');
    createContactEmailStore().remember('a@example.com');

    resetPageAccountForTests();
    const store = createContactEmailStore();
    expect(store.getSnapshot().email).toBeNull();

    bindPageAccount('usr_1a2b');
    expect(store.getSnapshot().email).toBe('a@example.com');
  });

  test('a page showing a Cloud brain keys the address by the account signed in to that brain', () => {
    showCloudBrainSignedInAs('usr_1a2b');
    createContactEmailStore().remember('a@example.com');
    expect(Object.keys(localStorage)).toEqual([ADDRESS_OF_USR_1A2B]);

    leaveBrain();
    showCloudBrainSignedInAs('usr_9z9z');
    expect(createContactEmailStore().getSnapshot().email).toBeNull();

    leaveBrain();
    showCloudBrainSignedInAs('usr_1a2b');
    expect(createContactEmailStore().getSnapshot().email).toBe('a@example.com');
  });

  test('is kept apart from an address entered while signed out', () => {
    createContactEmailStore().remember('early@example.com');
    expect(Object.keys(localStorage)).toEqual([ADDRESS_WHILE_SIGNED_OUT]);

    signInAs('usr_1a2b');
    expect(createContactEmailStore().getSnapshot().email).toBeNull();
    createContactEmailStore().remember('a@example.com');

    resetPageAccountForTests();
    expect(createContactEmailStore().getSnapshot().email).toBe('early@example.com');
  });

  test("a page whose account and shown brain's account agree offers and keeps that account's address", () => {
    signInAs('usr_1a2b');
    showCloudBrainSignedInAs('usr_1a2b');
    createContactEmailStore().remember('a@example.com');
    expect(createContactEmailStore().getSnapshot().email).toBe('a@example.com');

    leaveBrain();
    expect(createContactEmailStore().getSnapshot().email).toBe('a@example.com');
  });

  test("a page whose account and shown brain's account differ offers and keeps no address", () => {
    signInAs('usr_1a2b');
    createContactEmailStore().remember('a@example.com');

    showCloudBrainSignedInAs('usr_9z9z');
    const mixed = createContactEmailStore();
    expect(mixed.getSnapshot().email).toBeNull();
    mixed.remember('b@example.com');

    expect(Object.keys(localStorage)).toEqual([ADDRESS_OF_USR_1A2B]);
    leaveBrain();
    expect(createContactEmailStore().getSnapshot().email).toBe('a@example.com');
  });

  test("another window's change to the signed-in account's address reaches an installed store, following the account as it changes", async () => {
    signInAs('usr_1');
    const store = createContactEmailStore();
    store.install();
    const heard = vi.fn();
    store.subscribe(heard);
    const delivered: string[] = [];
    const witness = (event: StorageEvent) => {
      if (event.key !== null) delivered.push(event.key);
    };
    window.addEventListener('storage', witness);
    const other = anotherWindow();

    other.localStorage.setItem(ADDRESS_OF_USR_12, JSON.stringify({ email: 'b@example.com' }));
    other.localStorage.setItem(ADDRESS_OF_USR_1, JSON.stringify({ email: 'a@example.com' }));
    await vi.waitFor(() => expect(delivered).toEqual([ADDRESS_OF_USR_12, ADDRESS_OF_USR_1]));
    expect(heard).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().email).toBe('a@example.com');

    signInAs('usr_12');
    other.localStorage.setItem(ADDRESS_OF_USR_12, JSON.stringify({ email: 'c@example.com' }));
    await vi.waitFor(() => expect(heard).toHaveBeenCalledTimes(2));
    expect(store.getSnapshot().email).toBe('c@example.com');

    other.localStorage.removeItem(ADDRESS_OF_USR_1);
    await vi.waitFor(() => expect(delivered).toHaveLength(4));
    window.removeEventListener('storage', witness);
    expect(heard).toHaveBeenCalledTimes(2);
  });
});
