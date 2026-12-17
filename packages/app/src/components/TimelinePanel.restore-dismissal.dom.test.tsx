import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('@/lib/brain-api-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/brain-api-fetch')>()),
  callBrainFiles: (await import('@/test-utils/brain-api-fetch.test-helper')).callBrainFilesByFetch,
}));
vi.mock('next-themes', () => ({
  useTheme: () => ({ resolvedTheme: 'light' }),
}));

import type { TimelineEntry } from '@inkeep/openknowledge-core';
import { editEntry } from '@/components/timeline-fixtures.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { resetHistoryRestoresForTests } from '@/lib/history-restore';
import {
  documentMetadataAnswer,
  listsDocumentVersions,
} from '@/test-utils/document-versions-fetch.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';

const { TimelineContent } = await import('./TimelinePanel');

const NEWER_SHA = 'a'.repeat(40);
const OLDER_SHA = 'c'.repeat(40);

interface RollbackCall {
  body: unknown;
  signal: AbortSignal | null | undefined;
}

interface FetchHarness {
  rollbacks: RollbackCall[];
  release: () => void;
}

function mockTimelineFetch(
  entries: TimelineEntry[],
  { holdRollback = false }: { holdRollback?: boolean } = {},
): FetchHarness {
  const rollbacks: RollbackCall[] = [];
  let resolveHeld: ((res: Response) => void) | undefined;

  globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    const metadata = documentMetadataAnswer(input);
    if (metadata !== null) return Promise.resolve(metadata);
    if (listsDocumentVersions(input)) {
      return Promise.resolve(
        new Response(JSON.stringify({ items: entries, nextCursor: null }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    }
    if (url.includes('brain:restoreVersion')) {
      rollbacks.push({
        body: init?.body ? JSON.parse(init.body as string) : null,
        signal: init?.signal,
      });
      if (holdRollback) {
        const { promise, resolve } = Promise.withResolvers<Response>();
        resolveHeld = resolve;
        return promise;
      }
      return Promise.resolve(new Response(null, { status: 200 }));
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  }) as never;

  return {
    rollbacks,
    release: () => resolveHeld?.(new Response(null, { status: 200 })),
  };
}

function renderTimeline() {
  return render(
    <TooltipProvider>
      <TimelineContent documentPath="notes.md" onScreen />
    </TooltipProvider>,
  );
}

function twoRowHistory(): TimelineEntry[] {
  return [editEntry(NEWER_SHA, 'Alice'), editEntry(OLDER_SHA, 'Bob')];
}

async function openConfirmForOlderRow() {
  await waitFor(() => expect(screen.getByText('Bob')).toBeTruthy());
  fireEvent.click(screen.getAllByTestId('timeline-entry-restore')[1]);
  await screen.findByTestId('timeline-entry-restore-confirm');
}

function restoreButtons(): HTMLButtonElement[] {
  return screen.getAllByTestId('timeline-entry-restore') as HTMLButtonElement[];
}

let originalFetch: typeof globalThis.fetch;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  publishListedDocuments(['notes.md']);
});

afterEach(() => {
  resetHistoryRestoresForTests();
  globalThis.fetch = originalFetch;
  cleanup();
});

describe('TimelineContent — restore confirm dismissal leaves the document untouched', () => {
  test('Cancel closes the dialog and issues no rollback', async () => {
    const { rollbacks } = mockTimelineFetch(twoRowHistory());

    renderTimeline();
    await openConfirmForOlderRow();
    expect(rollbacks).toHaveLength(0);

    fireEvent.click(screen.getByTestId('timeline-entry-restore-cancel'));

    await waitFor(() => expect(screen.queryByTestId('timeline-entry-restore-confirm')).toBeNull());
    expect(rollbacks).toHaveLength(0);
    expect(restoreButtons()[1].getAttribute('aria-disabled')).toBeNull();
  });

  test('Escape closes the dialog and issues no rollback', async () => {
    const { rollbacks } = mockTimelineFetch(twoRowHistory());

    renderTimeline();
    await openConfirmForOlderRow();
    expect(rollbacks).toHaveLength(0);

    await userEvent.keyboard('{Escape}');

    await waitFor(() => expect(screen.queryByTestId('timeline-entry-restore-confirm')).toBeNull());
    expect(rollbacks).toHaveLength(0);
    expect(restoreButtons()[1].getAttribute('aria-disabled')).toBeNull();
  });

  test('re-opening after a dismissal still reaches the rollback (the gate is not one-shot)', async () => {
    const { rollbacks } = mockTimelineFetch(twoRowHistory());

    renderTimeline();
    await openConfirmForOlderRow();
    fireEvent.click(screen.getByTestId('timeline-entry-restore-cancel'));
    await waitFor(() => expect(screen.queryByTestId('timeline-entry-restore-confirm')).toBeNull());

    fireEvent.click(restoreButtons()[1]);
    fireEvent.click(await screen.findByTestId('timeline-entry-restore-confirm'));

    await waitFor(() => expect(rollbacks).toHaveLength(1));
    expect(rollbacks[0].body).toEqual({ documentPath: 'notes.md', version: OLDER_SHA });
  });
});

describe('TimelineContent — the confirm gate is decided by laterEdits', () => {
  test('a row with later edits raises the dialog first; the newest row restores without one', async () => {
    const { rollbacks, release } = mockTimelineFetch(twoRowHistory(), { holdRollback: true });

    renderTimeline();
    await waitFor(() => expect(screen.getByText('Bob')).toBeTruthy());

    fireEvent.click(restoreButtons()[1]);
    expect(await screen.findByTestId('timeline-entry-restore-confirm')).toBeTruthy();
    expect(rollbacks).toHaveLength(0);

    fireEvent.click(screen.getByTestId('timeline-entry-restore-cancel'));
    await waitFor(() => expect(screen.queryByTestId('timeline-entry-restore-confirm')).toBeNull());

    fireEvent.click(restoreButtons()[0]);
    expect(rollbacks).toHaveLength(1);
    expect(rollbacks[0].body).toEqual({ documentPath: 'notes.md', version: NEWER_SHA });
    expect(screen.queryByTestId('timeline-entry-restore-confirm')).toBeNull();
    expect(restoreButtons()[0].getAttribute('aria-disabled')).toBe('true');

    release();
    await waitFor(() => expect(restoreButtons()[0].getAttribute('aria-disabled')).toBeNull());
  });
});
