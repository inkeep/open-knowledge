import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';

vi.mock('next-themes', () => ({
  useTheme: () => ({ resolvedTheme: 'light' }),
}));
vi.mock('@/editor/DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
  useDocumentContext: () => ({ activeProvider: null, activeDocName: 'notes' }),
}));

import {
  type DiffJob,
  type DiffMode,
  type DiffReply,
  JOB_DEADLINE_MS,
  type WorkerMessage,
} from '@/lib/diff-presentation/protocol';
import {
  closeTimelineDiff,
  openTimelineDiff,
  type TimelineDiffView,
} from '@/lib/timeline-diff-store';
import {
  documentMetadataAnswer,
  readsDocumentVersion,
} from '@/test-utils/document-versions-fetch.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { computeRenderedDiff } from '@/test-utils/rendered-diff.test-helper';
import { SourceDiffWorker } from '@/test-utils/source-diff-worker.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const { TimelineDiffPane } = await import('./TimelineDiffPane');

const VERSION_ID = 'c'.repeat(40);
const PARENT_VERSION_ID = 'p'.repeat(40);

const view: TimelineDiffView = {
  docName: 'notes',
  version: VERSION_ID,
  parentVersion: PARENT_VERSION_ID,
  laterEdits: 0,
  authorLabel: 'Alice',
  timestamp: '2026-04-17T00:00:00.000Z',
};

function mockVersions(parent: string, version: string): void {
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL) => {
      const metadata = documentMetadataAnswer(input);
      if (metadata !== null) return Promise.resolve(metadata);
      const requested = readsDocumentVersion(input);
      const content =
        requested === PARENT_VERSION_ID ? parent : requested === VERSION_ID ? version : null;
      if (content === null) return Promise.resolve(new Response(null, { status: 404 }));
      return Promise.resolve(
        new Response(
          JSON.stringify({ version: requested, content, createdAt: '2026-04-17T00:00:00.000Z' }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          },
        ),
      );
    }),
  );
}

beforeEach(() => {
  vi.stubGlobal('Worker', SourceDiffWorker);
  publishListedDocuments({ notes: 'notes.md' });
});

afterEach(() => {
  cleanup();
  closeTimelineDiff();
  vi.unstubAllGlobals();
});

describe('TimelineDiffPane render mode', () => {
  test('a rendered comparison that exceeds its deadline shows Source and offers Try again', async ({
    onTestFinished,
  }) => {
    const renderedPosted = Promise.withResolvers<void>();
    class StalledRenderedWorker extends SourceDiffWorker {
      override postMessage(job: DiffJob) {
        if (job.mode === 'rendered') renderedPosted.resolve();
        else super.postMessage(job);
      }
    }
    vi.stubGlobal('Worker', StalledRenderedWorker);
    mockVersions('Before.\n', 'After.\n');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    openTimelineDiff(view);
    renderWithI18n(<TimelineDiffPane view={view} />);
    await renderedPosted.promise;
    await act(async () => vi.advanceTimersByTime(JOB_DEADLINE_MS));
    vi.useRealTimers();

    await expect
      .element(page.getByRole('status'))
      .toHaveTextContent('Comparison timed out. Showing source.');
    await expect
      .element(page.getByTestId('timeline-diff-render-source'))
      .toHaveAttribute('aria-pressed', 'true');
    await expect.element(page.getByRole('button', { name: 'Try again' })).toBeVisible();
  });

  test('choosing Rendered after a Source fallback retries the rendered comparison', async () => {
    let renderedAttempts = 0;
    class RecoveringWorker extends SourceDiffWorker {
      override postMessage(job: DiffJob) {
        if (job.mode === 'source') {
          super.postMessage(job);
          return;
        }
        const firstAttempt = ++renderedAttempts === 1;
        queueMicrotask(() => {
          if (firstAttempt) {
            this.onerror?.(new Event('error'));
            return;
          }
          const diff = computeRenderedDiff(job.before, job.after);
          if (!diff.ok) throw new Error('Unexpected Rendered fixture failure');
          const reply: DiffReply = {
            mode: 'rendered',
            ok: true,
            beforeDoc: diff.beforeDoc.toJSON(),
            afterDoc: diff.afterDoc.toJSON(),
            changes: diff.changes,
            markChanges: diff.markChanges,
            stat: null,
          };
          this.onmessage?.({ data: reply } as MessageEvent<WorkerMessage>);
        });
      }
    }
    vi.stubGlobal('Worker', RecoveringWorker);
    mockVersions('Before.\n', 'After.\n');
    openTimelineDiff(view);
    const { container } = renderWithI18n(<TimelineDiffPane view={view} />);
    await waitFor(() => expect(container.querySelector('.activity-panel-diff')).not.toBeNull());

    await userEvent.click(screen.getByTestId('timeline-diff-render-rendered'));

    await waitFor(() => expect(container.querySelector('.ProseMirror')).not.toBeNull());
    expect(container.querySelector('.activity-panel-diff')).toBeNull();
    expect(screen.getByTestId('timeline-diff-render-rendered').getAttribute('aria-pressed')).toBe(
      'true',
    );
  });

  test.each(['rendered', 'source'] as const)(
    'retry keeps focus on the persistent requested %s control',
    async (mode: DiffMode) => {
      let failed = false;
      let finishRecovery: (() => void) | undefined;
      class RecoveringWorker extends SourceDiffWorker {
        override postMessage(job: DiffJob) {
          const send = () => {
            if (job.mode === 'source') {
              super.postMessage(job);
              return;
            }
            const diff = computeRenderedDiff(job.before, job.after);
            if (!diff.ok) throw new Error('Unexpected Rendered fixture failure');
            const reply: DiffReply = {
              mode: 'rendered',
              ok: true,
              beforeDoc: diff.beforeDoc.toJSON(),
              afterDoc: diff.afterDoc.toJSON(),
              changes: diff.changes,
              markChanges: diff.markChanges,
              stat: null,
            };
            this.onmessage?.({ data: reply } as MessageEvent<WorkerMessage>);
          };
          if (job.mode === mode && !failed) {
            failed = true;
            queueMicrotask(() => this.onerror?.(new Event('error')));
          } else if (job.mode === mode && failed) finishRecovery = send;
          else queueMicrotask(send);
        }
      }
      vi.stubGlobal('Worker', RecoveringWorker);
      mockVersions('Before.\n', 'After.\n');
      openTimelineDiff(view);
      const { container } = renderWithI18n(<TimelineDiffPane view={view} />);
      if (mode === 'source') {
        await waitFor(() => expect(container.querySelector('.ProseMirror')).not.toBeNull());
        await userEvent.click(screen.getByTestId('timeline-diff-render-source'));
      }
      const retry = await screen.findByRole('button', { name: 'Try again' });
      retry.focus();
      expect(document.activeElement).toBe(retry);
      const control = screen.getByTestId(`timeline-diff-render-${mode}`);
      const status = screen.getByRole('status');
      await userEvent.keyboard('{Enter}');
      expect(document.activeElement).toBe(control);
      expect(screen.getByRole('status')).toBe(status);
      expect(status.textContent).toBe('Loading diff');
      if (!finishRecovery) throw new Error('Expected an occupied recovery job');
      act(() => finishRecovery?.());
      await waitFor(() =>
        expect(
          container.querySelector(mode === 'rendered' ? '.ProseMirror' : '.activity-panel-diff'),
        ).not.toBeNull(),
      );
      await waitFor(() =>
        expect(status.textContent).toBe(
          mode === 'rendered' ? 'Rendered comparison ready.' : 'Source comparison ready.',
        ),
      );
      expect(document.activeElement).toBe(control);
      expect(control.getAttribute('aria-pressed')).toBe('true');
    },
  );

  test('choosing the highlighted Source segment after a fallback makes Source the requested view', async () => {
    const fallbackNotice = 'Comparison exceeds the display limit. Showing source.';
    mockVersions('Before.\n', 'After.\n');
    openTimelineDiff(view);
    renderWithI18n(<TimelineDiffPane view={view} />);
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe(fallbackNotice));
    const source = screen.getByTestId('timeline-diff-render-source');
    expect(source.getAttribute('aria-pressed')).toBe('true');

    await userEvent.click(source);

    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toBe('Source comparison ready.'),
    );
    expect(screen.queryByText(fallbackNotice)).toBeNull();
    expect(source.getAttribute('aria-pressed')).toBe('true');
  });
});
