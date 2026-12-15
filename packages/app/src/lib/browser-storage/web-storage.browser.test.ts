import { type BrainRef, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { localItem, sessionItem } from './web-storage';

const BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const APP_WIDE = { per: 'app', because: 'one look for every brain and account' } as const;

function deviceBrain(): BrainRef {
  const brainId = parseDeviceBrainId(BRAIN_ID);
  if (brainId === undefined) throw new Error('the fixture brain id was refused');
  return { host: 'device', brainId };
}

function made<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the accessor made no item for a scope with every id');
  return value;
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

afterEach(() => {
  for (const frame of frames.splice(0)) frame.remove();
  localStorage.clear();
  sessionStorage.clear();
});

describe('a value kept in browser storage through the accessor', () => {
  test("is stored under its brain's name, with the scope leading", () => {
    const item = made(localItem('sidebar-sort-v1', { per: 'brain', brain: deviceBrain() }));

    expect(item.write('name')).toBe(true);

    expect(localStorage.getItem(`ok@local/${BRAIN_ID}:sidebar-sort-v1`)).toBe('name');
    expect(item.read()).toBe('name');
  });

  test('is stored under its base when it is app-wide, so an app-wide name keeps its text', () => {
    const item = localItem('ok-theme-v1', APP_WIDE);

    item.write('dark');

    expect(localStorage.getItem('ok-theme-v1')).toBe('dark');
  });

  test('has no item when its scope is missing the id it needs', () => {
    expect(localItem('drafts-v1', { per: 'account', account: undefined })).toBeUndefined();
    expect(sessionItem('last-open-v1', { per: 'workspace', workspace: undefined })).toBeUndefined();
  });

  test('lives in session storage when it is a session item, and is gone once removed', () => {
    const item = sessionItem('ok-new-doc-intent', APP_WIDE);

    item.write('/brains/one');

    expect(sessionStorage.getItem('ok-new-doc-intent')).toBe('/brains/one');
    expect(localStorage.getItem('ok-new-doc-intent')).toBeNull();
    expect(item.remove()).toBe(true);
    expect(item.read()).toBeNull();
  });

  test('reports a write the browser refuses for lack of room, and keeps the value it had', () => {
    const item = localItem('ok-draft-v1', APP_WIDE);
    item.write('kept');

    expect(item.write('x'.repeat(12 * 1024 * 1024))).toBe(false);

    expect(item.read()).toBe('kept');
  });

  test('hears another window change its own name only, in its own area, until it stops listening', async () => {
    const local = localItem('ok-watched-v1', APP_WIDE);
    const session = sessionItem('ok-watched-v1', APP_WIDE);
    const heard: Array<string | null> = [];
    const heardInSession: Array<string | null> = [];
    const stopLocal = local.watch((value) => heard.push(value));
    const stopSession = session.watch((value) => heardInSession.push(value));
    const other = anotherWindow();

    other.localStorage.setItem('ok-unwatched-v1', 'ignored');
    other.localStorage.setItem('ok-watched-v1', 'from the other window');
    await vi.waitFor(() => expect(heard).toEqual(['from the other window']));
    other.localStorage.removeItem('ok-watched-v1');
    await vi.waitFor(() => expect(heard).toEqual(['from the other window', null]));
    expect(heardInSession).toEqual([]);

    stopLocal();
    stopSession();
    const delivered: string[] = [];
    const witness = (event: StorageEvent) => {
      if (event.key !== null) delivered.push(event.key);
    };
    window.addEventListener('storage', witness);
    other.localStorage.setItem('ok-watched-v1', 'after stopping');
    await vi.waitFor(() => expect(delivered).toEqual(['ok-watched-v1']));
    window.removeEventListener('storage', witness);
    expect(heard).toEqual(['from the other window', null]);
  });

  test('hears its value go when another window clears the whole area', async () => {
    const item = localItem('ok-watched-v1', APP_WIDE);
    const heard: Array<string | null> = [];
    const stop = item.watch((value) => heard.push(value));
    const other = anotherWindow();

    other.localStorage.setItem('ok-unwatched-v1', 'present');
    other.localStorage.clear();

    await vi.waitFor(() => expect(heard).toEqual([null]));
    stop();
  });
});
