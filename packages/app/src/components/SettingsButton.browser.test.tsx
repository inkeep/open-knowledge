import { cleanup } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/base-tooltip';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { SettingsButton } from './SettingsButton';

afterEach(cleanup);

test('the local Settings button has an accessible name and opens settings when activated', async () => {
  const openSettings = vi.fn();
  renderWithI18n(
    <TooltipProvider>
      <SettingsButton onOpen={openSettings} />
    </TooltipProvider>,
  );

  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  expect(openSettings).toHaveBeenCalledOnce();
});
