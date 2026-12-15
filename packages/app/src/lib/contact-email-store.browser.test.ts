import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  CONTACT_EMAIL_MAX_LENGTH,
  commitContactEmail,
  createContactEmailStore,
  DEFAULT_CONTACT_EMAIL_STATE,
} from './contact-email-store';

const ADDRESS_WHILE_SIGNED_OUT = 'ok-contact-email-v1';

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('the remembered contact address while signed out', () => {
  test('is kept under the app-wide name as the address alone', () => {
    createContactEmailStore().remember('me@example.com');

    expect(Object.keys(localStorage)).toEqual([ADDRESS_WHILE_SIGNED_OUT]);
    expect(localStorage.getItem(ADDRESS_WHILE_SIGNED_OUT)).toBe(
      JSON.stringify({ email: 'me@example.com' }),
    );
  });

  test('is absent when nothing is stored', () => {
    expect(createContactEmailStore().getSnapshot()).toEqual(DEFAULT_CONTACT_EMAIL_STATE);
  });

  test('reads back a stored address', () => {
    localStorage.setItem(ADDRESS_WHILE_SIGNED_OUT, JSON.stringify({ email: 'me@example.com' }));
    expect(createContactEmailStore().getSnapshot()).toEqual({ email: 'me@example.com' });
  });

  test('reads non-string, empty, and over-long stored values as no address', () => {
    for (const email of [42, {}, null, '', '   ', 'x'.repeat(CONTACT_EMAIL_MAX_LENGTH + 1)]) {
      localStorage.setItem(ADDRESS_WHILE_SIGNED_OUT, JSON.stringify({ email }));
      expect(createContactEmailStore().getSnapshot()).toEqual(DEFAULT_CONTACT_EMAIL_STATE);
    }
  });

  test('reads a stored value that is not JSON as no address, without throwing', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    localStorage.setItem(ADDRESS_WHILE_SIGNED_OUT, '{not json');
    expect(createContactEmailStore().getSnapshot()).toEqual(DEFAULT_CONTACT_EMAIL_STATE);
  });

  test('is kept in memory when the browser refuses to store it', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    });
    const store = createContactEmailStore();
    expect(() => store.remember('me@example.com')).not.toThrow();
    expect(store.getSnapshot().email).toBe('me@example.com');
    expect(localStorage.getItem(ADDRESS_WHILE_SIGNED_OUT)).toBeNull();
  });
});

describe('createContactEmailStore', () => {
  test('remember trims and persists; a fresh store sees it', () => {
    createContactEmailStore().remember('  me@example.com  ');
    expect(createContactEmailStore().getSnapshot().email).toBe('me@example.com');
  });

  test('remember ignores blank and over-long values', () => {
    const store = createContactEmailStore();
    store.remember('   ');
    expect(store.getSnapshot().email).toBeNull();
    store.remember('x'.repeat(CONTACT_EMAIL_MAX_LENGTH + 1));
    expect(store.getSnapshot().email).toBeNull();
  });

  test('forget clears the address, and nothing survives a fresh store', () => {
    const store = createContactEmailStore();
    store.remember('me@example.com');
    store.forget();
    expect(store.getSnapshot().email).toBeNull();
    expect(createContactEmailStore().getSnapshot().email).toBeNull();
  });

  test('subscribe notifies on real transitions only', () => {
    const store = createContactEmailStore();
    let calls = 0;
    const unsub = store.subscribe(() => {
      calls++;
    });
    store.remember('me@example.com');
    store.remember('me@example.com');
    store.forget();
    store.forget();
    unsub();
    store.remember('other@example.com');
    expect(calls).toBe(2);
  });

  test('install re-reads storage written after construction', () => {
    const store = createContactEmailStore();
    expect(store.getSnapshot().email).toBeNull();
    localStorage.setItem(ADDRESS_WHILE_SIGNED_OUT, JSON.stringify({ email: 'me@example.com' }));
    store.install();
    expect(store.getSnapshot().email).toBe('me@example.com');
  });

  test('syncFromStorage adopts another window write and notifies', () => {
    const thisWindow = createContactEmailStore();
    expect(thisWindow.getSnapshot().email).toBeNull();
    let notified = 0;
    thisWindow.subscribe(() => {
      notified++;
    });

    createContactEmailStore().remember('me@example.com');

    thisWindow.syncFromStorage();
    expect(thisWindow.getSnapshot().email).toBe('me@example.com');
    expect(notified).toBeGreaterThan(0);
  });

  test('syncFromStorage adopts another window forget', () => {
    const thisWindow = createContactEmailStore();
    thisWindow.remember('me@example.com');

    const otherWindow = createContactEmailStore();
    otherWindow.forget();

    thisWindow.syncFromStorage();
    expect(thisWindow.getSnapshot().email).toBeNull();
  });
});

describe('commitContactEmail', () => {
  test('a checked box remembers the address', () => {
    commitContactEmail(true, 'me@example.com', createContactEmailStore());
    expect(createContactEmailStore().getSnapshot().email).toBe('me@example.com');
  });

  test('an unchecked box forgets a previously stored address', () => {
    const store = createContactEmailStore();
    commitContactEmail(true, 'me@example.com', store);
    commitContactEmail(false, 'me@example.com', store);
    expect(createContactEmailStore().getSnapshot().email).toBeNull();
  });
});
