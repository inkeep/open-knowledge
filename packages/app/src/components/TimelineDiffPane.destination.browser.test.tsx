import { act, cleanup, waitFor } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('@/editor/DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
  useDocumentContext: () => ({ activeProvider: null, activePath: 'notes.md' }),
}));

import { TooltipProvider } from '@/components/ui/tooltip';
import type { TimelineDiffView } from '@/lib/timeline-diff-store';
import {
  documentMetadataAnswer,
  readsDocumentVersion,
} from '@/test-utils/document-versions-fetch.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { TimelineDiffPane } from './TimelineDiffPane';

const MISSING_SHA = 'a'.repeat(40);
const PRESENT_SHA = 'b'.repeat(40);

function viewFor(sha: string): TimelineDiffView {
  return {
    documentPath: 'notes.md',
    version: sha,
    parentVersion: null,
    laterEdits: 0,
    authorLabel: 'Alice',
    timestamp: '2026-04-17T00:00:00.000Z',
  };
}

describe('TimelineDiffPane destination settlement', () => {
  test('a failed selection does not settle the next selection as failed', async ({
    onTestFinished,
  }) => {
    publishListedDocuments(['notes.md']);
    const requestStarted = vi.fn();
    const presentVersion = Promise.withResolvers<Response>();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const metadata = documentMetadataAnswer(input);
      if (metadata !== null) return metadata;
      if (readsDocumentVersion(input) === PRESENT_SHA) {
        requestStarted();
        return presentVersion.promise;
      }
      return new Response(null, { status: 404 });
    });
    onTestFinished(() => {
      cleanup();
      presentVersion.resolve(new Response(null, { status: 404 }));
      vi.restoreAllMocks();
    });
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

    const { rerender } = renderWithI18n(pane(MISSING_SHA));
    await waitFor(() => expect(onDestinationFailed).toHaveBeenCalledTimes(1));

    rerender(pane(PRESENT_SHA));
    await waitFor(() => expect(requestStarted).toHaveBeenCalled());
    expect(onDestinationFailed).toHaveBeenCalledTimes(1);
    expect(onDestinationComplete).not.toHaveBeenCalled();
    await act(async () => {
      presentVersion.resolve(
        Response.json({
          version: PRESENT_SHA,
          content: 'present\n',
          createdAt: '2026-04-17T00:00:00.000Z',
        }),
      );
    });

    await waitFor(() => expect(onDestinationComplete).toHaveBeenCalledTimes(1));
    expect(onDestinationFailed).toHaveBeenCalledTimes(1);
  });
});
