import { act, cleanup, render } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

type ProviderHandler = () => void;

interface FakeProvider {
  synced: boolean;
  emitSynced(): void;
  dropConnection(): void;
}

let provider: FakeProvider | null = null;
let onResync: (() => void) | null = null;

vi.doMock('@hocuspocus/provider', () => {
  class FakeHocuspocusProvider {
    private readonly handlers = new Map<string, ProviderHandler[]>();
    synced = false;
    awareness = {
      getStates: () => new Map(),
      on: () => {},
      off: () => {},
    };

    constructor() {
      provider = this;
    }

    on(event: string, handler: ProviderHandler) {
      const handlers = this.handlers.get(event) ?? [];
      handlers.push(handler);
      this.handlers.set(event, handlers);
    }

    emitSynced() {
      this.synced = true;
      for (const handler of this.handlers.get('synced') ?? []) handler();
    }

    dropConnection() {
      this.synced = false;
    }

    connect = async () => {};
    disconnect = () => {};
    destroy() {}
  }

  return { HocuspocusProvider: FakeHocuspocusProvider };
});

vi.doMock('@/lib/managed-collaboration-provider', async () => {
  const { HocuspocusProvider } = await import('@hocuspocus/provider');
  return {
    createCollaborationProvider: () => new HocuspocusProvider({ name: '__system__' }),
    manageCollaborationProvider: () => {},
  };
});

vi.doMock('@/lib/brain-capabilities', () => ({
  getBrowserBrainPrincipal: () => null,
  getControlPlane: () => ({ kind: 'local' }),
}));
vi.doMock('@/lib/brain-session-ended', () => ({
  reportBrainAccountChanged: () => {},
  registerBrainSessionRestore: () => () => {},
}));
vi.doMock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    collabUrl: 'ws://localhost:1/collab',
    collaborationSession: { attach: () => {}, detach: () => {} },
    setSystemProvider: () => {},
    updateServerInstanceId: () => {},
    observeDiskAck: () => {},
    refreshServerInfo: async () => {},
  }),
}));
vi.doMock('@/lib/config-validation-events', () => ({
  emitConfigValidationRejected: () => {},
}));
vi.doMock('@/lib/documents-events', () => ({
  emitDocPersisted: () => {},
  emitDocumentsChanged: () => onResync?.(),
  subscribeToDocumentsChanged: () => () => {},
}));

const { SystemDocSubscriber } = await import('./SystemDocSubscriber');
const { createFreshness, BRAIN_CHANGES, stampFetch } = await import('@/lib/return-refresh');

function fetchedNow() {
  return createFreshness(BRAIN_CHANGES, stampFetch());
}

afterEach(() => {
  cleanup();
  provider = null;
  onResync = null;
});

test('views count as current only while the system channel stays synced since they loaded', () => {
  const view = render(<SystemDocSubscriber />);
  expect(stampFetch().connection).toBeNull();

  act(() => provider?.emitSynced());
  const firstConnection = fetchedNow();
  expect(firstConnection.isDue()).toBe(false);

  act(() => provider?.dropConnection());
  expect(firstConnection.isDue()).toBe(false);

  act(() => provider?.emitSynced());
  expect(firstConnection.isDue()).toBe(true);
  expect(fetchedNow().isDue()).toBe(false);

  view.unmount();
  expect(firstConnection.isDue()).toBe(true);
});

test('a refetch started by the resync is already current for the new connection', () => {
  render(<SystemDocSubscriber />);
  const loadedAtResync: ReturnType<typeof fetchedNow>[] = [];
  onResync = () => loadedAtResync.push(fetchedNow());

  act(() => provider?.emitSynced());
  act(() => provider?.dropConnection());
  act(() => provider?.emitSynced());

  expect(loadedAtResync).toHaveLength(2);
  expect(loadedAtResync[1]?.isDue()).toBe(false);
  expect(loadedAtResync[0]?.isDue()).toBe(true);
});
