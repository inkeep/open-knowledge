import { CC1_CONTRACT_VERSION } from '@inkeep/openknowledge-core/constants/cc1';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

const rig = vi.hoisted(() => ({
  recheck: vi.fn(async () => {}),
  handlers: new Map<string, (() => void)[]>(),
  onStateless: undefined as ((event: { payload: string }) => void) | undefined,
}));

vi.mock('@/lib/managed-collaboration-provider', () => ({
  createCollaborationProvider: (config: { onStateless: (event: { payload: string }) => void }) => {
    rig.onStateless = config.onStateless;
    return {
      synced: false,
      awareness: { getStates: () => new Map(), on: () => {}, off: () => {} },
      on: (event: string, handler: () => void) => {
        rig.handlers.set(event, [...(rig.handlers.get(event) ?? []), handler]);
      },
      destroy: () => {},
    };
  },
  manageCollaborationProvider: () => {},
}));
vi.mock('@/lib/brain-admission', () => ({ recheckBrainAccess: rig.recheck }));
vi.mock('@/lib/brain-session-ended', () => ({
  reportBrainAccountChanged: () => {},
  registerBrainSessionRestore: () => () => {},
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

const sync = () =>
  act(() => {
    for (const handler of rig.handlers.get('synced') ?? []) handler();
  });
const broadcast = (ch: string) =>
  act(() =>
    rig.onStateless?.({ payload: JSON.stringify({ v: CC1_CONTRACT_VERSION, ch, seq: 1 }) }),
  );

afterEach(() => {
  cleanup();
  rig.recheck.mockClear();
  rig.handlers.clear();
  rig.onStateless = undefined;
});

test('the first system sync rechecks brain access only if the entry check has gone stale', () => {
  render(<SystemDocSubscriber />);
  sync();
  expect(rig.recheck.mock.calls).toEqual([['passive']]);
});

test('a resync after a reconnect rechecks brain access', () => {
  render(<SystemDocSubscriber />);
  sync();
  sync();
  expect(rig.recheck.mock.calls).toEqual([['passive'], ['immediate']]);
});

test('a brain authorization broadcast rechecks brain access and other broadcasts do not', () => {
  render(<SystemDocSubscriber />);
  sync();
  rig.recheck.mockClear();
  broadcast('files');
  expect(rig.recheck).not.toHaveBeenCalled();
  broadcast('project-authorization');
  expect(rig.recheck.mock.calls).toEqual([['authorization-changed']]);
});
