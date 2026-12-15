import type { TimelineEntry } from '@inkeep/openknowledge-core/types/timeline';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import axe from 'axe-core';
import { afterEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { DocPanel } from '@/components/DocPanel';
import { createRollbackHarness, editEntry } from '@/components/timeline-fixtures.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { closeTimelineDiff } from '@/lib/timeline-diff-store';
import {
  documentMetadataAnswer,
  listsDocumentVersions,
} from '@/test-utils/document-versions-fetch.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('@/editor/DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
  useDocumentContext: () => ({ activeProvider: null, activeDocName: 'notes' }),
}));
vi.mock('@/lib/brain-api-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/brain-api-fetch')>()),
  callBrainFiles: (await import('@/test-utils/brain-api-fetch.test-helper')).callBrainFilesByFetch,
}));

afterEach(() => {
  cleanup();
  queryClient.clear();
  closeTimelineDiff();
  vi.unstubAllGlobals();
});

function stubHistory(entries: TimelineEntry[]) {
  vi.stubGlobal(
    'fetch',
    async (input: RequestInfo | URL) =>
      documentMetadataAnswer(input) ??
      (listsDocumentVersions(input)
        ? Response.json({ items: entries, nextCursor: null })
        : new Response(null, { status: 404 })),
  );
}

function renderTimeline() {
  publishListedDocuments({ notes: 'notes.md' });
  renderWithI18n(
    <DocPanel
      docName="notes"
      isSourceMode={false}
      activeTab="timeline"
      onActiveTabChange={() => {}}
    />,
  );
  return within(screen.getByRole('tabpanel', { name: 'Timeline' }));
}

test('the Timeline exposes separate version actions', async () => {
  const earlier = editEntry('b'.repeat(40), 'Bea');
  const summarized: TimelineEntry = {
    ...editEntry('a'.repeat(40), 'Ada'),
    summaries: ['Added introduction', 'Fixed typo'],
  };
  stubHistory([summarized, earlier]);

  const timeline = renderTimeline();
  expect(await timeline.findAllByTestId('timeline-entry-open')).toHaveLength(2);
  expect(timeline.getAllByRole('button', { name: 'Restore to this point' })).toHaveLength(2);
  expect(timeline.getByRole('button', { name: 'Show 1 more' })).toBeTruthy();

  const panel = screen.getByRole('tabpanel', { name: 'Timeline' });
  const result = await axe.run(panel, { runOnly: ['nested-interactive'] });

  expect(result.violations).toEqual([]);
  expect(result.passes.map(({ id }) => id)).toContain('nested-interactive');
});

test('Tab and Enter open Restore confirmation and select a Timeline version', async () => {
  const rollback = createRollbackHarness();
  vi.stubGlobal('fetch', rollback.answer);
  const timeline = renderTimeline();
  const newer = await timeline.findByRole('button', { name: /Ada/ });
  const older = timeline.getByRole('button', { name: /Bea/ });
  const [newerRestore, olderRestore] = timeline.getAllByRole('button', {
    name: 'Restore to this point',
  });

  newer.focus();
  for (const control of [newerRestore, older, olderRestore]) {
    await userEvent.keyboard('{Tab}');
    expect(document.activeElement).toBe(control);
  }

  await userEvent.keyboard('{Enter}');
  const dialog = await screen.findByRole('dialog', { name: 'Restore to this version?' });
  await waitFor(() =>
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Cancel' })),
  );

  await userEvent.keyboard('{Escape}');
  await waitFor(() => expect(document.activeElement).toBe(olderRestore));
  expect(rollback.requests()).toBe(0);

  await userEvent.keyboard('{Shift>}{Tab}{/Shift}');
  expect(document.activeElement).toBe(older);
  expect(older.getAttribute('aria-pressed')).toBe('false');
  await userEvent.keyboard('{Enter}');
  expect(older.getAttribute('aria-pressed')).toBe('true');
});

test('clicking the contributor selects an unsummarized Timeline version', async () => {
  stubHistory([editEntry('a'.repeat(40), 'Ada'), editEntry('b'.repeat(40), 'Bea')]);
  const timeline = renderTimeline();
  const contributor = await timeline.findByText('Bea', { exact: true });
  const opener = timeline.getByRole('button', { name: /Bea/ });
  const [, restore] = timeline.getAllByRole('button', { name: 'Restore to this point' });
  await userEvent.click(contributor);

  expect(opener.getAttribute('aria-pressed')).toBe('true');
  expect(document.activeElement).toBe(opener);
  await userEvent.keyboard('{Tab}');
  expect(document.activeElement).toBe(restore);
});
