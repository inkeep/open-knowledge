import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { BaseToaster } from '@/components/ui/base-toast';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { notifyConnectionRecovered } from './connectivity-retry';
import { runWithToast } from './error-state';

const testUrl = location.href;

afterEach(() => {
  toast.clearAll();
  cleanup();
  window.history.replaceState(null, '', testUrl);
});

test('cloud action toast explains being offline without replaying the action', async () => {
  window.history.replaceState(null, '', '/projects/0195ca00-0000-7000-8000-000000000001/');
  renderWithI18n(<BaseToaster />);
  const action = vi.fn(async () => {
    throw new TypeError('Failed to fetch');
  });
  await act(async () => runWithToast(action, 'Action failed'));
  expect(
    await screen.findByText("You're offline or can't reach the cloud. Reconnect and try again."),
  ).toBeTruthy();
  expect(screen.queryByText('Failed to fetch')).toBeNull();
  act(() => notifyConnectionRecovered());
  expect(action).toHaveBeenCalledTimes(1);
});

test.each([false, true])(
  'local/non-network toasts retain their message (cloud: %s)',
  async (cloud) => {
    window.history.replaceState(
      null,
      '',
      cloud ? '/projects/0195ca00-0000-7000-8000-000000000001/' : '/',
    );
    renderWithI18n(<BaseToaster />);
    await act(async () =>
      runWithToast(async () => {
        throw cloud ? new Error('Permission denied') : new TypeError('Failed to fetch');
      }, 'Action failed'),
    );
    expect(await screen.findByText(cloud ? 'Permission denied' : 'Failed to fetch')).toBeTruthy();
  },
);
