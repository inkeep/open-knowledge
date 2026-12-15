import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { prepareSourceDiff } from '@/lib/diff-presentation/prepare-source-diff';

const sourceLoad = vi.hoisted(() =>
  Promise.withResolvers<{ ActivityPanelDiffView: () => React.ReactNode }>(),
);
vi.mock('./RenderedDiffView', () => ({ RenderedDiffView: () => null }));
vi.mock('./ActivityPanelDiffView', () => sourceLoad.promise);

import { DiffPresentationBody } from './DiffPresentationBody';

afterEach(cleanup);

test('a Source fallback offers Try again while its lazy view is still loading', async () => {
  const diff = prepareSourceDiff('before\n', 'after\n');
  if (!diff) throw new Error('Unexpected fixture ceiling');
  const retry = vi.fn();
  render(
    <DiffPresentationBody
      body={{ status: 'source', diff }}
      docName="note.md"
      fallbackReason="worker"
      retryReason="worker"
      reportSourceRenderFailure={() => {}}
      retry={retry}
    />,
  );
  const status = screen.getByRole('status');
  expect(status.textContent).toBe('Loading diff');
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(retry).toHaveBeenCalledOnce();
  await act(async () =>
    sourceLoad.resolve({
      ActivityPanelDiffView: () => <div className="activity-panel-diff">Source view</div>,
    }),
  );
  expect(screen.getByText('Source view')).toBeTruthy();
  expect(screen.getByRole('status')).toBe(status);
  expect(status.textContent).toBe('Comparison could not be prepared. Showing source.');
  expect(screen.getAllByRole('button', { name: 'Try again' })).toHaveLength(1);
});
