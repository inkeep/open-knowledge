import type { FolderSync } from '@inkeep/openknowledge-core/schemas/cc1';
import { afterEach, describe, expect, test } from 'vitest';
import { switchBrainScope } from './brain-scope';
import { getFolderSync, setFolderSync, subscribeFolderSync } from './folder-sync-store';

const PAUSED: FolderSync = {
  kind: 'paused',
  repositories: [{ path: '', lockedBranch: 'main', checkedOutBranch: 'feature' }],
  pauses: [{ kind: 'mismatch', path: '', lockedBranch: 'main', checkedOutBranch: 'feature' }],
  action: 'switch',
};

afterEach(() => {
  setFolderSync(undefined);
});

describe('folder sync store', () => {
  test('a server that sends no folderSync leaves nothing to show', () => {
    expect(getFolderSync()).toBeNull();
  });

  test('a new state notifies once, and the same state sent again does not', () => {
    let notified = 0;
    const stop = subscribeFolderSync(() => {
      notified += 1;
    });
    setFolderSync(PAUSED);
    setFolderSync(structuredClone(PAUSED));
    stop();
    expect(getFolderSync()).toEqual(PAUSED);
    expect(notified).toBe(1);
  });

  test('switching to another brain forgets the state', () => {
    setFolderSync(PAUSED);
    switchBrainScope({ brainPath: '/p/other' });
    expect(getFolderSync()).toBeNull();
  });
});
