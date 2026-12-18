import type { HocuspocusProvider } from '@hocuspocus/provider';
import { act, render } from '@testing-library/react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { CollaborationLifecycle } from '@/lib/collaboration-lifecycle';
import { CollaborationSession } from '@/lib/collaboration-session';
import { subscribeToDocumentsChanged } from '@/lib/documents-events';
import { BRAIN_CHANGES, createFreshness, stampFetch } from '@/lib/return-refresh';
import { SystemDocSubscriber } from './SystemDocSubscriber';

const context = vi.hoisted(() => ({
  url: 'ws://localhost:1/collab',
  session: null as CollaborationSession | null,
  provider: null as HocuspocusProvider | null,
  refreshServerInfo: async () => {},
  setSystemProvider: (provider: HocuspocusProvider | null) => {
    context.provider = provider;
  },
}));

vi.mock('@/editor/DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
  useDocumentContext: () => ({
    collabUrl: context.url,
    collaborationSession: context.session,
    refreshServerInfo: context.refreshServerInfo,
    setSystemProvider: context.setSystemProvider,
  }),
}));

function mountSubscriber() {
  const session = new CollaborationSession(context.url, new CollaborationLifecycle());
  context.session = session;
  vi.spyOn(session.websocket, 'connect').mockResolvedValue(undefined);
  const mounted = render(<SystemDocSubscriber />);
  onTestFinished(() => {
    mounted.unmount();
    session.dispose();
    context.session = null;
  });
  const provider = context.provider ?? expect.unreachable('the system provider was not published');
  return {
    unmount: mounted.unmount,
    sync: () =>
      act(() => {
        provider.synced = true;
      }),
    disconnect: () =>
      act(() => {
        provider.onClose();
        provider.forwardDisconnect({ event: new CloseEvent('close', { code: 1006 }) });
      }),
  };
}

function fetchedNow() {
  return createFreshness(BRAIN_CHANGES, stampFetch());
}

test('views count as current only while the system channel stays synced since they loaded', () => {
  const view = mountSubscriber();
  expect(stampFetch().connection).toBeNull();

  view.sync();
  expect(stampFetch().connection).not.toBeNull();
  const firstConnection = fetchedNow();
  expect(firstConnection.isDue()).toBe(false);

  view.disconnect();
  expect(stampFetch().connection).toBeNull();
  expect(firstConnection.isDue()).toBe(false);

  view.sync();
  expect(firstConnection.isDue()).toBe(true);
  expect(fetchedNow().isDue()).toBe(false);

  view.unmount();
  expect(stampFetch().connection).toBeNull();
  expect(firstConnection.isDue()).toBe(true);
});

test('a refetch started by the resync is already current for the new connection', () => {
  const view = mountSubscriber();
  const loadedAtResync: ReturnType<typeof fetchedNow>[] = [];
  onTestFinished(subscribeToDocumentsChanged(() => loadedAtResync.push(fetchedNow())));

  view.sync();
  view.disconnect();
  view.sync();

  expect(loadedAtResync.map((freshness) => freshness.isDue())).toEqual([true, false]);
});
