import { CloudServerSchema, DeviceBrainIdSchema } from '@inkeep/openknowledge-core/names';
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { onTestFinished } from 'vitest';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { createQueryClient } from '@/lib/data/query-client';
import { DeviceBrainSettingsHost } from './DeviceBrainSettingsHost';

export function filesSettingsFixture() {
  const brain = {
    host: 'device',
    brainId: DeviceBrainIdSchema.parse('brn_01jcx3r7m8e9fq2v5w6yz0abcd'),
  } as const;
  const endpoint = createLocalEndpointStandIn();
  const connections = createDesktopClients({
    cloudServer: CloudServerSchema.parse(location.origin),
    ...endpoint.inputs,
  });
  installClients(connections);
  const queries = createQueryClient();
  onTestFinished(() => queries.clear());
  function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={queries}>
        <DeviceBrainSettingsHost brain={brain}>{children}</DeviceBrainSettingsHost>
      </QueryClientProvider>
    );
  }
  return {
    endpoint,
    queries,
    reader: connections.thisComputer.deviceBrainSettings(brain),
    Wrapper,
    brain,
  };
}
