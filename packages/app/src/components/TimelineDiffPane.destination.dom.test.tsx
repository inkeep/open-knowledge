import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('next-themes', () => ({
  useTheme: () => ({ resolvedTheme: 'light' }),
}));
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ activeProvider: null, activeDocName: 'notes' }),
}));

import { TooltipProvider } from '@/components/ui/tooltip';
import type { TimelineDiffView } from '@/lib/timeline-diff-store';
import {
  documentMetadataAnswer,
  readsDocumentVersion,
} from '@/test-utils/document-versions-fetch.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { SourceDiffWorker } from '@/test-utils/source-diff-worker.test-helper';

const { TimelineDiffPane } = await import('./TimelineDiffPane');

const MISSING_SHA = 'a'.repeat(40);
const PRESENT_SHA = 'b'.repeat(40);

function viewFor(sha: string): TimelineDiffView {
  return {
    docName: 'notes',
    version: sha,
    parentVersion: null,
    laterEdits: 0,
    authorLabel: 'Alice',
    timestamp: '2026-04-17T00:00:00.000Z',
  };
}

beforeEach(() => {
  vi.stubGlobal('Worker', SourceDiffWorker);
  publishListedDocuments({ notes: 'notes.md' });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('TimelineDiffPane destination settlement', () => {
  test('a failed selection does not settle the next selection as failed', async () => {
    let releasePresent: (() => void) | undefined;
    globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
      const metadata = documentMetadataAnswer(input);
      if (metadata !== null) return Promise.resolve(metadata);
      if (readsDocumentVersion(input) === PRESENT_SHA) {
        return new Promise<Response>((resolve) => {
          releasePresent = () =>
            resolve(
              new Response(
                JSON.stringify({
                  version: PRESENT_SHA,
                  content: 'present\n',
                  createdAt: '2026-04-17T00:00:00.000Z',
                }),
                {
                  status: 200,
                  headers: { 'Content-Type': 'application/json' },
                },
              ),
            );
        });
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    }) as never;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const onDestinationComplete = vi.fn();
    const onDestinationFailed = vi.fn();
    const pane = (sha: string) => (
      <TooltipProvider>
        <TimelineDiffPane
          view={viewFor(sha)}
          onDestinationComplete={onDestinationComplete}
          onDestinationFailed={onDestinationFailed}
        />
      </TooltipProvider>
    );

    const { rerender } = render(pane(MISSING_SHA));
    await waitFor(() => expect(onDestinationFailed).toHaveBeenCalledTimes(1));

    rerender(pane(PRESENT_SHA));
    await waitFor(() => expect(releasePresent).toBeDefined());
    expect(onDestinationFailed).toHaveBeenCalledTimes(1);
    releasePresent?.();

    await waitFor(() => expect(onDestinationComplete).toHaveBeenCalledTimes(1));
    expect(onDestinationFailed).toHaveBeenCalledTimes(1);
  });
});
