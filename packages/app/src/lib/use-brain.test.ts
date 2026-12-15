import {
  loneFileDigest,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { afterEach, describe, expect, test } from 'vitest';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { enterBrain, enterLoneFile, switchBrainScope } from './brain-scope';
import { resolveSyncBrain } from './use-brain';

const LONE_FILE_DIGEST = await loneFileDigest('/Users/andrew/notes.md');

const BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

function desktopPage(platform: 'darwin' | 'win32' | 'linux'): Window {
  return { okDesktop: { platform } } as unknown as Window;
}

function enterLocalBrain(folder: string | null): void {
  enterListedBrain({
    brain: { host: 'device', brainId: issued(parseDeviceBrainId(BRAIN_ID)) },
    server: 'http://127.0.0.1:52011',
    name: 'repo',
    folder,
  });
}

afterEach(() => {
  switchBrainScope({ brainPath: null });
});

describe('resolveSyncBrain', () => {
  test('no window (SSR): returns null', () => {
    enterLocalBrain('/Users/andrew/repo');
    expect(resolveSyncBrain(undefined)).toBeNull();
  });

  test('no okDesktop bridge: returns null', () => {
    enterLocalBrain('/Users/andrew/repo');
    const windowLike = {} as Window;
    expect(resolveSyncBrain(windowLike)).toBeNull();
  });

  test('Electron macOS: forward-slash separator + brainPath pass-through', () => {
    enterLocalBrain('/Users/andrew/repo');
    expect(resolveSyncBrain(desktopPage('darwin'))).toEqual({
      contentDir: '/Users/andrew/repo',
      pathSeparator: '/',
    });
  });

  test('Electron Windows: backslash separator', () => {
    enterLocalBrain('C:\\repo');
    expect(resolveSyncBrain(desktopPage('win32'))).toEqual({
      contentDir: 'C:\\repo',
      pathSeparator: '\\',
    });
  });

  test('Electron Linux: forward-slash separator', () => {
    enterLocalBrain('/home/u/repo');
    expect(resolveSyncBrain(desktopPage('linux'))).toEqual({
      contentDir: '/home/u/repo',
      pathSeparator: '/',
    });
  });

  test('cloud brain window: no contentDir', () => {
    enterBrain({
      brain: {
        host: 'cloud',
        account: { server: issued(parseCloudServer('https://ok.example.com')), accountId: 'a-1' },
        workspaceId: 'w-1',
        brainId: issued(parseCloudBrainId(BRAIN_ID)),
      },
      name: 'Cloud project',
    });
    expect(resolveSyncBrain(desktopPage('darwin'))).toBeNull();
  });

  test('empty brainPath on a local window: no contentDir', () => {
    enterLocalBrain(null);
    expect(resolveSyncBrain(desktopPage('darwin'))).toBeNull();
  });

  test('a window showing no brain has no contentDir', () => {
    expect(resolveSyncBrain(desktopPage('darwin'))).toBeNull();
  });

  test("a lone-file window's contentDir is the folder holding its file, from the first render", () => {
    enterLoneFile(
      {
        origin: 'http://127.0.0.1:52012',
        documentName: 'notes',
        fileName: 'notes.md',
        path: '/Users/andrew/notes.md',
      },
      LONE_FILE_DIGEST,
    );
    expect(resolveSyncBrain(desktopPage('darwin'))).toEqual({
      contentDir: '/Users/andrew',
      pathSeparator: '/',
    });
  });
});

describe('useBrain module surface', () => {
  test('exports resolveSyncBrain', async () => {
    const mod = await import('./use-brain');
    expect(typeof mod.resolveSyncBrain).toBe('function');
    expect(typeof mod.useBrain).toBe('function');
  });
});
