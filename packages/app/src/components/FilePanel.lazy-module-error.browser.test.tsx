import { screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import {
  readsOnline,
  releaseFilePanelCase,
  renderAppWithFreshFilePanel,
  silenceExpectedErrors,
} from './FilePanel.lazy.test-helper';

const REST_OF_APP = <p>The rest of the app</p>;

const MODULE_ERROR = "Cannot read properties of undefined (reading 'versions')";

vi.mock('./FileTimeline', () => ({
  get FileTimeline() {
    throw new TypeError(MODULE_ERROR);
  },
}));

beforeEach(() => {
  silenceExpectedErrors();
});

afterEach(releaseFilePanelCase);

test('a Timeline import that fails for a reason other than loading its chunk reaches the app boundary', async () => {
  readsOnline(true);

  await renderAppWithFreshFilePanel(REST_OF_APP);

  const alert = await screen.findByRole('alert');
  expect(alert.getAttribute('data-slot')).toBe('app-error-boundary');
  expect(screen.getByRole('heading', { name: 'Something went wrong' })).toBeTruthy();
  await userEvent.click(screen.getByRole('button', { name: 'Show details' }));
  expect(await screen.findByText(MODULE_ERROR)).toBeTruthy();
  expect(screen.queryByRole('heading', { name: 'Timeline' })).toBeNull();
});
