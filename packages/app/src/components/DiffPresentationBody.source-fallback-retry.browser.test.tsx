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

test('a Source fallback offers Try again while its lazy view is still loading', async () => {
  const diff = prepareSourceDiff('before\n', 'after\n');
  if (!diff) throw new Error('Unexpected fixture ceiling');
  const retry = vi.fn();
  renderWithI18n(
    <DiffPresentationBody
      body={{ status: 'source', diff }}
      documentPath="note.md"
      fallbackReason="worker"
      retryReason="worker"
      reportSourceRenderFailure={() => {}}
      retry={retry}
    />,
  );
  const status = screen.getByRole('status');
  expect(status.textContent).toBe('Loading diff');
  await page.getByRole('button', { name: 'Try again' }).click();
  expect(retry).toHaveBeenCalledOnce();
  await act(async () =>
    sourceLoad.resolve({
      ActivityPanelDiffView: () => <div className="activity-panel-diff">Source view</div>,
    }),
  );
  await expect.element(page.getByText('Source view')).toBeInTheDocument();
  expect(screen.getByRole('status')).toBe(status);
  expect(status.textContent).toBe('Comparison could not be prepared. Showing source.');
  expect(screen.getAllByRole('button', { name: 'Try again' })).toHaveLength(1);
});
