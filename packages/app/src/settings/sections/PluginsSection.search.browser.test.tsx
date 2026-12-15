import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { DEVICE_PLUGINS_SECTION } from '@/cloud-web/settings-sections';
import { TooltipProvider } from '@/components/ui/base-tooltip';
import { createDeviceSettingsFixture } from '@/settings/root/device-settings-fixture.test-helper';
import { failedDeviceSettingsReadResponse } from '@/settings/root/device-settings-response.test-helper';
import { inSettingsSearch } from '@/settings/search/settings-search-scope.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { PluginsSection } from './PluginsSection';

afterEach(cleanup);

test('in settings search a Plugins read that fails shows its Try again in the results', async () => {
  const device = createDeviceSettingsFixture();
  device.endpoint.answerLocal('device.settings.get', failedDeviceSettingsReadResponse);
  renderWithI18n(
    <QueryClientProvider client={new QueryClient()}>
      <TooltipProvider>
        <device.Wrapper>
          {inSettingsSearch('slidev', DEVICE_PLUGINS_SECTION, <PluginsSection open={() => {}} />)}
        </device.Wrapper>
      </TooltipProvider>
    </QueryClientProvider>,
  );

  expect(await screen.findByRole('button', { name: 'Try again' })).toBeVisible();
});
