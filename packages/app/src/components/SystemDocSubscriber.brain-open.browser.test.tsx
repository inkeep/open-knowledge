import { CC1_CONTRACT_VERSION } from '@inkeep/openknowledge-core/constants/cc1';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { BRAIN_OPEN, getBrainOpenState, setBrainOpenState } from '@/lib/brain-open-store';

const rig = vi.hoisted(() => ({
  onStateless: undefined as ((event: { payload: string }) => void) | undefined,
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
    updateServerInstanceId: () => {},
    observeDiskAck: () => {},
    refreshServerInfo: async () => {},
  }),
}));

const { SystemDocSubscriber } = await import('./SystemDocSubscriber');

const CHECKING = { phase: 'checking', done: 3, total: 10 } as const;

const send = (payload: object) =>
  act(() =>
    rig.onStateless?.({ payload: JSON.stringify({ v: CC1_CONTRACT_VERSION, ...payload }) }),
  );
const serverInfo = (brainOpen?: object) =>
  send({
    ch: 'server-info',
    seq: 0,
    serverInstanceId: 'instance-1',
    ...(brainOpen === undefined ? {} : { projectOpen: brainOpen }),
  });
const brainOpen = (phase: object) => send({ ch: 'project-open', seq: 1, ...phase });

afterEach(() => {
  cleanup();
  setBrainOpenState(BRAIN_OPEN);
  rig.onStateless = undefined;
  vi.restoreAllMocks();
});

test('the opening phase from server-info and brain-open messages reaches the store', () => {
  render(<SystemDocSubscriber />);

  serverInfo(CHECKING);
  expect(getBrainOpenState()).toEqual(CHECKING);

  brainOpen({ phase: 'checking', done: 9, total: 10 });
  expect(getBrainOpenState()).toEqual({ phase: 'checking', done: 9, total: 10 });

  brainOpen({ phase: 'open' });
  expect(getBrainOpenState()).toBe(BRAIN_OPEN);

  serverInfo(CHECKING);
  serverInfo();
  expect(getBrainOpenState()).toBe(BRAIN_OPEN);
});

test('a phase the app cannot read leaves the brain editable and is reported, on either message', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  render(<SystemDocSubscriber />);

  serverInfo(CHECKING);
  brainOpen({ phase: 'later' });
  expect(getBrainOpenState()).toBe(BRAIN_OPEN);

  serverInfo(CHECKING);
  serverInfo({ phase: 'later' });
  expect(getBrainOpenState()).toBe(BRAIN_OPEN);

  expect(warn).toHaveBeenCalledTimes(2);
});
