import type { TimelineEntry } from '@inkeep/openknowledge-core/types/timeline';
import { cleanup, screen, within } from '@testing-library/react';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { TimelineDiffPane } from '@/components/TimelineDiffPane';
import { TimelineContent } from '@/components/TimelinePanel';
import { TooltipProvider } from '@/components/ui/tooltip';
import { dynamicActivate } from '@/lib/activate-locale';
import { queryClient } from '@/lib/data/query-client';
import { closeTimelineDiff, useTimelineDiffView } from '@/lib/timeline-diff-store';
import {
  documentMetadataAnswer,
  listsDocumentVersions,
  readsDocumentVersion,
} from '@/test-utils/document-versions-fetch.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ activeProvider: null, activeDocName: 'notes' }),
}));

const NOW = Date.UTC(2026, 9, 25, 12, 0, 0);
const ENTRY: TimelineEntry = {
  version: 'd'.repeat(40),
  previousVersion: null,
  startedAt: new Date(NOW - 100_000).toISOString(),
  endedAt: new Date(NOW - 40_000).toISOString(),
  rename: null,
  contributors: [
    { createdBy: { userId: 'ada', name: 'Ada', image: null, email: '' }, actor: null },
  ],
  summaries: [],
};

let currentEntry: TimelineEntry;

function Timeline() {
  const view = useTimelineDiffView();
  return (
    <TooltipProvider>
      <TimelineContent docName="notes" onScreen />
      {view === null ? null : <TimelineDiffPane view={view} />}
    </TooltipProvider>
  );
}

beforeEach(() => {
  currentEntry = ENTRY;
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(NOW);
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const metadata = documentMetadataAnswer(input);
    if (metadata !== null) return metadata;
    if (listsDocumentVersions(input))
      return Response.json({ items: [currentEntry], nextCursor: null });
    if (readsDocumentVersion(input) === ENTRY.version)
      return Response.json({
        version: ENTRY.version,
        content: '# Notes\n',
        createdAt: ENTRY.endedAt,
      });
    return new Response(null, { status: 404 });
  });
  publishListedDocuments({ notes: 'notes.md' });
});

afterEach(async () => {
  cleanup();
  queryClient.clear();
  closeTimelineDiff();
  await act(() => dynamicActivate('en'));
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function openDiff() {
  renderWithI18n(<Timeline />);
  await userEvent.click(await screen.findByTestId('timeline-entry-open'));
  const pane = await screen.findByTestId('timeline-diff-pane');
  return within(pane).getByText((_, element) => element?.textContent === 'Ada · now');
}

describe('an open page Timeline diff formats its timestamp live', () => {
  test('the relative time advances while the same diff stays open', async () => {
    const header = await openDiff();

    await act(() => vi.advanceTimersByTimeAsync(120_000));

    expect(header.textContent).toBe('Ada · 2 minutes ago');
    expect(
      within(screen.getByTestId('timeline-entry-open')).getByText('2 minutes ago'),
    ).toBeTruthy();
  });

  test('the header changes language without reopening the diff', async () => {
    const header = await openDiff();
    const absoluteTime = header.querySelector('time')?.title;

    await act(() => dynamicActivate('pl'));

    expect(header.textContent).toBe('Ada · teraz');
    expect(header.querySelector('time')?.dateTime).toBe(ENTRY.endedAt);
    expect(header.querySelector('time')?.title).not.toBe(absoluteTime);
  });
});
