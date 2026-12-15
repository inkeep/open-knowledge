import type { StoredValues } from '@inkeep/openknowledge-core/settings';
import { I18nProvider } from '@lingui/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { type ReactElement, type ReactNode, useEffect, useLayoutEffect, useState } from 'react';
import { personalSettingsStandIn } from '@/lib/data/clients/personal-settings-stand-in.test-helper';
import { createQueryClient } from '@/lib/data/query-client';
import { i18n } from '@/lib/i18n';
import { personalSettingsKey } from '@/settings/root/personal-settings';
import { type PersonalSettingsPlace, SettingsRoot } from '@/settings/root/settings-root';

export function PersonalSettingsTestProvider({
  children,
  settings,
}: {
  readonly children: ReactNode;
  readonly settings: StoredValues;
}) {
  const [state] = useState(() => {
    const store = personalSettingsStandIn(settings);
    const queries = createQueryClient();
    const place: PersonalSettingsPlace = {
      person: 'device',
      client: {
        host: 'desktop',
        read: store.read,
        change: async () => {
          throw new Error('This settings fixture only reads.');
        },
        listThemes: async () => {
          throw new Error('This settings fixture does not list themes.');
        },
        createTheme: async () => {
          throw new Error('This settings fixture does not create themes.');
        },
        updateTheme: async () => {
          throw new Error('This settings fixture does not update themes.');
        },
        deleteTheme: async () => {
          throw new Error('This settings fixture does not delete themes.');
        },
      },
    };
    return { store, queries, place };
  });
  useLayoutEffect(() => {
    let active = true;
    void state.store
      .set(settings)
      .then(() => state.store.read())
      .then((reading) => {
        if (active) state.queries.setQueryData(personalSettingsKey(state.place), reading);
      });
    return () => {
      active = false;
    };
  }, [state, settings]);
  useEffect(() => () => state.queries.clear(), [state]);
  return (
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={state.queries}>
        <SettingsRoot place={state.place}>{children}</SettingsRoot>
      </QueryClientProvider>
    </I18nProvider>
  );
}

export function renderWithPersonalSettings(ui: ReactElement) {
  const settings = {};
  return render(ui, {
    wrapper: ({ children }) => (
      <PersonalSettingsTestProvider settings={settings}>{children}</PersonalSettingsTestProvider>
    ),
  });
}
