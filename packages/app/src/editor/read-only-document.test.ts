import { afterEach, describe, expect, test, vi } from 'vitest';
import { WebSocket } from 'ws';
import * as Y from 'yjs';
import { getCollaborationLifecycle } from '@/lib/collaboration-lifecycle';
import { CollaborationSession } from '@/lib/collaboration-session';
import { ProviderPool } from './provider-pool';
import {
  isReadOnlyDocumentProvider,
  isReceivingReadOnlyDocumentUpdate,
} from './read-only-document';

const source = {
  documentPath: 'private/shared',
  docExt: '.md',
  collaborationUrl: 'ws://localhost:1/collab',
  principal: {
    id: 'guest',
    displayName: 'Guest',
    displayEmail: '',
    display_name: 'Guest',
    display_email: '',
    createdAt: '2026-01-01T00:00:00.000Z',
    source: 'authenticated' as const,
  },
  onRejected: vi.fn(),
  onDisconnected: vi.fn(),
  onRenameRedirect: vi.fn(),
};
const resources: Array<() => void> = [];
afterEach(() => {
  for (const dispose of resources.splice(0).reverse()) dispose();
});

describe('read-only document binding', () => {
  test('admits only its authorized file and starts empty without persistence', async () => {
    const session = new CollaborationSession(
      'ws://localhost:1/collab',
      getCollaborationLifecycle(),
      { websocket: { WebSocketPolyfill: WebSocket } },
    );
    resources.push(() => session.dispose());
    const connect = vi.spyOn(session.websocket, 'connect').mockResolvedValue();
    const persistenceFactory = vi.fn();
    const pool = new ProviderPool(1, {
      session,
      readOnlyDocument: source,
      persistenceFactory,
    });
    resources.push(() => pool.dispose());
    expect(pool.open('private/unshared')).toBeNull();
    expect(pool.open('__system__')).toBeNull();
    expect(pool.open(source.documentPath, true)).toBeNull();
    const entry = pool.open(source.documentPath);
    if (entry === null) throw new Error('Expected authorized file binding');
    expect(isReadOnlyDocumentProvider(entry.provider)).toBe(true);
    expect(entry.provider.document.getText('source').toString()).toBe('');
    expect(entry.persistence).toBeNull();
    expect(entry.provider.synced).toBe(false);
    session.attach(entry.provider);
    await Promise.resolve();
    expect(connect).toHaveBeenCalledOnce();
    expect(persistenceFactory).not.toHaveBeenCalled();
    expect(pool.entries.size).toBe(1);
  });
  test('trusts only remote updates from the bound provider during observer delivery', () => {
    const session = new CollaborationSession(
      'ws://localhost:1/collab',
      getCollaborationLifecycle(),
      { websocket: { WebSocketPolyfill: WebSocket } },
    );
    vi.spyOn(session.websocket, 'connect').mockResolvedValue();
    resources.push(() => session.dispose());
    const pool = new ProviderPool(1, { session, readOnlyDocument: source });
    resources.push(() => pool.dispose());
    const entry = pool.open(source.documentPath);
    if (entry === null) throw new Error('Expected authorized file binding');
    const received: boolean[] = [];
    entry.provider.document
      .getText('source')
      .observe(() => received.push(isReceivingReadOnlyDocumentUpdate(entry.provider)));
    const remote = new Y.Doc();
    resources.push(() => remote.destroy());
    remote.getText('source').insert(0, 'Live update');
    Y.applyUpdate(entry.provider.document, Y.encodeStateAsUpdate(remote), entry.provider);
    expect(received).toEqual([true]);
    expect(isReceivingReadOnlyDocumentUpdate(entry.provider)).toBe(false);
    entry.provider.document.getText('source').insert(0, 'local');
    expect(received).toEqual([true, false]);
  });
});

test('read-only live subscriptions rejoin after hibernation but detach on permanent refusal', async () => {
  vi.useFakeTimers();
  const session = new CollaborationSession('ws://localhost:1/collab', getCollaborationLifecycle(), {
    websocket: { WebSocketPolyfill: WebSocket },
  });
  vi.spyOn(session.websocket, 'connect').mockResolvedValue();
  const onRejected = vi.fn();
  const pool = new ProviderPool(1, {
    session,
    readOnlyDocument: { ...source, onRejected },
  });
  try {
    const entry = pool.open(source.documentPath);
    if (entry === null) throw new Error('Expected authorized file binding');
    session.attach(entry.provider);
    await Promise.resolve();
    const address = entry.provider.effectiveName;
    entry.provider.permissionDeniedHandler('temporarily-unavailable');
    expect(onRejected).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(250);
    expect(entry.provider.isAttached).toBe(true);
    expect(entry.provider.effectiveName).not.toBe(address);
    entry.provider.permissionDeniedHandler('doc-deleted');
    expect(onRejected).toHaveBeenCalledExactlyOnceWith('doc-deleted');
    expect(entry.provider.isAttached).toBe(false);
  } finally {
    pool.dispose();
    session.dispose();
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
});

test('a renamed read-only subscription redirects without granting a second subscription', async () => {
  const session = new CollaborationSession('ws://localhost:1/collab', getCollaborationLifecycle(), {
    websocket: { WebSocketPolyfill: WebSocket },
  });
  vi.spyOn(session.websocket, 'connect').mockResolvedValue();
  resources.push(() => session.dispose());
  const onRenameRedirect = vi.fn();
  const onRejected = vi.fn();
  const pool = new ProviderPool(1, {
    session,
    readOnlyDocument: { ...source, onRenameRedirect, onRejected },
  });
  resources.push(() => pool.dispose());
  const entry = pool.open(source.documentPath);
  if (entry === null) throw new Error('Expected authorized file binding');
  session.attach(entry.provider);
  await Promise.resolve();
  expect(entry.provider.isAttached).toBe(true);
  entry.provider.permissionDeniedHandler('rename-redirect');
  expect(onRejected).not.toHaveBeenCalled();
  expect(entry.provider.isAttached).toBe(true);
  entry.provider.permissionDeniedHandler('rename-redirect:renamed:shared');
  expect(onRenameRedirect).toHaveBeenCalledWith('renamed:shared');
  expect(entry.provider.isAttached).toBe(false);
  expect(onRejected).not.toHaveBeenCalled();
  expect(pool.open('renamed:shared')).toBeNull();
  entry.provider.permissionDeniedHandler('rename-redirect:');
  expect(onRejected).not.toHaveBeenCalled();
});

test.each([
  ['client-outdated', 'client-outdated'],
  ['resident-limit', 'resident-limit'],
  ['document-open-too-large', 'document-open-too-large'],
  ['unrecognized-rejection', 'unknown-rejection'],
  ['server-instance-mismatch', 'server-instance-mismatch'],
  ['doc-lineage-mismatch', 'doc-lineage-mismatch'],
  ['project-open-failed', 'project-open-failed'],
  ['principal_mismatch', 'principal_mismatch'],
  ['doc-deleted', 'doc-deleted'],
  ['document-not-text', 'document-not-text'],
  ['edit-access-required', 'edit-access-required'],
] as const)(
  'read-only subscription stops on %s without waiting for a socket close',
  async (reason, rejection) => {
    const session = new CollaborationSession(
      'ws://localhost:1/collab',
      getCollaborationLifecycle(),
      {
        websocket: { WebSocketPolyfill: WebSocket },
      },
    );
    vi.spyOn(session.websocket, 'connect').mockResolvedValue();
    resources.push(() => session.dispose());
    const onRejected = vi.fn();
    const pool = new ProviderPool(1, {
      session,
      readOnlyDocument: { ...source, onRejected },
    });
    resources.push(() => pool.dispose());
    const entry = pool.open(source.documentPath);
    if (entry === null) throw new Error('Expected authorized file binding');
    session.attach(entry.provider);
    await Promise.resolve();
    expect(entry.provider.isAttached).toBe(true);
    entry.provider.permissionDeniedHandler(reason);
    expect(entry.provider.isAttached).toBe(false);
    expect(onRejected).toHaveBeenCalledExactlyOnceWith(rejection);
  },
);

test('a serialized permission denial detaches and asks the stable file admission arbiter', async () => {
  const session = new CollaborationSession('ws://localhost:1/collab', getCollaborationLifecycle(), {
    websocket: { WebSocketPolyfill: WebSocket },
  });
  vi.spyOn(session.websocket, 'connect').mockResolvedValue();
  resources.push(() => session.dispose());
  const onRejected = vi.fn();
  const pool = new ProviderPool(1, {
    session,
    readOnlyDocument: { ...source, onRejected },
  });
  resources.push(() => pool.dispose());
  const entry = pool.open(source.documentPath);
  if (entry === null) throw new Error('Expected authorized file binding');
  session.attach(entry.provider);
  await Promise.resolve();
  expect(entry.provider.isAttached).toBe(true);
  entry.provider.permissionDeniedHandler('permission-denied');
  expect(entry.provider.isAttached).toBe(false);
  expect(onRejected).toHaveBeenCalledExactlyOnceWith('permission-denied');
});
