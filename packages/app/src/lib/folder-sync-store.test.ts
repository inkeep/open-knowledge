import type { KnownFolderSync } from '@inkeep/openknowledge-core/schemas/cc1';
import { afterEach, describe, expect, test } from 'vitest';
import { switchBrainScope } from './brain-scope';
import { getFolderSync, setFolderSync, subscribeFolderSync } from './folder-sync-store';

const PAUSED: KnownFolderSync = {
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

  test('a state of a kind this version does not know leaves nothing to show', () => {
    setFolderSync(PAUSED);
    setFolderSync({ kind: 'unknown', raw: { kind: 'stopped', repositories: [] } });
    expect(getFolderSync()).toBeNull();
  });

  test('an unfamiliar pause keeps the folder paused with its repository details', () => {
    const raw = {
      kind: 'sparse-checkout',
      path: 'docs',
      lockedBranch: 'main',
      checkedOutBranch: null,
    };
    setFolderSync({ ...PAUSED, pauses: [{ kind: 'unknown', raw }], action: null });
    expect(getFolderSync()).toEqual({ ...PAUSED, pauses: [raw], action: null });
  });

  test('a pause without repository details invalidates the whole report', () => {
    const raw = { kind: 'sparse-checkout' };
    setFolderSync(PAUSED);
    setFolderSync({
      ...PAUSED,
      pauses: [...PAUSED.pauses, { kind: 'unknown', raw }],
      action: null,
    });
    expect(getFolderSync()).toBeNull();
  });

  test('switching to another brain forgets the state', () => {
    setFolderSync(PAUSED);
    switchBrainScope({ brainPath: '/p/other' });
    expect(getFolderSync()).toBeNull();
  });
});
