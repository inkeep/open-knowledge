import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { browserClientVersionTokenFields } from '@/lib/client-version';
import {
  __resetCollaborationLifecycleForTests,
  getCollaborationLifecycle,
} from '@/lib/collaboration-lifecycle';
import { getCollaborationLiveness } from '@/lib/collaboration-liveness-runtime';
import { CollaborationSession } from '@/lib/collaboration-session';
import { watchBoard } from '@/lib/excalidraw-presence';
import { tracedSocketUrl } from '@/lib/fake-collab-socket.test-helper';
import { acquireLiveDocProvider, disposeLiveDocPool, type LiveDocPoolEntry } from './live-doc-pool';

const TRACED_TAB_SOCKET_URL = tracedSocketUrl('wss://cloud.test/projects/p/collab');

beforeEach(() => {
  __resetCollaborationLifecycleForTests();
});

afterEach(() => {
  disposeLiveDocPool();
  getCollaborationLiveness().setMode(null);
  getCollaborationLifecycle().setHidden(false);
  getCollaborationLifecycle().setEnabled(false);
  __resetCollaborationLifecycleForTests();
  vi.useRealTimers();
});

test('resuming an embedded document requires a fresh sync while retaining its cached text', async () => {
  vi.useFakeTimers();
  const lifecycle = getCollaborationLifecycle();
  lifecycle.setEnabled(true);
  const session = new CollaborationSession('ws://localhost:1/collab', lifecycle);
  const acquired = acquireLiveDocProvider('embedded', session);
  if (!acquired.ok) throw new Error('expected live document');
  const { entry } = acquired;
  entry.ySource.insert(0, 'cached preview');
  entry.provider.emit('synced', { state: true });
  lifecycle.setHidden(true);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(entry.suspended).toBe(true);
  lifecycle.setHidden(false);
  expect(entry.suspended).toBe(false);
  expect(entry.synced).toBe(false);
  expect(entry.ySource.toString()).toBe('cached preview');
  entry.provider.emit('synced', { state: true });
  expect(entry.synced).toBe(true);
  session.dispose();
});

function boardEmbed(): {
  entry: LiveDocPoolEntry;
  awareness: NonNullable<LiveDocPoolEntry['provider']['awareness']>;
  session: CollaborationSession;
  resume: () => void;
} {
  vi.useFakeTimers();
  const lifecycle = getCollaborationLifecycle();
  lifecycle.setEnabled(true);
  const session = new CollaborationSession('ws://localhost:1/collab', lifecycle);
  const acquired = acquireLiveDocProvider('boards/flow.excalidraw', session);
  if (!acquired.ok) throw new Error('expected live document');
  const { entry } = acquired;
  const awareness = entry.provider.awareness;
  if (awareness === null) throw new Error('expected awareness');
  return {
    entry,
    awareness,
    session,
    resume: () => lifecycle.setHidden(false),
  };
}

async function hideUntilSuspended(entry: LiveDocPoolEntry): Promise<void> {
  getCollaborationLifecycle().setHidden(true);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(entry.suspended).toBe(true);
}

test('a page that starts watching a board while its embed connection is suspended is watching once it resumes', async () => {
  const { entry, awareness, session, resume } = boardEmbed();
  await hideUntilSuspended(entry);
  const stopWatching = watchBoard(awareness);

  resume();

  expect(entry.suspended).toBe(false);
  expect(awareness.getLocalState()).toEqual({ watching: true });
  stopWatching();
  session.dispose();
});

test('a page whose last embed of a board closes while its embed connection is suspended is not watching once it resumes', async () => {
  const { entry, awareness, session, resume } = boardEmbed();
  const stopWatching = watchBoard(awareness);
  expect(awareness.getLocalState()).toEqual({ watching: true });
  await hideUntilSuspended(entry);
  stopWatching();

  resume();

  expect(entry.suspended).toBe(false);
  expect(awareness.getLocalState()).toBeNull();
  session.dispose();
});

test('a transport close marks a synced embed unsynced and an unsynced report never claims sync', () => {
  const session = new CollaborationSession('ws://localhost:1/collab', getCollaborationLifecycle());
  const acquired = acquireLiveDocProvider('closed-embed', session);
  if (!acquired.ok) throw new Error('expected live document');
  const { entry } = acquired;
  entry.provider.emit('synced', { state: true });
  expect(entry.synced).toBe(true);
  const onSynced = vi.fn();
  const onResuming = vi.fn();
  entry.subscribe({ onUpdate: () => {}, onSynced, onResuming });
  entry.provider.emit('close', { event: { code: 1006 } });
  expect(entry.synced).toBe(false);
  expect(onResuming).toHaveBeenCalledOnce();
  entry.provider.emit('synced', { state: false });
  expect(entry.synced).toBe(false);
  expect(onSynced).not.toHaveBeenCalled();
  session.dispose();
});

test('an embedded document under the hibernation cadence publishes no presence on the shared tab socket', async () => {
  getCollaborationLiveness().setMode('ping');
  const session = new CollaborationSession(
    'wss://cloud.test/projects/p/collab',
    getCollaborationLifecycle(),
  );
  const acquired = acquireLiveDocProvider('notes/embedded.md', session);
  if (!acquired.ok) throw new Error('expected live document');
  const { provider } = acquired.entry;

  expect(JSON.parse(await provider.getToken())).toEqual({
    ...browserClientVersionTokenFields(),
    collaborationRoleHint: 'live-embed',
  });
  expect(provider.awareness?.getLocalState()).toBeNull();
  expect(provider.configuration.websocketProvider).toBe(session.websocket);
  expect(provider.configuration.websocketProvider.url).toMatch(TRACED_TAB_SOCKET_URL);
  session.dispose();
});

test('an embedded document without the capability keeps the default presence and URL', () => {
  const session = new CollaborationSession(
    'wss://cloud.test/projects/p/collab',
    getCollaborationLifecycle(),
  );
  const acquired = acquireLiveDocProvider('notes/embedded.md', session);
  if (!acquired.ok) throw new Error('expected live document');
  const { provider } = acquired.entry;

  expect(provider.awareness?.getLocalState()).toEqual({});
  expect(provider.configuration.websocketProvider.url).toMatch(TRACED_TAB_SOCKET_URL);
  session.dispose();
});
