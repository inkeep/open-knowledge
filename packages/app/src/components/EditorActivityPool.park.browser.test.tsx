import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { act, cleanup, waitFor } from '@testing-library/react';
import { StrictMode, useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import type { PoolEntrySnapshot } from '@/editor/DocumentContext';
import { invalidateSyncPromise } from '@/editor/sync-promise';
import { ConflictsProvider } from '@/hooks/use-conflicts';
import { createActivityParks, useActivityPark } from '@/lib/activity-park';

import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { EditorActivityPool } from './EditorActivityPool';
import { PageListProvider } from './PageListContext';
import { PropertyProvider } from './PropertyContext';

interface Body {
  documentPath: string;
}

interface ParkEvent {
  documentPath: string;
  kind: 'park' | 'reclaim';
}

const poolEntries = vi.hoisted((): PoolEntrySnapshot[] => []);
const shownBodies = new Map<string, Body>();
const parkEvents: ParkEvent[] = [];
const bodies = createActivityParks<string, Body>({ capacity: 4, dispose: () => {} });

function ParkedBody({ provider }: { provider: HocuspocusProvider }) {
  const documentPath = provider.configuration.name;
  const park = useActivityPark(bodies);
  useEffect(() => {
    const reclaimed = park?.reclaim(documentPath);
    if (reclaimed) parkEvents.push({ documentPath, kind: 'reclaim' });
    const body = reclaimed ?? { documentPath };
    shownBodies.set(documentPath, body);
    return () => {
      if (!park) return;
      park.park(documentPath, body);
      parkEvents.push({ documentPath, kind: 'park' });
    };
  }, [park, documentPath]);
  return <div data-testid="tiptap-editor" />;
}

vi.mock('@/editor/DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
  useDocumentContext: () => ({
    poolEntries,
    providerPool: null,
    serverRestartRecovery: { kind: 'idle' },
  }),
}));

vi.mock('@/editor/TiptapEditor', () => ({ TiptapEditor: ParkedBody }));

function makeEntry(documentPath: string, lastAccessedAt: number): PoolEntrySnapshot {
  const document = new Y.Doc();
  document.getText('source').insert(0, 'A short body.');
  const websocketProvider = new HocuspocusProviderWebsocket({
    url: 'ws://localhost:1/collab',
    autoConnect: false,
  });
  const provider = new HocuspocusProvider({
    name: documentPath,
    document,
    websocketProvider,
  });
  provider.synced = true;
  return { documentPath, provider, poolEventId: `pool-${documentPath}`, lastAccessedAt };
}

function Pool({ activePath }: { activePath: string }) {
  return (
    <StrictMode>
      <PageListProvider enabled={false}>
        <ConflictsProvider enabled={false}>
          <PropertyProvider>
            <EditorActivityPool activePath={activePath} isSourceMode={false} onRecycle={() => {}} />
          </PropertyProvider>
        </ConflictsProvider>
      </PageListProvider>
    </StrictMode>
  );
}

function takeParkEvents(documentPath: string): ParkEvent['kind'][] {
  const kinds = parkEvents
    .filter((event) => event.documentPath === documentPath)
    .map((event) => event.kind);
  parkEvents.length = 0;
  return kinds;
}

describe('EditorActivityPool parks for each entry', () => {
  beforeEach(() => {
    poolEntries.push(makeEntry('doc-a.md', 2), makeEntry('doc-b.md', 1));
  });

  afterEach(() => {
    cleanup();
    for (const { documentPath, provider } of poolEntries) {
      invalidateSyncPromise(documentPath);
      provider.destroy();
      provider.configuration.websocketProvider.destroy();
      provider.document.destroy();
    }
    poolEntries.length = 0;
    shownBodies.clear();
    parkEvents.length = 0;
  });

  test('an entry shown again gets back what it parked when it was hidden', async () => {
    const { rerender } = await act(async () => renderWithI18n(<Pool activePath="doc-a.md" />));
    await waitFor(() => expect(shownBodies.has('doc-a.md')).toBe(true));
    const shownFirst = shownBodies.get('doc-a.md');
    takeParkEvents('doc-a.md');

    await act(async () => rerender(<Pool activePath="doc-b.md" />));
    await waitFor(() => expect(shownBodies.has('doc-b.md')).toBe(true));
    expect(takeParkEvents('doc-a.md')).toEqual(['park']);

    await act(async () => rerender(<Pool activePath="doc-a.md" />));
    expect(takeParkEvents('doc-a.md')[0]).toBe('reclaim');
    expect(shownBodies.get('doc-a.md')).toBe(shownFirst);
  });
});
