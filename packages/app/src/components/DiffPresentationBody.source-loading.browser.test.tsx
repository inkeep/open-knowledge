import { act, screen } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { prepareSourceDiff } from '@/lib/diff-presentation/prepare-source-diff';

const sourceLoad = vi.hoisted(() =>
  Promise.withResolvers<{ ActivityPanelDiffView: () => React.ReactNode }>(),
);
vi.mock('./ActivityPanelDiffView', () => sourceLoad.promise);

import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { DiffPresentationBody } from './DiffPresentationBody';

test('Source stays loading in the same live region until its lazy view mounts', async () => {
  const diff = prepareSourceDiff('before\n', 'after\n');
  if (!diff) throw new Error('Unexpected fixture ceiling');
  const { rerender } = renderWithI18n(
    <DiffPresentationBody
      body={{ status: 'loading' }}
      documentPath="note.md"
      fallbackReason={null}
      retryReason={null}
      reportSourceRenderFailure={() => {}}
      retry={() => {}}
    />,
  );
  const status = screen.getByRole('status');
  expect(status.textContent).toBe('Loading diff');
  rerender(
    <DiffPresentationBody
      body={{ status: 'source', diff }}
      documentPath="note.md"
      fallbackReason={null}
      retryReason={null}
      reportSourceRenderFailure={() => {}}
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
  await expect.element(page.getByText('Source view')).toBeInTheDocument();
  expect(screen.getByRole('status')).toBe(status);
  expect(status.textContent).toBe('Source comparison ready.');
});
