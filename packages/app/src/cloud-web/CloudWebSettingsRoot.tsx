import { parseCloudBrainId } from '@inkeep/openknowledge-core/names';
import type { BrainCapabilityList } from '@inkeep/openknowledge-core/public-api';
import type { ReactNode } from 'react';
import type { CloudBrainRef } from '@/lib/data/clients/clients';
import { configuredClients } from '@/lib/data/clients/installed-clients';
import { cloudBrainSettingsPlace } from '@/settings/root/cloud-brain-settings-place';
import { DeviceBrainSettingsHost } from '@/settings/root/DeviceBrainSettingsHost';
import { SettingsRoot } from '@/settings/root/settings-root';
import type { BrainAccessClassification } from './brain-access';
import { accessSubject } from './brain-entry-state';

function cloudBrain(access: BrainAccessClassification): CloudBrainRef | null {
  const subject = accessSubject(access);
  const brainId = subject === null ? undefined : parseCloudBrainId(subject.brainId);
  if (subject === null || brainId === undefined) return null;
  const { cloudServer: server } = configuredClients();
  return {
    host: 'cloud',
    account: { server, accountId: subject.principalId },
    workspaceId: subject.workspaceId,
    brainId,
  };
}

function accessBrainCapabilities(access: BrainAccessClassification): BrainCapabilityList | null {
  switch (access.kind) {
    case 'member':
      return access.brain.capabilities;
    case 'saved':
      return access.principal.capabilities;
    case 'pending':
    case 'file':
    case 'setting-up':
    case 'none':
    case 'signed-out':
    case 'unavailable':
    case 'offline':
      return null;
  }
}

export function CloudWebSettingsRoot({
  access,
  children,
}: {
  readonly access: BrainAccessClassification;
  readonly children: ReactNode;
}) {
  const brain = cloudBrain(access);
  if (!brain) return <SettingsRoot place={null}>{children}</SettingsRoot>;
  return (
    <SettingsRoot
      place={cloudBrainSettingsPlace(brain, accessBrainCapabilities(access) ?? undefined)}
    >
      <DeviceBrainSettingsHost brain={brain}>{children}</DeviceBrainSettingsHost>
    </SettingsRoot>
  );
}
