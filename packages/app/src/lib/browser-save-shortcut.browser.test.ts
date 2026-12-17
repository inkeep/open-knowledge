import { describe, expect, onTestFinished, test } from 'vitest';
import type { ShortcutPlatform } from '@/lib/keyboard-shortcuts';
import { installBrowserSaveShortcutGuard } from './browser-save-shortcut';

function install(platform: ShortcutPlatform): () => void {
  const stop = installBrowserSaveShortcutGuard(platform);
  onTestFinished(stop);
  return stop;
}

function listen(target: EventTarget, listener: (event: KeyboardEvent) => void): void {
  const handler = listener as EventListener;
  target.addEventListener('keydown', handler);
  onTestFinished(() => target.removeEventListener('keydown', handler));
}

function press(target: EventTarget, init: KeyboardEventInit): boolean {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event.defaultPrevented;
}

function editableSurface(): HTMLElement {
  const surface = document.createElement('div');
  surface.contentEditable = 'true';
  document.body.append(surface);
  onTestFinished(() => surface.remove());
  return surface;
}

describe('browser save shortcut guard', () => {
  test('cancels Cmd+S on macOS, and only the platform Save chord', () => {
    install('mac');

    expect(press(window, { key: 's', code: 'KeyS', metaKey: true })).toBe(true);
    expect(press(window, { key: 'S', code: 'KeyS', metaKey: true })).toBe(true);
    expect(press(window, { key: 's', code: 'KeyS', ctrlKey: true })).toBe(false);
    expect(press(window, { key: 's', code: 'KeyS', metaKey: true, ctrlKey: true })).toBe(false);
  });

  test('cancels Ctrl+S on Windows and Linux, and not Meta+S', () => {
    install('windowsLinux');

    expect(press(window, { key: 's', code: 'KeyS', ctrlKey: true })).toBe(true);
    expect(press(window, { key: 's', code: 'KeyS', metaKey: true })).toBe(false);
  });

  test('recognises S by its key on non-Latin layouts and by the typed letter elsewhere', () => {
    install('windowsLinux');

    expect(press(window, { key: 'ы', code: 'KeyS', ctrlKey: true })).toBe(true);
    expect(press(window, { key: 'س', code: 'KeyS', ctrlKey: true })).toBe(true);
    expect(press(window, { key: 's', code: 'Semicolon', ctrlKey: true })).toBe(true);
    expect(press(window, { key: 'o', code: 'KeyS', ctrlKey: true })).toBe(false);
  });

  test('applies while typing in the editor, even when the editor stops propagation', () => {
    install('mac');
    const surface = editableSurface();
    const parentKeys: string[] = [];
    listen(document, (event) => parentKeys.push(event.key));
    listen(surface, (event) => event.stopPropagation());

    expect(press(surface, { key: 's', code: 'KeyS', metaKey: true })).toBe(true);
    expect(parentKeys).toEqual([]);
  });

  test('leaves the keystroke visible to the app and other chords alone', () => {
    install('mac');
    const seen: string[] = [];
    listen(window, (event) => seen.push(event.key));

    press(editableSurface(), { key: 's', code: 'KeyS', metaKey: true });
    expect(seen).toEqual(['s']);

    expect(press(window, { key: 'ß', code: 'KeyS', metaKey: true, altKey: true })).toBe(false);
    expect(press(window, { key: 's', code: 'KeyS', metaKey: true, shiftKey: true })).toBe(false);
    expect(press(window, { key: 's', code: 'KeyS' })).toBe(false);
    expect(press(window, { key: 'p', code: 'KeyP', metaKey: true })).toBe(false);
  });

  test('installs once and restores the browser default once uninstalled', () => {
    const stop = install('mac');
    expect(installBrowserSaveShortcutGuard('mac')).toBe(stop);
    expect(press(window, { key: 's', code: 'KeyS', metaKey: true })).toBe(true);

    stop();
    expect(press(window, { key: 's', code: 'KeyS', metaKey: true })).toBe(false);
  });
});
