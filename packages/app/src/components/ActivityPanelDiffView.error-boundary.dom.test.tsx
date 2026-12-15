// @vitest-environment jsdom

import { sharedExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { getSchema } from '@tiptap/core';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { DiffJob, DiffMode } from '@/lib/diff-presentation/protocol';
import { SourceDiffWorker } from '@/test-utils/source-diff-worker.test-helper';

vi.mock('@/lib/rendered-diff/diff-extensions', () => ({ diffSchema: getSchema(sharedExtensions) }));
vi.mock('./RenderedDiffView', () => ({ RenderedDiffView: () => null }));
vi.doMock('@pierre/diffs/react', () => ({
  FileDiff: () => {
    throw new Error('Pierre render blew up');
  },
}));

const { DiffPresentationBody } = await import('./DiffPresentationBody');
const { useDiffPresentation } = await import('@/lib/diff-presentation/use-diff-presentation');

const PREFIX = `${'a'.repeat(30_000)}\n`;
const BEFORE = `${PREFIX}old line\n`;
const AFTER = `${PREFIX}new line\n`;
const EXCERPT_NOTICE =
  'Comparison could not be prepared. Showing snapshot excerpts. Some content and changes may be omitted.';

class TransientRenderedFailureWorker extends SourceDiffWorker {
  override postMessage(job: DiffJob) {
    if (job.mode === 'rendered') {
      queueMicrotask(() => this.onerror?.(new Event('error')));
      return;
    }
    super.postMessage(job);
  }
}

function Viewer({ mode }: { mode: DiffMode }) {
  const presentation = useDiffPresentation(
    { identity: 'note', before: BEFORE, after: AFTER },
    mode,
  );
  return <DiffPresentationBody docName="note.md" {...presentation} />;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Source view — Pierre render failure', () => {
  test('shows labeled snapshot excerpts near the first change and announces them in place of ready', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('Worker', SourceDiffWorker);

    const { container } = render(<Viewer mode="source" />);

    await waitFor(() => expect(screen.getByRole('status').textContent).toBe(EXCERPT_NOTICE));
    expect(container.querySelector('diffs-container')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Before' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'After' })).toBeTruthy();
    const [before, after] = container.querySelectorAll('pre');
    expect(before?.textContent).toContain('old line');
    expect(after?.textContent).toContain('new line');
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(consoleError).toHaveBeenCalledWith('[activity-panel-diff] Pierre render failed', {
      beforeLength: BEFORE.length,
      afterLength: AFTER.length,
      beforeLineCount: 2,
      afterLineCount: 2,
      error: expect.objectContaining({ message: 'Pierre render blew up' }),
    });
  });

  test('keeps Try again for the requested Rendered view after a transient Rendered failure', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('Worker', TransientRenderedFailureWorker);

    render(<Viewer mode="rendered" />);

    await waitFor(() => expect(screen.getByRole('status').textContent).toBe(EXCERPT_NOTICE));
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  });
});
