import { screen } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { cleanupCloudWeb, renderCloudWebAt } from '@/cloud-web/cloud-web-shell.test-helper';

const setupChunk = vi.hoisted(() => Promise.withResolvers<void>());

vi.mock('@/components/setup/SetupWorkspaceApp', async () => {
  await setupChunk.promise;
  return { SetupWorkspaceApp: () => <main data-testid="setup-page" /> };
});

afterEach(cleanupCloudWeb);

test('the in-app setup route shows the setup page loading while its code downloads', async () => {
  onTestFinished(() => setupChunk.resolve());
  renderCloudWebAt('/setup', {});
  await vi.waitFor(() => expect(screen.getByTestId('setup-loading')).toBeTruthy(), {
    timeout: 10_000,
  });
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Set up your workspace');

  setupChunk.resolve();

  expect(await screen.findByTestId('setup-page')).toBeTruthy();
  expect(screen.queryByTestId('setup-loading')).toBeNull();
});
