import { CLOUD_REPORT_RECORDING_INPUT_BYTES } from '@inkeep/openknowledge-core/bug-report-consent';
import type { RecordingInputLogHandle } from '@inkeep/openknowledge-core/recording-input-log';
import { isMacOS } from '@tiptap/core';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { startCloudRecordingInputLog } from './cloud-recording-input-log';

const STARTED_AT = Date.UTC(2026, 10, 21, 9, 30, 0);
const SENTENCE = 'Quarterly plan: ship it, then ask Ada!';
const MOD = isMacOS() ? 'Meta' : 'Control';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(STARTED_AT);
});

afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

function later(ms: number): void {
  vi.setSystemTime(STARTED_AT + ms);
}

function recording(): RecordingInputLogHandle {
  const handle = startCloudRecordingInputLog(STARTED_AT);
  onTestFinished(() => {
    handle.stop();
  });
  return handle;
}

function field(attributes: Record<string, string> = {}): HTMLInputElement {
  const input = document.createElement('input');
  for (const [name, value] of Object.entries(attributes)) input.setAttribute(name, value);
  document.body.append(input);
  input.focus();
  return input;
}

function press(target: EventTarget, init: KeyboardEventInit): void {
  target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, ...init }));
}

function paste(target: EventTarget, text: string): void {
  const data = new DataTransfer();
  data.setData('text/plain', text);
  target.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, clipboardData: data }));
}

describe('the input log kept while a screen recording runs', () => {
  test('typing a sentence records how many characters were typed and none of them', async () => {
    const log = recording();
    const input = field();
    later(1200);

    await userEvent.keyboard(SENTENCE);

    expect(input.value).toBe(SENTENCE);
    const stopped = log.stop();
    expect(stopped.entries).toEqual([
      { at: 1200, kind: 'typed', count: SENTENCE.length, until: 1200 },
    ]);
    const text = JSON.stringify(stopped);
    for (const word of ['Quarterly', 'plan', 'ship', 'Ada']) expect(text).not.toContain(word);
  });

  test('a paste records its keys and the paste command, never what was pasted', () => {
    const log = recording();
    const input = field();
    later(400);

    press(input, { key: 'v', metaKey: MOD === 'Meta', ctrlKey: MOD === 'Control' });
    paste(input, 'pasted-secret-text');

    const stopped = log.stop();
    expect(stopped.entries).toEqual([
      { at: 400, kind: 'key', key: `${MOD}+v` },
      { at: 400, kind: 'command', command: 'paste' },
    ]);
    expect(JSON.stringify(stopped)).not.toContain('pasted-secret-text');
  });

  test('a key bound to a shortcut is recorded with the shortcut id', async () => {
    const log = recording();
    field();

    await userEvent.keyboard(`{${MOD}>}k{/${MOD}}`);

    expect(log.stop().entries).toEqual([
      { at: 0, kind: 'key', key: `${MOD}+k`, shortcut: 'command-palette' },
    ]);
  });

  test('Enter and Backspace are recorded by name, and a held key once with its count', async () => {
    const log = recording();
    field();

    await userEvent.keyboard('ab{Enter}');
    later(900);
    await userEvent.keyboard('{Backspace}{Backspace}{Backspace}');

    expect(log.stop().entries).toEqual([
      { at: 0, kind: 'typed', count: 2, until: 0 },
      { at: 0, kind: 'key', key: 'Enter' },
      { at: 900, kind: 'key', key: 'Backspace', count: 3 },
    ]);
  });

  test('a click records the button, where it landed in the window and the kind of control, never its label', async () => {
    const control = document.createElement('button');
    control.textContent = 'Delete Quarterly plan';
    control.setAttribute('data-slot', 'dropdown-menu-item');
    const menu = document.createElement('div');
    menu.setAttribute('role', 'menu');
    menu.append(control);
    document.body.append(menu);
    const log = recording();
    later(2500);

    await userEvent.click(control);

    const stopped = log.stop();
    const box = control.getBoundingClientRect();
    expect(stopped.entries).toEqual([
      {
        at: 2500,
        kind: 'click',
        button: 0,
        pointer: 'mouse',
        x: expect.any(Number),
        y: expect.any(Number),
        width: window.innerWidth,
        height: window.innerHeight,
        tag: 'button',
        role: 'menu',
        component: 'dropdown-menu-item',
      },
    ]);
    const [click] = stopped.entries;
    if (click?.kind !== 'click') throw new Error('No click was recorded');
    expect(click.x).toBeGreaterThanOrEqual(Math.floor(box.left));
    expect(click.x).toBeLessThanOrEqual(Math.ceil(box.right));
    expect(click.y).toBeGreaterThanOrEqual(Math.floor(box.top));
    expect(click.y).toBeLessThanOrEqual(Math.ceil(box.bottom));
    expect(JSON.stringify(stopped)).not.toContain('Quarterly');
  });

  test('nothing typed or pasted in a password field is recorded, not even a count', async () => {
    const log = recording();
    const password = field({ type: 'password' });
    await userEvent.keyboard('hunter2{Enter}');
    paste(password, 'hunter2');
    field({ autocomplete: 'current-password' });
    await userEvent.keyboard('hunter2{Backspace}');
    field();
    later(300);
    await userEvent.keyboard('ok');

    expect(password.value).toBe('hunter2');
    expect(log.stop().entries).toEqual([{ at: 300, kind: 'typed', count: 2, until: 300 }]);
  });

  test.each([
    ['no key at all, as Chromium sends when an autofill suggestion is picked', undefined],
    ['an empty key, as a script-made keydown has', ''],
  ])('a keydown with %s records nothing and throws nothing', (_label, key) => {
    const log = recording();
    const target = field();
    const errors: unknown[] = [];
    const onError = (event: ErrorEvent) => errors.push(event.error);
    window.addEventListener('error', onError);
    onTestFinished(() => window.removeEventListener('error', onError));
    const event = new KeyboardEvent('keydown', { bubbles: true, ctrlKey: true });
    Object.defineProperty(event, 'key', { value: key });
    expect(event.key).toBe(key);

    target.dispatchEvent(event);
    press(target, { key: 'Escape' });

    expect(errors).toEqual([]);
    expect(log.stop().entries).toEqual([{ at: 0, kind: 'key', key: 'Escape' }]);
  });

  test.each([
    ['Alt with a digit, as Windows Alt-codes are typed', { key: '0', altKey: true }],
    ['Option with a letter on a keyboard that does not report a Mac', { key: 'é', altKey: true }],
    ['Option and Shift with a letter', { key: 'Å', altKey: true, shiftKey: true }],
    ['Option with a letter that starts an accent', { key: 'Dead', code: 'KeyE', altKey: true }],
    ['a key the browser cannot identify', { key: 'Unidentified' }],
  ])('%s counts as typing and keeps no key', (_label, init) => {
    const log = recording();
    const target = field();

    press(target, init);
    press(target, init);

    expect(log.stop().entries).toEqual([{ at: 0, kind: 'typed', count: 2, until: 0 }]);
  });

  test('Alt with a named key is still recorded by its combination', () => {
    const log = recording();
    const target = field();

    press(target, { key: 'ArrowLeft', altKey: true });

    expect(log.stop().entries).toEqual([{ at: 0, kind: 'key', key: 'Alt+ArrowLeft' }]);
  });

  test('a shortcut whose letter macOS reports as a dead key is still recorded by its id', () => {
    const log = recording();
    const target = field();

    press(target, { key: 'Dead', code: 'KeyN', metaKey: true, altKey: true });

    expect(log.stop().entries).toEqual([
      { at: 0, kind: 'key', key: 'Meta+Alt+Dead', shortcut: 'new-item' },
    ]);
  });

  test('two shortcuts whose letters macOS reports as the same dead key are recorded apart, each by its id', () => {
    const log = recording();
    const target = field();

    press(target, { key: 'Dead', code: 'KeyE', metaKey: true, altKey: true });
    press(target, { key: 'Dead', code: 'KeyN', metaKey: true, altKey: true });

    expect(log.stop().entries).toEqual([
      { at: 0, kind: 'key', key: 'Meta+Alt+Dead', shortcut: 'view-source-at-cursor' },
      { at: 0, kind: 'key', key: 'Meta+Alt+Dead', shortcut: 'new-item' },
    ]);
  });

  test('only what happens between the start and the stop is recorded, timed from the start', () => {
    const target = field();
    press(target, { key: 'F2' });
    const log = recording();
    later(250);
    press(target, { key: 'Escape' });
    later(1750);
    press(target, { key: 'F5' });

    const stopped = log.stop();
    press(target, { key: 'F8' });

    expect(stopped.startedAt).toBe(STARTED_AT);
    expect(stopped.entries).toEqual([
      { at: 250, kind: 'key', key: 'Escape' },
      { at: 1750, kind: 'key', key: 'F5' },
    ]);
    expect(log.stop()).toBe(stopped);
  });

  test('a log that outgrows its budget keeps its newest entries and says how many it left out', () => {
    const log = recording();
    const target = field();
    for (let index = 0; index < 4000; index += 1) {
      later(index);
      press(target, { key: index % 2 === 0 ? 'ArrowDown' : 'ArrowUp' });
    }

    const stopped = log.stop();
    expect(stopped.omittedEntries).toBeGreaterThan(0);
    expect(stopped.omittedEntries + stopped.entries.length).toBe(4000);
    expect(stopped.entries.at(-1)).toEqual({ at: 3999, kind: 'key', key: 'ArrowUp' });
    expect(new TextEncoder().encode(JSON.stringify(stopped)).byteLength).toBeLessThanOrEqual(
      CLOUD_REPORT_RECORDING_INPUT_BYTES,
    );
  });
});
