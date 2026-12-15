import {
  appScreenConnectionType,
  type BrowserConnectionType,
  CLIENT_RUNTIME_VERSION_FALLBACK,
  type ClientVersionTokenFields,
  clientVersionHeaders,
  clientVersionTokenFields,
} from '@inkeep/openknowledge-core/client-version';

const importMetaEnv = (import.meta as unknown as { env?: Record<string, string | undefined> }).env;

export const BROWSER_RUNTIME_VERSION: string =
  importMetaEnv?.VITE_APP_VERSION ?? CLIENT_RUNTIME_VERSION_FALLBACK;

export const APP_CONNECTION_TYPE: BrowserConnectionType = appScreenConnectionType(
  typeof window !== 'undefined' && window.okDesktop !== undefined,
);

export function browserClientVersionHeaders(): Record<string, string> {
  return clientVersionHeaders({
    connectionType: APP_CONNECTION_TYPE,
    runtimeVersion: BROWSER_RUNTIME_VERSION,
  });
}

export function browserClientVersionTokenFields(): ClientVersionTokenFields {
  return clientVersionTokenFields({
    connectionType: APP_CONNECTION_TYPE,
    runtimeVersion: BROWSER_RUNTIME_VERSION,
  });
}
