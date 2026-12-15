import { afterEach, describe, expect, test, vi } from 'vitest';
import { hasEarlierVersionContent } from './use-earlier-version';

type FolderState = 'free' | 'exists-empty' | 'exists-nonempty';

function stubFolders(read: (path: string) => Promise<FolderState>): void {
  vi.stubGlobal('okDesktop', {
    platform: 'darwin',
    config: { homeDirectory: '/Users/synthetic' },
    fs: { folderState: read },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('hasEarlierVersionContent', () => {
  test('earlier content found in any one folder counts', async () => {
    stubFolders(async (path) => (path.endsWith('-cloud') ? 'exists-nonempty' : 'free'));

    await expect(hasEarlierVersionContent()).resolves.toBe(true);
  });

  test('every folder read as free or empty means no earlier version', async () => {
    stubFolders(async (path) => (path.endsWith('-beta') ? 'exists-empty' : 'free'));

    await expect(hasEarlierVersionContent()).resolves.toBe(false);
  });
});
