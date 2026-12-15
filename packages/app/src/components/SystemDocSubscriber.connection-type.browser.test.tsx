import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

const rig = vi.hoisted(() => ({ token: undefined as string | undefined }));

vi.mock('@/lib/managed-collaboration-provider', () => ({
  createCollaborationProvider: (config: { token?: string }) => {
    rig.token = config.token;
    return {
      synced: false,
      awareness: { getStates: () => new Map(), on: () => {}, off: () => {} },
      on: () => {},
      destroy: () => {},
    };
  },
  manageCollaborationProvider: () => {},
}));
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    collabUrl: 'ws://localhost:1/collab',
    collaborationSession: { attach: () => {}, detach: () => {} },
    setSystemProvider: () => {},
    updateServerInstanceId: () => {},
    observeDiskAck: () => {},
    refreshServerInfo: async () => {},
  }),
}));

const { SystemDocSubscriber } = await import('./SystemDocSubscriber');

afterEach(() => {
  cleanup();
  rig.token = undefined;
});

test('a local window with no signed-in account still names its connection type', () => {
  render(<SystemDocSubscriber />);

  const token = JSON.parse(rig.token ?? '{}');
  expect(token.clientConnectionType).toBe('browser');
  expect(token).not.toHaveProperty('principalId');
});
