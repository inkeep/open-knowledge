import { CC1_CONTRACT_VERSION } from '@inkeep/openknowledge-core/constants/cc1';
import type { FolderSync } from '@inkeep/openknowledge-core/schemas/cc1';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { getFolderSync, setFolderSync } from '@/lib/folder-sync-store';

const rig = vi.hoisted(() => ({
  onStateless: undefined as ((event: { payload: string }) => void) | undefined,
  updateServerInstanceId: vi.fn<(id: string | null) => void>(),
  refreshServerInfo: vi.fn(async () => {}),
}));

vi.mock('@/lib/managed-collaboration-provider', () => ({
  createCollaborationProvider: (config: { onStateless: (event: { payload: string }) => void }) => {
    rig.onStateless = config.onStateless;
    return {
      synced: false,
      awareness: { getStates: () => new Map(), on: () => {}, off: () => {} },
      on: () => {},
      destroy: () => {},
    };
  },
  manageCollaborationProvider: () => {},
}));
vi.mock('@/lib/brain-admission', () => ({ recheckBrainAccess: async () => {} }));
vi.mock('@/lib/brain-session-ended', () => ({
  reportBrainAccountChanged: () => {},
  registerBrainSessionRestore: () => () => {},
}));
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    collabUrl: 'ws://localhost:1/collab',
    collaborationSession: { attach: () => {}, detach: () => {} },
    setSystemProvider: () => {},
    updateServerInstanceId: rig.updateServerInstanceId,
    observeDiskAck: () => {},
    refreshServerInfo: rig.refreshServerInfo,
  }),
}));

const { SystemDocSubscriber } = await import('./SystemDocSubscriber');

const PAUSED: FolderSync = {
  kind: 'paused',
  repositories: [{ path: '', lockedBranch: 'main', checkedOutBranch: 'feature' }],
  pauses: [{ kind: 'mismatch', path: '', lockedBranch: 'main', checkedOutBranch: 'feature' }],
  action: 'switch',
};
const SWITCHED: FolderSync = {
  kind: 'syncing',
  repositories: [{ path: '', lockedBranch: 'feature', checkedOutBranch: 'feature' }],
};

const serverInfo = (folderSync: FolderSync, currentBranch: string) =>
  act(() =>
    rig.onStateless?.({
      payload: JSON.stringify({
        v: CC1_CONTRACT_VERSION,
        ch: 'server-info',
        seq: 0,
        serverInstanceId: 'instance-1',
        currentBranch,
        folderSync,
      }),
    }),
  );

afterEach(() => {
  cleanup();
  setFolderSync(undefined);
  rig.onStateless = undefined;
  rig.updateServerInstanceId.mockReset();
  rig.refreshServerInfo.mockClear();
});

test('a pause and a switch reach the folder sync store without a reload or an editor recycle', () => {
  const address = window.location.href;
  render(<SystemDocSubscriber />);

  serverInfo(PAUSED, 'main');
  expect(getFolderSync()).toEqual(PAUSED);

  serverInfo(SWITCHED, 'feature');
  expect(getFolderSync()).toEqual(SWITCHED);

  expect(rig.updateServerInstanceId.mock.calls).toEqual([['instance-1'], ['instance-1']]);
  expect(rig.refreshServerInfo).not.toHaveBeenCalled();
  expect(window.location.href).toBe(address);
});
