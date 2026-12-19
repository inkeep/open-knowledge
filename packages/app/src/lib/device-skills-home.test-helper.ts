import { CloudServerSchema } from '@inkeep/openknowledge-core/names';
import { createDeviceSkillsApi } from '@inkeep/openknowledge-server/device-skills-api';
import { onTestFinished } from 'vitest';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import {
  createLocalEndpointStandIn,
  type LocalEndpointStandIn,
} from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { hideDeviceSkills } from './device-skills.test-helper';

export function serveDeviceSkillsFrom(
  home: string,
  brain?: Parameters<typeof createDeviceSkillsApi>[0]['brain'],
): LocalEndpointStandIn & { readonly skillRequests: string[] } {
  const endpoint = createLocalEndpointStandIn();
  const api = createDeviceSkillsApi({ home, ...(brain === undefined ? {} : { brain }) });
  const skillRequests: string[] = [];
  installClients(
    createDesktopClients({
      cloudServer: CloudServerSchema.parse('https://cloud.test'),
      ...endpoint.inputs,
      fetch: async (url, init) => {
        const target = new URL(url);
        if (!/^\/v1\/local\/device\/(detected-)?skills(\/|$)/.test(target.pathname))
          return endpoint.inputs.fetch(url, init);
        const method = (init.method ?? 'GET').toUpperCase();
        skillRequests.push(`${method} ${target.pathname}`);
        const answered = await api.handle(new Request(target, init));
        return answered ?? new Response(null, { status: 404 });
      },
    }),
  );
  onTestFinished(hideDeviceSkills);
  return Object.assign(endpoint, { skillRequests });
}
