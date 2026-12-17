import { act, screen, waitFor } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { prepareSourceDiff } from '@/lib/diff-presentation/prepare-source-diff';

const sourceLoad = vi.hoisted(() => Promise.withResolvers());
vi.mock('./ActivityPanelDiffView', () => sourceLoad.promise);

import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { DiffPresentationBody } from './DiffPresentationBody';

test('a Source fallback whose chunk then fails to load replaces its notice with the load failure and its reload', async () => {
  const diff = prepareSourceDiff('before\n', 'after\n');
  if (!diff) throw new Error('Unexpected fixture ceiling');
  renderWithI18n(
    <DiffPresentationBody
      body={{ status: 'source', diff }}
      documentPath="note.md"
      fallbackReason="worker"
      retryReason="worker"
      reportSourceRenderFailure={() => {}}
      retry={() => {}}
    />,
  );
  expect(screen.getByText('Comparison could not be prepared. Showing source.')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  await act(async () =>
    sourceLoad.resolve({
      get ActivityPanelDiffView() {
        throw new TypeError(
          'Failed to fetch dynamically imported module: https://app.openknowledge.com/assets/ActivityPanelDiffView-missing.js',
        );
      },
    }),
  );
  await waitFor(() =>
    expect(screen.getByRole('alert').textContent).toContain("Couldn't load part of the app"),
  );
  expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  expect(screen.queryByText('Comparison could not be prepared. Showing source.')).toBeNull();
});
