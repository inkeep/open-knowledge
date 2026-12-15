import { createContext, use } from 'react';
import type { SettingsLayerScope } from './data/settings-keys';
import type { SettingsWriteHost } from './data/settings-write';

export interface AccountSettingsAtRoot {
  readonly followed: {
    readonly host: SettingsWriteHost;
    readonly scope: SettingsLayerScope<'account'>;
  } | null;
}

export const AccountSettingsRootContext = createContext<AccountSettingsAtRoot | null>(null);

export function useAccountSettingsRoot(): AccountSettingsAtRoot | null {
  return use(AccountSettingsRootContext);
}
