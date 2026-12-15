import { CloudServerSchema } from '@inkeep/openknowledge-core/names';
import { createDesktopClients } from '../../../src/lib/data/clients/desktop-clients';
import { installClients } from '../../../src/lib/data/clients/installed-clients';

installClients(
  createDesktopClients({
    cloudServer: CloudServerSchema.parse('https://cloud.test'),
    endpoint: {
      current: () => ({
        state: 'available',
        endpoint: { origin: window.location.origin, capability: 'e2e' },
      }),
      subscribe: () => () => {},
    },
    fetch: (url, init) => window.fetch(url, init),
    WebSocket,
    backgroundHost: { status: async () => null, onStatus: () => () => {} },
  }),
);
