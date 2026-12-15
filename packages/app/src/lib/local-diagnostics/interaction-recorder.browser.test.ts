import { storageNameBase } from '@inkeep/openknowledge-core/names';
import { Editor } from '@tiptap/core';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { recordWysiwygEditOperations } from '@/editor/diagnostic-edit-operations';
import { DOCUMENT_SCROLL_HOST_CLASS } from '@/editor/document-scrollports';
import { sharedExtensions } from '@/editor/extensions/shared';
import { browserDeviceSettings } from '@/settings/root/browser-device-settings';
import { chooseRecording } from '@/settings/root/browser-device-settings.test-helper';
import type { LocalDiagnosticEntry } from './diagnostic-entry';
import { installLocalDiagnosticRecorder } from './install-recorder';
import { describeKey } from './interaction-recorder';
import {
  clearLocalDiagnosticRecordings,
  documentNames,
  LOCAL_DIAGNOSTIC_RECORDING_BASE,
  localDiagnosticRecording,
  pruneLocalDiagnosticRecordings,
} from './recorder';
import { holdScrollClaim } from './scroll-claims';
import { leaveSignedInCloudPage, showSignedInCloudPage } from './signed-in-cloud-page.test-helper';

const SENTENCE = 'Quarterly Plan: ship it, then ask Zoë!';
const DOC_NAME = 'notes/zebra-plan';
const INPUT_QUIET_MS = 500;
const GESTURE_IDLE_MS = 150;

type EntryOf<K extends LocalDiagnosticEntry['kind']> = Extract<LocalDiagnosticEntry, { kind: K }>;

let uninstall: () => void = () => {};

beforeEach(async () => {
  showSignedInCloudPage();
  await chooseRecording(true);
  uninstall = installLocalDiagnosticRecorder(browserDeviceSettings.follow);
});

afterEach(async () => {
  vi.useRealTimers();
  uninstall();
  await localDiagnosticRecording.clear();
  document.body.replaceChildren();
  leaveSignedInCloudPage();
});

async function recorded(): Promise<{ text: string; entries: readonly LocalDiagnosticEntry[] }> {
  const text = await (await localDiagnosticRecording.export()).text();
  const parsed: { entries: LocalDiagnosticEntry[] } = JSON.parse(text);
  return { text, entries: parsed.entries };
}

function entriesOf<K extends LocalDiagnosticEntry['kind']>(
  entries: readonly LocalDiagnosticEntry[],
  kind: K,
): EntryOf<K>[] {
  return entries.filter((entry): entry is EntryOf<K> => entry.kind === kind);
}

function storedEntries(name: string): Promise<LocalDiagnosticEntry[]> {
  return new Promise((resolve, reject) => {
    const opening = indexedDB.open(name);
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => {
      const database = opening.result;
      const reading = database.transaction('entries').objectStore('entries').getAll();
      reading.onerror = () => reject(reading.error);
      reading.onsuccess = () => {
        database.close();
        resolve(reading.result.map(({ entry }: { entry: LocalDiagnosticEntry }) => entry));
      };
    };
  });
}

async function storedKinds(): Promise<LocalDiagnosticEntry['kind'][]> {
  await pruneLocalDiagnosticRecordings();
  const names = (await indexedDB.databases()).flatMap(({ name }) =>
    name !== undefined && storageNameBase(name) === LOCAL_DIAGNOSTIC_RECORDING_BASE ? [name] : [],
  );
  const stored = await Promise.all(names.map(storedEntries));
  return stored.flat().map((entry) => entry.kind);
}

function keydown(init: KeyboardEventInit): KeyboardEvent {
  return new KeyboardEvent('keydown', init);
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function nextScroll(element: Element): Promise<void> {
  return new Promise((resolve) =>
    element.addEventListener('scroll', () => resolve(), { once: true }),
  );
}

function tallEditorScroller(): HTMLElement {
  const host = document.createElement('div');
  host.setAttribute('data-ok-activity-host', DOC_NAME);
  const scroller = document.createElement('div');
  scroller.className = DOCUMENT_SCROLL_HOST_CLASS;
  scroller.style.height = '300px';
  scroller.style.overflowY = 'auto';
  const content = document.createElement('div');
  content.style.height = '20000px';
  scroller.append(content);
  host.append(scroller);
  document.body.append(host);
  return scroller;
}

async function scrolledDown(scroller: HTMLElement, top: number): Promise<void> {
  const moved = nextScroll(scroller);
  scroller.scrollTop = top;
  await moved;
  await pause(INPUT_QUIET_MS + GESTURE_IDLE_MS);
}

function resetScrollToTopForTest(scroller: HTMLElement): void {
  scroller.scrollTop = 0;
}

describe('which keys are recorded', () => {
  test('a printable key alone or with Shift is typing, and is never recorded', () => {
    for (const init of [{ key: 'q' }, { key: 'Q', shiftKey: true }, { key: ' ' }, { key: 'ë' }])
      expect(describeKey(keydown(init), false)).toBeNull();
  });

  test('Option with a printable key on macOS types a character, and is never recorded', () => {
    expect(describeKey(keydown({ key: 'é', altKey: true }), true)).toBeNull();
    expect(describeKey(keydown({ key: 'å', altKey: true, shiftKey: true }), true)).toBeNull();
  });

  test('AltGr and composition are typing, even when a shortcut modifier is held', () => {
    const ctrlAltN = { key: 'ñ', code: 'KeyN', ctrlKey: true, altKey: true };
    expect(describeKey(keydown(ctrlAltN), false)).toEqual({ shortcut: expect.any(String) });
    expect(describeKey(keydown({ ...ctrlAltN, modifierAltGraph: true }), false)).toBeNull();
    expect(describeKey(keydown({ key: 'k', ctrlKey: true, isComposing: true }), false)).toBeNull();
    expect(describeKey(keydown({ key: 'Process' }), false)).toBeNull();
  });

  test('Alt with a printable key types a character on every platform, and is never recorded', () => {
    for (const mac of [false, true]) {
      expect(describeKey(keydown({ key: '0', altKey: true }), mac)).toBeNull();
      expect(describeKey(keydown({ key: 'é', altKey: true }), mac)).toBeNull();
    }
  });

  test('a shortcut held with Alt is still recorded by its id', () => {
    expect(
      describeKey(keydown({ key: 'n', code: 'KeyN', ctrlKey: true, altKey: true }), false),
    ).toEqual({ shortcut: 'new-item' });
    expect(
      describeKey(keydown({ key: 'n', code: 'KeyN', metaKey: true, altKey: true }), true),
    ).toEqual({ shortcut: 'new-item' });
    expect(
      describeKey(keydown({ key: 'Dead', code: 'KeyN', metaKey: true, altKey: true }), true),
    ).toEqual({ shortcut: 'new-item' });
  });

  test.each([
    ['no key at all', undefined],
    ['an empty key', ''],
  ])('a keydown with %s is not described and does not throw', (_label, key) => {
    const event = keydown({ ctrlKey: true });
    Object.defineProperty(event, 'key', { value: key });
    expect(event.key).toBe(key);
    expect(describeKey(event, false)).toBeNull();
  });

  test('a key bound to a shortcut is recorded by the shortcut id', () => {
    expect(describeKey(keydown({ key: 'k', metaKey: true }), true)).toEqual({
      shortcut: 'command-palette',
    });
    expect(describeKey(keydown({ key: 'k', ctrlKey: true }), false)).toEqual({
      shortcut: 'command-palette',
    });
  });

  test('page keys are recorded as their combination, and arrows only with a modifier', () => {
    expect(describeKey(keydown({ key: 'Home' }), false)).toEqual({ combination: 'Home' });
    expect(describeKey(keydown({ key: 'PageDown', shiftKey: true }), false)).toEqual({
      combination: 'Shift+PageDown',
    });
    expect(describeKey(keydown({ key: 'ArrowUp', metaKey: true }), true)).toEqual({
      combination: 'Meta+ArrowUp',
    });
    expect(describeKey(keydown({ key: 'ArrowUp' }), true)).toBeNull();
    expect(describeKey(keydown({ key: 'Enter' }), true)).toBeNull();
    expect(describeKey(keydown({ key: 'Backspace' }), true)).toBeNull();
  });

  test('Control+F on macOS, which is no app shortcut there, is recorded as its combination', () => {
    expect(describeKey(keydown({ key: 'f', ctrlKey: true }), true)).toEqual({
      combination: 'Control+f',
    });
    expect(describeKey(keydown({ key: 'g', ctrlKey: true }), true)).toEqual({
      combination: 'Control+g',
    });
    expect(describeKey(keydown({ key: 'f', metaKey: true }), true)).not.toBeNull();
    expect(describeKey(keydown({ key: 'f' }), true)).toBeNull();
    expect(describeKey(keydown({ key: 'f', altKey: true }), true)).toBeNull();
  });
});

describe('the interaction recording', () => {
  test('typing a sentence and pasting it records no key and none of its text', async () => {
    const field = document.createElement('div');
    field.contentEditable = 'true';
    document.body.append(field);
    field.focus();

    await userEvent.keyboard(SENTENCE);
    await userEvent.keyboard('{Enter}');
    await userEvent.keyboard(SENTENCE);
    field.dispatchEvent(new ClipboardEvent('paste', { bubbles: true }));

    const { text, entries } = await recorded();
    expect(field.textContent).toContain('Quarterly Plan');
    expect(entriesOf(entries, 'key')).toEqual([]);
    expect(entriesOf(entries, 'shortcut')).toEqual([]);
    expect(entriesOf(entries, 'command')).toEqual([expect.objectContaining({ command: 'paste' })]);
    expect(text).not.toContain('Quarterly');
    expect(text).not.toContain('Zoë');
  });

  test.each([
    ['no key at all, as Chromium sends when an autofill suggestion is picked', undefined],
    ['an empty key', ''],
  ])('a keydown with %s records nothing and throws nothing', async (_label, key) => {
    const errors: unknown[] = [];
    const onError = (event: ErrorEvent) => errors.push(event.error);
    window.addEventListener('error', onError);
    onTestFinished(() => window.removeEventListener('error', onError));
    const event = keydown({ bubbles: true, ctrlKey: true });
    Object.defineProperty(event, 'key', { value: key });
    expect(event.key).toBe(key);

    document.body.dispatchEvent(event);
    document.body.dispatchEvent(keydown({ bubbles: true, key: 'End' }));

    const { entries } = await recorded();
    expect(errors).toEqual([]);
    expect(entriesOf(entries, 'key')).toEqual([expect.objectContaining({ combination: 'End' })]);
    expect(entriesOf(entries, 'shortcut')).toEqual([]);
  });

  test('a shortcut and a page key are recorded, by id and by combination', async () => {
    await userEvent.keyboard('{Control>}k{/Control}');
    await userEvent.keyboard('{End}');

    const { entries } = await recorded();
    expect(entriesOf(entries, 'shortcut')).toEqual([
      expect.objectContaining({ shortcut: 'command-palette' }),
    ]);
    expect(entriesOf(entries, 'key')).toEqual([expect.objectContaining({ combination: 'End' })]);
  });

  test('a click records the control by kind, never its label', async () => {
    const button = document.createElement('button');
    button.dataset.slot = 'button';
    button.textContent = 'Archive the Zebra plan';
    document.body.append(button);

    await userEvent.click(button);

    const { text, entries } = await recorded();
    expect(entriesOf(entries, 'click')).toEqual([
      expect.objectContaining({ tag: 'button', component: 'button' }),
    ]);
    expect(text).not.toContain('Zebra');
  });

  test('a click is stored without waiting for the next batch, so a reload right after it keeps it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const button = document.createElement('button');
    button.dataset.slot = 'button';
    document.body.append(button);

    button.click();

    expect(await storedKinds()).toContain('click');
  });

  test('a window focus change is stored without waiting for the next batch, so a reload right after it keeps it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    window.dispatchEvent(new FocusEvent('focus'));

    expect(await storedKinds()).toContain('window');
  });

  test('a scroll gesture is recorded once, with where it started and ended', async () => {
    const scroller = tallEditorScroller();
    await scrolledDown(scroller, 400);
    const moved = nextScroll(scroller);
    scroller.scrollTop = 900;
    await moved;
    await pause(GESTURE_IDLE_MS * 2);

    const { entries } = await recorded();
    expect(entriesOf(entries, 'scroll')).toEqual([
      expect.objectContaining({ from: 0, to: 400 }),
      expect.objectContaining({
        target: { kind: 'editor', doc: documentNames.id(DOC_NAME) },
        from: 400,
        to: 900,
        height: 20000,
      }),
    ]);
  });

  test.for([
    {
      name: 'Clear drops the unfinished scroll',
      nextTop: null,
      expectedScrolls: [],
    },
    {
      name: 'Clear starts a new scroll gesture',
      nextTop: 900,
      expectedScrolls: [{ from: 400, to: 900 }],
    },
  ])('$name', async ({ nextTop, expectedScrolls }, { signal }) => {
    const scroller = tallEditorScroller();
    const scrollTo = async (top: number) => {
      const moved = nextScroll(scroller);
      scroller.scrollTop = top;
      await moved;
      signal.throwIfAborted();
    };

    await recorded();
    signal.throwIfAborted();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const startedAt = performance.now();
    await scrollTo(400);
    await clearLocalDiagnosticRecordings();
    signal.throwIfAborted();
    if (nextTop !== null) await scrollTo(nextTop);
    expect(performance.now()).toBe(startedAt);
    vi.advanceTimersByTime(GESTURE_IDLE_MS);
    vi.useRealTimers();

    const { entries } = await recorded();
    expect(entriesOf(entries, 'scroll').map(({ from, to }) => ({ from, to }))).toEqual(
      expectedScrolls,
    );
  });

  test('a drop to the top that nothing claimed records a jump naming its writer', async () => {
    const scroller = tallEditorScroller();
    await scrolledDown(scroller, 5000);

    const moved = nextScroll(scroller);
    resetScrollToTopForTest(scroller);
    await moved;

    const { entries } = await recorded();
    const [jump] = entriesOf(entries, 'jump');
    expect(jump).toEqual(
      expect.objectContaining({
        target: { kind: 'editor', doc: documentNames.id(DOC_NAME) },
        before: { top: 5000, height: 20000, client: 300 },
        after: { top: 0, height: 20000, client: 300 },
        find: { open: false },
        writer: expect.objectContaining({ method: 'scrollTop' }),
      }),
    );
    expect(jump?.stack).toContain('resetScrollToTopForTest');
  });

  const writers: readonly [string, (scroller: HTMLElement) => void][] = [
    [
      'scrollTo',
      function scrollToTopForTest(scroller) {
        scroller.scrollTo({ top: 0 });
      },
    ],
    [
      'scroll',
      function scrollToOriginForTest(scroller) {
        scroller.scroll(0, 0);
      },
    ],
    [
      'scrollBy',
      function scrollBackForTest(scroller) {
        scroller.scrollBy(0, -5000);
      },
    ],
    [
      'scrollIntoView',
      function revealFirstChildForTest(scroller) {
        scroller.firstElementChild?.scrollIntoView();
      },
    ],
  ];

  test.each(writers)(
    'a jump written through %s names that method and its caller',
    async (method, write) => {
      const scroller = tallEditorScroller();
      await scrolledDown(scroller, 5000);

      const moved = nextScroll(scroller);
      write(scroller);
      await moved;

      const [jump] = entriesOf((await recorded()).entries, 'jump');
      expect(jump?.writer).toEqual(expect.objectContaining({ method }));
      expect(jump?.stack).toContain(write.name);
    },
  );

  test('a drop right after the person scrolled, or during a restore, is not a jump', async () => {
    const scroller = tallEditorScroller();
    await scrolledDown(scroller, 5000);

    window.dispatchEvent(new WheelEvent('wheel', { deltaY: -5000 }));
    let moved = nextScroll(scroller);
    resetScrollToTopForTest(scroller);
    await moved;

    await scrolledDown(scroller, 5000);
    const release = holdScrollClaim(scroller);
    onTestFinished(release);
    moved = nextScroll(scroller);
    resetScrollToTopForTest(scroller);
    await moved;

    expect(entriesOf((await recorded()).entries, 'jump')).toEqual([]);
  });

  test('a jump a program makes right after a key or click that does not scroll is still a jump', async () => {
    const scroller = tallEditorScroller();
    await scrolledDown(scroller, 5000);

    window.dispatchEvent(keydown({ key: 'Escape' }));
    let moved = nextScroll(scroller);
    resetScrollToTopForTest(scroller);
    await moved;

    await scrolledDown(scroller, 5000);
    window.dispatchEvent(new PointerEvent('pointerdown'));
    moved = nextScroll(scroller);
    resetScrollToTopForTest(scroller);
    await moved;

    const jumps = entriesOf((await recorded()).entries, 'jump');
    expect(jumps.map((jump) => jump.lastInput)).toEqual([
      expect.objectContaining({ type: 'key', key: 'Escape' }),
      expect.objectContaining({ type: 'pointer' }),
    ]);
    expect(jumps[0]?.lastInput?.ago).toBeLessThan(INPUT_QUIET_MS);
    for (const jump of jumps)
      expect(jump.writer).toEqual(expect.objectContaining({ method: 'scrollTop' }));
  });

  test('a drop right after a key that moves the page is not a jump', async () => {
    const scroller = tallEditorScroller();
    await scrolledDown(scroller, 5000);

    await userEvent.keyboard('{Home}');
    const moved = nextScroll(scroller);
    resetScrollToTopForTest(scroller);
    await moved;

    expect(entriesOf((await recorded()).entries, 'jump')).toEqual([]);
  });

  test('a drop no code wrote, right after a click, is not a jump, but is one after a quiet spell', async () => {
    const scroller = tallEditorScroller();
    const content = scroller.firstElementChild as HTMLElement;
    await scrolledDown(scroller, 5000);

    window.dispatchEvent(new PointerEvent('pointerdown'));
    let moved = nextScroll(scroller);
    content.style.height = '400px';
    await moved;

    content.style.height = '20000px';
    await scrolledDown(scroller, 5000);
    moved = nextScroll(scroller);
    content.style.height = '400px';
    await moved;

    const jumps = entriesOf((await recorded()).entries, 'jump');
    expect(jumps).toEqual([
      expect.objectContaining({
        lastInput: expect.objectContaining({ type: 'pointer' }),
        writer: null,
      }),
    ]);
    expect(jumps[0]?.lastInput?.ago).toBeGreaterThanOrEqual(INPUT_QUIET_MS);
  });

  test('the visual editor scrolling its caret into view is named as the writer', async () => {
    const scroller = tallEditorScroller();
    scroller.replaceChildren();
    const editor = new Editor({
      element: scroller,
      extensions: sharedExtensions,
      content: Array.from({ length: 300 }, (_, index) => `<p>Synthetic line ${index}</p>`).join(''),
    });
    const stopEditRecording = recordWysiwygEditOperations(editor, DOC_NAME);
    onTestFinished(() => {
      stopEditRecording();
      editor.destroy();
    });
    editor.commands.setTextSelection(1);
    const outside = document.createElement('input');
    document.body.append(outside);
    outside.focus();
    await expect.poll(() => scroller.scrollHeight).toBeGreaterThan(3000);
    await scrolledDown(scroller, 3000);
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') editor.commands.focus();
    };
    window.addEventListener('keydown', closeOnEscape);
    onTestFinished(() => window.removeEventListener('keydown', closeOnEscape));

    const moved = nextScroll(scroller);
    await userEvent.keyboard('{Escape}');
    await moved;

    expect(scroller.scrollTop).toBeLessThan(300);
    const [jump] = entriesOf((await recorded()).entries, 'jump');
    expect(jump).toEqual(
      expect.objectContaining({
        target: { kind: 'editor', doc: documentNames.id(DOC_NAME) },
        lastInput: expect.objectContaining({ type: 'key', key: 'Escape' }),
        writer: expect.objectContaining({ method: 'editor-selection' }),
      }),
    );
  });

  test('the window gaining and losing focus is recorded', async () => {
    window.dispatchEvent(new FocusEvent('blur'));
    window.dispatchEvent(new FocusEvent('focus'));

    expect(entriesOf((await recorded()).entries, 'window')).toEqual([
      expect.objectContaining({ event: 'blur' }),
      expect.objectContaining({ event: 'focus' }),
    ]);
  });

  test('a jump reports the open find bar and the input before it', async () => {
    const bar = document.createElement('search');
    bar.dataset.testid = 'find-replace-bar';
    bar.dataset.findCurrent = '1';
    bar.dataset.findTotal = '4';
    document.body.append(bar);
    const scroller = tallEditorScroller();
    await userEvent.keyboard('{End}');
    await scrolledDown(scroller, 5000);

    const moved = nextScroll(scroller);
    resetScrollToTopForTest(scroller);
    await moved;

    const [jump] = entriesOf((await recorded()).entries, 'jump');
    expect(jump?.find).toEqual({ open: true, current: 1, total: 4 });
    expect(jump?.lastInput).toEqual(
      expect.objectContaining({ type: 'key', combination: 'End', ago: expect.any(Number) }),
    );
    expect(jump?.lastInput?.ago).toBeGreaterThanOrEqual(INPUT_QUIET_MS);
  });

  test('nothing is recorded while the switch is off', async () => {
    await chooseRecording(false);
    await vi.waitFor(async () => expect((await recorded()).entries).toEqual([]));
    const scroller = tallEditorScroller();
    await scrolledDown(scroller, 5000);
    const moved = nextScroll(scroller);
    resetScrollToTopForTest(scroller);
    await moved;
    await userEvent.keyboard('{End}');

    expect((await recorded()).entries).toEqual([]);
  });
});
