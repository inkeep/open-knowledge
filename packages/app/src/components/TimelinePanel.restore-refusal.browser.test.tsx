import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('@/lib/brain-api-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/brain-api-fetch')>()),
  callBrainFiles: (await import('@/test-utils/brain-api-fetch.test-helper')).callBrainFilesByFetch,
}));
vi.mock('next-themes', () => ({
  useTheme: () => ({ resolvedTheme: 'light' }),
}));
vi.mock('@/lib/toast', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/toast')>();
  return { ...actual, toast: { ...actual.toast, show: vi.fn() } };
});

import type { TimelineEntry } from '@inkeep/openknowledge-core';
import {
  DOCUMENT_NOT_OPEN_TITLE,
  editEntry,
  restoreRefusal,
} from '@/components/timeline-fixtures.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { resetHistoryRestoresForTests } from '@/lib/history-restore';
import { toast } from '@/lib/toast';
import {
  documentMetadataAnswer,
  listsDocumentVersions,
} from '@/test-utils/document-versions-fetch.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';

const { TimelineContent } = await import('./TimelinePanel');

const NEWER_SHA = 'a'.repeat(40);
const OLDER_SHA = 'c'.repeat(40);

function twoRowHistory(): TimelineEntry[] {
  return [editEntry(NEWER_SHA, 'Alice'), editEntry(OLDER_SHA, 'Bob')];
}

function mockRefusedRollback(refusal: Response | (() => Response)): void {
  globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input.toString();
    const metadata = documentMetadataAnswer(input);
    if (metadata !== null) return Promise.resolve(metadata);
    if (listsDocumentVersions(input)) {
      return Promise.resolve(
        new Response(JSON.stringify({ items: twoRowHistory(), nextCursor: null }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    }
    if (url.includes('brain:restoreVersion')) {
      return Promise.resolve(typeof refusal === 'function' ? refusal() : refusal);
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  }) as never;
}

async function confirmRestoreOfOlderRow(): Promise<void> {
  await waitFor(() => expect(screen.getByText('Bob')).toBeTruthy());
  fireEvent.click(screen.getAllByTestId('timeline-entry-restore')[1]);
  fireEvent.click(await screen.findByTestId('timeline-entry-restore-confirm'));
}

function renderTimeline() {
  return render(
    <TooltipProvider>
      <TimelineContent documentPath="notes.md" onScreen />
    </TooltipProvider>,
  );
}

const toastError = vi.mocked(toast.show);

let originalFetch: typeof globalThis.fetch;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  toastError.mockClear();
  publishListedDocuments(['notes.md']);
});

afterEach(() => {
  resetHistoryRestoresForTests();
  globalThis.fetch = originalFetch;
  cleanup();
});

describe('TimelineContent — a refused restore surfaces the server sentence', () => {
  test('a 409 document-not-open refusal reaches the user verbatim, with its next step intact', async () => {
    mockRefusedRollback(restoreRefusal('document-not-open'));

    renderTimeline();
    await confirmRestoreOfOlderRow();

    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
    const [options] = toastError.mock.calls[0];
    expect(options?.description).toBe(DOCUMENT_NOT_OPEN_TITLE);
  });

  test('an opaque refusal degrades to the status, never a fabricated sentence', async () => {
    mockRefusedRollback(() => new Response('<html>gateway</html>', { status: 502 }));

    renderTimeline();
    await confirmRestoreOfOlderRow();

    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
    const [options] = toastError.mock.calls[0];
    expect(options?.description).toBe('HTTP 502');
  });

  test('the dialog stays open on a refusal so the user can retry after acting on it', async () => {
    mockRefusedRollback(restoreRefusal('document-not-open'));

    renderTimeline();
    await confirmRestoreOfOlderRow();

    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('timeline-entry-restore-confirm')).toBeTruthy();
    await waitFor(() =>
      expect(
        screen.getAllByTestId('timeline-entry-restore')[1].getAttribute('aria-disabled'),
      ).toBeNull(),
    );
  });
});
