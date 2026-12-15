import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { prepareSourceDiff } from '@/lib/diff-presentation/prepare-source-diff';

const sourceLoad = vi.hoisted(() =>
  Promise.withResolvers<{ ActivityPanelDiffView: () => React.ReactNode }>(),
);
vi.mock('./RenderedDiffView', () => ({ RenderedDiffView: () => null }));
vi.mock('./ActivityPanelDiffView', () => sourceLoad.promise);

import { DiffPresentationBody } from './DiffPresentationBody';

afterEach(cleanup);

test('Source stays loading in the same live region until its lazy view mounts', async () => {
  const diff = prepareSourceDiff('before\n', 'after\n');
  if (!diff) throw new Error('Unexpected fixture ceiling');
  const { rerender } = render(
    <DiffPresentationBody
      body={{ status: 'loading' }}
      docName="note.md"
      fallbackReason={null}
      retryReason={null}
      retry={() => {}}
    />,
  );
  const status = screen.getByRole('status');
  expect(status.textContent).toBe('Loading diff');
  rerender(
    <DiffPresentationBody
      body={{ status: 'source', diff }}
      docName="note.md"
      fallbackReason={null}
      retryReason={null}
      retry={() => {}}
    />,
  );
  expect(screen.getByRole('status')).toBe(status);
  expect(status.textContent).toBe('Loading diff');
  await act(async () =>
    sourceLoad.resolve({
      ActivityPanelDiffView: () => <div className="activity-panel-diff">Source view</div>,
    }),
  );
  expect(screen.getByText('Source view')).toBeTruthy();
  expect(screen.getByRole('status')).toBe(status);
  expect(status.textContent).toBe('Source comparison ready.');
});
