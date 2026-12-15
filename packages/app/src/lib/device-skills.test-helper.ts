import type { LocalEndpointClient } from '@inkeep/openknowledge-core/local-api';
import { CloudServerSchema } from '@inkeep/openknowledge-core/names';
import { onTestFinished } from 'vitest';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import {
  createLocalEndpointStandIn,
  type LocalEndpointStandIn,
} from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { createWebClients } from '@/lib/data/clients/web-clients';

const SERVER = CloudServerSchema.parse('https://cloud.test');

export type DeviceSkill = Awaited<
  ReturnType<LocalEndpointClient['device']['skills']['list']>
>['items'][number];

export function deviceSkill(name: string, fields: Partial<DeviceSkill> = {}): DeviceSkill {
  return {
    name,
    description: '',
    path: `.agents/skills/${name}/SKILL.md`,
    hosts: ['agents'],
    symlinkedHosts: [],
    forks: [],
    filePaths: [],
    size: { alwaysOn: 0, onTrigger: 0, onDemand: 0 },
    unservableReason: null,
    managed: false,
    origin: null,
    modified: false,
    revertable: false,
    plugin: null,
    ...fields,
  };
}

export function hideDeviceSkills(): void {
  installClients(createWebClients({ cloudServer: SERVER, onSignedIn: () => {} }));
}

export function serveDeviceSkills(skills: readonly DeviceSkill[] = []): LocalEndpointStandIn {
  const endpoint = createLocalEndpointStandIn();
  installClients(createDesktopClients({ cloudServer: SERVER, ...endpoint.inputs }));
  onTestFinished(hideDeviceSkills);
  endpoint.answerLocal('device.skills.list', () => ({
    items: [...skills],
    nextCursor: null,
    etag: null,
    hostAliases: {},
  }));
  endpoint.answerLocal('device.skills.detected.list', () => ({ items: [], nextCursor: null }));
  return endpoint;
}
