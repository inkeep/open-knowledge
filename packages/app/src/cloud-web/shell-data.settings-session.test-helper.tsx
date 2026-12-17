import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import { QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { onTestFinished } from 'vitest';
import { switchBrainScope } from '@/lib/brain-scope';
import { hasAccountSessionEnded } from '@/lib/brain-session-ended';
import { configuredClients } from '@/lib/data/clients/installed-clients';
import { personalSettingsClient } from '@/lib/data/clients/personal-settings-client';
import { queryClient } from '@/lib/data/query-client';
import { installSettingsApi, SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { personalSettingsKey } from '@/settings/root/personal-settings';
import { ShellAccountSettings } from './ShellAccountSettings';
import { handleShellAccountAnswer, shellSettingsWriteHost } from './shell-data';

export function openShell(brainPath: string | null) {
  switchBrainScope({ brainPath });
  const fake = installSettingsApi();
  onTestFinished(() => fake.uninstall());
  const person = {
    server: configuredClients().cloudServer,
    accountId: SETTINGS_API_ACCOUNT.id,
  };
  const connection = personalSettingsClient(configuredClients(), person, handleShellAccountAnswer);
  if (connection === null) throw new Error('The shell test needs a personal settings client');
  const settingsRead = personalSettingsKey({ person, client: connection });
  return {
    fake,
    hasAccountSessionEnded,
    shellSettingsWriteHost,
    mountRoot: () =>
      render(
        <QueryClientProvider client={queryClient}>
          <ShellAccountSettings>{null}</ShellAccountSettings>
        </QueryClientProvider>,
      ),
    settingsReadFailure: () => {
      const state = queryClient.getQueryState(settingsRead);
      return state?.status === 'error' ? classifyPublicApiError(state.error).code : undefined;
    },
  };
}
