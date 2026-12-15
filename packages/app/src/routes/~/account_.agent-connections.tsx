import { createFileRoute } from '@tanstack/react-router';
import { AccountAgentConnectionsPage, DeviceAgentConnectionsPage } from '@/cloud-web/AccountPage';
import { brainCapabilities } from '@/lib/brain-capabilities';

export const Route = createFileRoute('/~/account_/agent-connections')({
  component: () =>
    brainCapabilities().desktopWindow ? (
      <DeviceAgentConnectionsPage />
    ) : (
      <AccountAgentConnectionsPage />
    ),
});
