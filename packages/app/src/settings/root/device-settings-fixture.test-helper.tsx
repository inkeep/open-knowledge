import { CloudServerSchema } from '@inkeep/openknowledge-core/names';
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { onTestFinished } from 'vitest';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { createQueryClient } from '@/lib/data/query-client';
import { DeviceSettingsHost } from './DeviceSettingsHost';

export function createDeviceSettingsFixture(client = createQueryClient()) {
  const endpoint = createLocalEndpointStandIn();
  const connections = createDesktopClients({
    cloudServer: CloudServerSchema.parse(location.origin),
    ...endpoint.inputs,
  });
  installClients(connections);
  onTestFinished(() => client.clear());
  const settings = connections.thisComputer.api.device.settings;
  function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={client}>
        <DeviceSettingsHost>{children}</DeviceSettingsHost>
      </QueryClientProvider>
    );
  }
  return { client, endpoint, settings, Wrapper };
}
