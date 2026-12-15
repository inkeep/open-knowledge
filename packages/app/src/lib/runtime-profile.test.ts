import type { OkDesktopWindowKind } from '@inkeep/openknowledge-core/desktop-bridge';
import {
  CLOUD_WEB_SHELL_META_CONTENT,
  LAUNCHER_SHELL_META_CONTENT,
  LAUNCHER_SHELL_META_NAME,
} from '@inkeep/openknowledge-core/launcher-shell';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { switchBrainScope } from './brain-scope';
import { hasBrainRuntime, seededRuntimeProfile, subscribeRuntimeProfile } from './runtime-profile';

function desktopWindow(
  windowKind: OkDesktopWindowKind,
): Parameters<typeof seededRuntimeProfile>[0] {
  return { okDesktop: { windowKind } };
}

function shellPage(content: string): Parameters<typeof seededRuntimeProfile>[0] {
  return {
    document: {
      querySelector: (selector: string) =>
        selector === `meta[name="${LAUNCHER_SHELL_META_NAME}"]`
          ? { getAttribute: () => content }
          : null,
    } as unknown as Document,
  };
}

describe('seededRuntimeProfile', () => {
  test('a browser host is unresolved until the server answers', () => {
    expect(seededRuntimeProfile(undefined)).toEqual({ brainRuntime: false, resolved: false });
    expect(seededRuntimeProfile({})).toEqual({ brainRuntime: false, resolved: false });
    expect(seededRuntimeProfile(shellPage(LAUNCHER_SHELL_META_CONTENT))).toEqual({
      brainRuntime: false,
      resolved: false,
    });
  });

  test('a Cloud web shell page has a brain runtime from the first render', () => {
    expect(seededRuntimeProfile(shellPage(CLOUD_WEB_SHELL_META_CONTENT))).toEqual({
      brainRuntime: true,
      resolved: true,
    });
  });

  test.each<OkDesktopWindowKind>(['main', 'lone-file', 'note', 'terminal'])(
    'a desktop %s window is resolved from the first render and has no brain runtime of its own',
    (windowKind) => {
      expect(seededRuntimeProfile(desktopWindow(windowKind))).toEqual({
        brainRuntime: false,
        resolved: true,
      });
    },
  );
});

describe('a desktop window’s brain runtime', () => {
  afterEach(() => {
    switchBrainScope({ brainPath: null });
    Reflect.deleteProperty(globalThis, 'window');
  });

  test('is on exactly while the window shows a brain, and readers hear each change', () => {
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { okDesktop: { windowKind: 'main' } },
    });
    const heard = vi.fn();
    const stop = subscribeRuntimeProfile(heard);

    expect(hasBrainRuntime()).toBe(false);
    enterListedBrain({
      brain: {
        host: 'device',
        brainId:
          parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ??
          expect.unreachable('the brain id parses'),
      },
      server: 'http://127.0.0.1:4310',
      name: 'notes',
      folder: '/Users/me/notes',
    });
    expect(hasBrainRuntime()).toBe(true);
    switchBrainScope({ brainPath: null });
    expect(hasBrainRuntime()).toBe(false);
    stop();
    expect(heard).toHaveBeenCalledTimes(2);
  });

  test('a browser tab’s runtime readers hear nothing when a brain is shown or the scope resets', () => {
    const heard = vi.fn();
    const stop = subscribeRuntimeProfile(heard);
    enterListedBrain({
      brain: {
        host: 'device',
        brainId:
          parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ??
          expect.unreachable('the brain id parses'),
      },
      server: 'http://127.0.0.1:4310',
      name: 'notes',
      folder: '/Users/me/notes',
    });
    switchBrainScope({ brainPath: null });
    stop();
    expect(heard).not.toHaveBeenCalled();
  });

  test('a browser tab does not take its runtime from the scope', () => {
    enterListedBrain({
      brain: {
        host: 'device',
        brainId:
          parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ??
          expect.unreachable('the brain id parses'),
      },
      server: 'http://127.0.0.1:4310',
      name: 'notes',
      folder: '/Users/me/notes',
    });
    expect(hasBrainRuntime()).toBe(false);
  });
});
