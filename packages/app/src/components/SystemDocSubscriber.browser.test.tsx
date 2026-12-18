import { type HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { DerivedViewChannelSchema } from '@inkeep/openknowledge-core';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { bindPendingBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { CollaborationLifecycle } from '@/lib/collaboration-lifecycle';
import { CollaborationSession } from '@/lib/collaboration-session';
import { subscribeToDocumentsChanged } from '@/lib/documents-events';

function bindAccount() {
  setBrowserBrainId('p1');
  expect(
    bindPendingBrainPrincipal({
      id: 'account-a',
      display_name: 'A',
      display_email: '',
      displayName: 'A',
      displayEmail: '',
      source: 'authenticated',
      createdAt: '2026-11-24T00:00:00.000Z',
    }),
  ).toBe(true);
}
let restoreSession: (() => void) | null = null;
let providerConfig: {
  token?: string;
  onAuthenticationFailed?: (event: { reason: string }) => void;
} | null = null;
const reportAccountChanged = vi.fn();
let collaborationSession: CollaborationSession;
let provider: HocuspocusProvider | null = null;
const emittedChannels: string[][] = [];
const setSystemProvider = vi.fn();

vi.doMock('@/lib/brain-session-ended', () => ({
  reportBrainAccountChanged: reportAccountChanged,
  registerBrainSessionRestore: (callback: () => void) => {
    restoreSession = callback;
    return () => {
      restoreSession = null;
    };
  },
}));

vi.doMock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    collabUrl: 'ws://localhost:1/collab',
    collaborationSession,
    setSystemProvider,
    updateServerInstanceId: () => {},
    observeDiskAck: () => {},
    refreshServerInfo: async () => {},
  }),
}));

const { SystemDocSubscriber } = await import('./SystemDocSubscriber');

beforeEach(() => {
  onTestFinished(subscribeToDocumentsChanged((channels) => emittedChannels.push([...channels])));
  vi.spyOn(HocuspocusProviderWebsocket.prototype, 'connect').mockResolvedValue(undefined);
  collaborationSession = new CollaborationSession(
    'ws://localhost:1/collab',
    new CollaborationLifecycle(),
  );
  const createProvider = collaborationSession.createProvider.bind(collaborationSession);
  vi.spyOn(collaborationSession, 'createProvider').mockImplementation((configuration) => {
    providerConfig = configuration as NonNullable<typeof providerConfig>;
    provider = createProvider(configuration);
    return provider;
  });
});

afterEach(() => {
  cleanup();
  collaborationSession.dispose();
  vi.restoreAllMocks();
  emittedChannels.length = 0;
  provider = null;
  setSystemProvider.mockClear();
  setBrowserBrainId(null);
  providerConfig = null;
  reportAccountChanged.mockClear();
});

test('every system sync refreshes every derived view', () => {
  render(<SystemDocSubscriber />);
  expect(provider).not.toBeNull();

  act(() => {
    if (!provider) throw new Error('system provider missing');
    provider.synced = true;
    provider.synced = false;
    provider.synced = true;
  });

  const everyChannel = [...DerivedViewChannelSchema.options];
  expect(emittedChannels).toEqual([everyChannel, everyChannel]);
});

test('cloud system channel binds the account without an ephemeral server claim', () => {
  bindAccount();
  render(<SystemDocSubscriber />);
  const token = JSON.parse(providerConfig?.token ?? '{}');
  expect(token.principalId).toBe('account-a');
  expect(token).not.toHaveProperty('expectedServerInstanceId');
  expect(token).not.toHaveProperty('expectedDocLineageEpoch');
});

test('system channel resumes the original identity without detaching a sibling subscription', async () => {
  bindAccount();
  const siblingDocument = new Y.Doc();
  const sibling = collaborationSession.createProvider({
    name: 'Sibling.md',
    document: siblingDocument,
  });
  try {
    render(<SystemDocSubscriber />);
    await act(async () => {});
    const systemProvider = provider;
    if (!systemProvider) throw new Error('system provider missing');
    expect(systemProvider.isAttached).toBe(true);
    expect(sibling.isAttached).toBe(true);
    const attach = vi.spyOn(collaborationSession, 'attach');
    const detach = vi.spyOn(collaborationSession, 'detach');

    act(() => providerConfig?.onAuthenticationFailed?.({ reason: 'principal_mismatch' }));

    expect(detach).toHaveBeenCalledExactlyOnceWith(systemProvider);
    expect(systemProvider.isAttached).toBe(false);
    expect(sibling.isAttached).toBe(true);
    expect(reportAccountChanged).toHaveBeenCalledOnce();
    act(() => restoreSession?.());
    act(() => restoreSession?.());
    expect(attach).toHaveBeenCalledExactlyOnceWith(systemProvider);
    expect(systemProvider.isAttached).toBe(true);
    expect(sibling.isAttached).toBe(true);
    expect(JSON.parse(providerConfig?.token ?? '{}').principalId).toBe('account-a');
  } finally {
    sibling.destroy();
    siblingDocument.destroy();
  }
});

test('a burst of server change signals refreshes derived views once per interval, not once per signal', async () => {
  const { DERIVED_VIEW_SIGNAL_INTERVAL_MS } = await import('@/lib/derived-view-signal-throttle');
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  try {
    render(<SystemDocSubscriber />);
    const onStateless = (providerConfig as { onStateless?: (event: { payload: string }) => void })
      .onStateless;
    if (!onStateless) throw new Error('system provider has no stateless handler');

    for (let seq = 1; seq <= 20; seq += 1) {
      act(() => {
        onStateless({ payload: JSON.stringify({ v: 1, ch: 'files', seq }) });
        onStateless({ payload: JSON.stringify({ v: 1, ch: 'comments', seq }) });
        vi.advanceTimersByTime(100);
      });
    }
    act(() => {
      vi.advanceTimersByTime(DERIVED_VIEW_SIGNAL_INTERVAL_MS);
    });

    const files = emittedChannels.filter((channels) => channels.includes('files'));
    const comments = emittedChannels.filter((channels) => channels.includes('comments'));
    expect(files).toHaveLength(2);
    expect(comments).toHaveLength(2);
  } finally {
    vi.useRealTimers();
  }
});

test('an agent reply raises a desktop banner only while the window is unfocused', () => {
  const show = vi.fn(async () => {});
  vi.stubGlobal('okDesktop', { notifications: { show, withdraw: async () => {} } });
  const hasFocus = vi.spyOn(document, 'hasFocus');
  try {
    render(<SystemDocSubscriber />);
    const onStateless = (providerConfig as { onStateless?: (event: { payload: string }) => void })
      .onStateless;
    if (!onStateless) throw new Error('system provider has no stateless handler');
    const reply = (seq: number) =>
      JSON.stringify({
        v: 1,
        ch: 'agent-reply',
        seq,
        threadId: 'thread-7',
        title: 'q3',
        agentName: "Sam's agent",
      });

    hasFocus.mockReturnValue(true);
    onStateless({ payload: reply(1) });
    hasFocus.mockReturnValue(false);
    onStateless({ payload: reply(2) });

    expect(show.mock.calls).toEqual([
      [
        {
          subject: 'agent-reply:thread-7',
          content: {
            kind: 'agent-reply',
            agentName: "Sam's agent",
            title: 'q3',
            thread: 'thread-7',
          },
        },
      ],
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});
