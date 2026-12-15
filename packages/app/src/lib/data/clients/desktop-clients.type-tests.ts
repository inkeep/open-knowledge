import type { DesktopClientsInputs } from './desktop-clients';

export const theBrowsersOwnFetchAndSocketFitTheInputs = {
  fetch: globalThis.fetch,
  WebSocket: globalThis.WebSocket,
} satisfies Pick<DesktopClientsInputs, 'fetch' | 'WebSocket'>;
