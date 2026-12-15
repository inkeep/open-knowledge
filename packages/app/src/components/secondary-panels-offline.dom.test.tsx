import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { notifyConnectionRecovered } from '@/lib/connectivity-retry';
import { __resetServerCapabilitiesStoreForTests } from '@/lib/server-capabilities-store';
import { assetRoutePath } from '@/test-utils/brain-api-fetch.test-helper';
import {
  documentMetadataAnswer,
  readsDocumentVersion,
} from '@/test-utils/document-versions-fetch.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { SourceDiffWorker } from '@/test-utils/source-diff-worker.test-helper';

vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'light' }) }));
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    activeProvider: null,
    activeDocName: 'notes',
    systemProvider: null,
  }),
  useDocumentTransition: () => ({ openTargetTransition: () => {} }),
}));
vi.mock('@/components/PageListContext', () => ({
  usePageList: () => pageListDouble(),
  useOptionalPageList: () => null,
}));
vi.mock('@/lib/documents-events', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/documents-events')>()),
  subscribeToDocumentsChanged: () => () => {},
}));
const { TimelineDiffPane } = await import('./TimelineDiffPane');
const { TextViewer } = await import('./TextViewer');
const { SkillFileViewer } = await import('./SkillFileViewer');
const OFFLINE = 'Not available offline. This will load when you reconnect.';
let failure: Error | null;
let requestCount = 0;

beforeEach(() => {
  setBrowserBrainId('0195ca00-0000-7000-8000-000000000001');
  publishListedDocuments({ notes: 'notes.md' });
  window.history.replaceState(null, '', '/');
  failure = new TypeError('Failed to fetch');
  requestCount = 0;
  vi.stubGlobal('Worker', SourceDiffWorker);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      requestCount++;
      if (failure) throw failure;
      const url = String(input);
      const metadata = documentMetadataAnswer(input);
      if (metadata !== null) return metadata;
      if (readsDocumentVersion(input) !== null)
        return Response.json({ version: 'v-1', content: '', createdAt: '2026-04-17T00:00:00Z' });
      if (assetRoutePath(input) !== null) return new Response('Recovered text');
      if (url.includes('skill-file')) return Response.json({ text: '' });
      return Response.json({ entries: [] });
    }),
  );
});
afterEach(() => {
  setBrowserBrainId(null);
  cleanup();
  __resetServerCapabilitiesStoreForTests();
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
});

const surfaces: { name: string; ui: () => ReactElement; existing: string | null }[] = [
  {
    name: 'history diff',
    ui: () => (
      <TimelineDiffPane
        view={{
          docName: 'notes',
          version: 'a'.repeat(40),
          parentVersion: null,
          laterEdits: 0,
          authorLabel: 'Alice',
          timestamp: '2026-04-17T00:00:00.000Z',
        }}
      />
    ),
    existing: 'Diff unavailable',
  },
  {
    name: 'skill text preview',
    ui: () => <SkillFileViewer scope="project" name="test" path="scripts/run.sh" />,
    existing: 'Failed to load file',
  },
  {
    name: 'skill Markdown preview',
    ui: () => <SkillFileViewer scope="project" name="test" path="references/readme.md" />,
    existing: 'Failed to load file',
  },
  {
    name: 'text preview',
    ui: () => <TextViewer assetPath="notes.csv" fileName="notes.csv" extension="csv" />,
    existing: 'Failed to fetch',
  },
];

describe.each(surfaces)('$name offline loading', ({ ui, existing }) => {
  test('cloud network failure shows plain copy and reloads on reconnect', async () => {
    window.history.replaceState(null, '', '/projects/0195ca00-0000-7000-8000-000000000001/');
    render(<TooltipProvider>{ui()}</TooltipProvider>);
    expect(await screen.findByText(OFFLINE)).toBeTruthy();
    expect(screen.queryByText('Failed to fetch')).toBeNull();
    const attempts = requestCount;
    failure = null;
    await act(async () => notifyConnectionRecovered());
    await waitFor(() => expect(requestCount).toBeGreaterThan(attempts));
    await waitFor(() => expect(screen.queryByText(OFFLINE)).toBeNull());
  });
  test.each([false, true])(
    'local/non-network failures retain existing behavior (cloud: %s)',
    async (cloud) => {
      if (cloud) {
        window.history.replaceState(null, '', '/projects/0195ca00-0000-7000-8000-000000000001/');
        failure = new Error('Permission denied');
      }
      const mounted = render(<TooltipProvider>{ui()}</TooltipProvider>);
      if (existing)
        expect(
          await screen.findByText(
            existing === 'Failed to fetch' && cloud ? 'Permission denied' : existing,
          ),
        ).toBeTruthy();
      else await waitFor(() => expect(mounted.container.textContent).toBe(''));
      expect(screen.queryByText(OFFLINE)).toBeNull();
      const attempts = requestCount;
      act(() => notifyConnectionRecovered());
      expect(requestCount).toBe(attempts);
    },
  );
});

expectPageListDoublesToConform('usePageList', 'useOptionalPageList');
