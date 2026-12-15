import { onlineManager } from '@tanstack/react-query';
import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { ShellLoadError } from './ShellLoadError';

afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
});

test('offers Try again beside the offline line, since the browser can read offline on a working network', async () => {
  onlineManager.setOnline(false);
  const retry = vi.fn();
  renderWithI18n(<ShellLoadError message="The list couldn't be loaded." onRetry={retry} />);

  expect(screen.getByRole('status').textContent).toBe(
    'Not available offline. This will load when you reconnect.',
  );
  await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(retry).toHaveBeenCalledTimes(1);
});

test('shows the failure as a new alert once Cloud answers Try again, with focus still on Try again', async () => {
  onlineManager.setOnline(false);
  renderWithI18n(<ShellLoadError message="The list couldn't be loaded." onRetry={vi.fn()} />);
  const offline = screen.getByRole('status');
  const retry = screen.getByRole('button', { name: 'Try again' });
  await userEvent.click(retry);
  expect(document.activeElement).toBe(retry);

  act(() => onlineManager.setOnline(true));

  expect(screen.getByRole('alert').textContent).toBe("The list couldn't be loaded.");
  expect(offline.isConnected).toBe(false);
  expect(document.activeElement).toBe(retry);
});

test('shows the failure and Try again while online', async () => {
  const retry = vi.fn();
  renderWithI18n(<ShellLoadError message="The list couldn't be loaded." onRetry={retry} />);

  expect(screen.getByRole('alert').textContent).toBe("The list couldn't be loaded.");
  await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(retry).toHaveBeenCalledTimes(1);
});
