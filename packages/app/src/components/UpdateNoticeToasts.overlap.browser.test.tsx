import { act } from '@testing-library/react';
import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { openCornerWindow } from './corner-stack-window.test-helper';

test('shows a manual update check while the previous toast is leaving', async () => {
  const { bridge } = await openCornerWindow();
  const tray = page.getByRole('region', { name: 'Notifications', exact: true });
  const ready = tray.getByRole('dialog').filter({ hasText: 'Version 9.9.9 ready to install' });

  act(() => bridge.updateEvents.downloaded({ version: '9.9.9' }));
  await expect.element(ready).toBeVisible();

  act(() => bridge.updateEvents.downloaded({ version: null }));
  await act(async () => {
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
    bridge.updateEvents.manualCheck({ phase: 'started' });
  });

  const checking = tray.getByRole('dialog').filter({ hasText: 'Checking for updates…' });
  await expect.element(checking).toBeVisible();
});
