import { existsSync, readFileSync } from 'node:fs';
import { requestCloudToken } from '@inkeep/openknowledge-core/server';
import { loggerFactory } from '@inkeep/openknowledge-server';
import { withoutSelectors } from '@inkeep/openknowledge-server/brain-forwarding';
import {
  type FederatedBrains,
  loadFederatedMcpFetch,
  loadFederatedTools,
} from '@inkeep/openknowledge-server/brain-mcp';
import { z } from 'zod';
import { createFederatedLocalBrains } from './federated-brains.ts';
import { createCloudBrains } from './sqlite-bridge/cloud.ts';
import { serveFederatedBrains } from './unified-run.ts';

const BridgeConfigSchema = z.object({
  home: z.string(),
  cutFlag: z.string(),
  mcpResource: z.url(),
  brainMcpUrl: z.url(),
  projectId: z.string(),
  scope: z.string(),
  name: z.string(),
});

const CloudCutSchema = z.enum(['everything', 'tool-calls']);

const ToolCallSchema = z.object({ params: z.object({ name: z.string() }) });

process.env.OK_CONSOLE_LEVEL = 'silent';
loggerFactory.configure({ pinoConfig: {} });

const config = BridgeConfigSchema.parse(JSON.parse(process.env.OK_OFFLINE_CLOUD_BRIDGE ?? 'null'));

const currentCut = () =>
  existsSync(config.cutFlag)
    ? CloudCutSchema.parse(readFileSync(config.cutFlag, 'utf8').trim())
    : undefined;

const serveFrontDoor = await loadFederatedMcpFetch('0.0.0');
const { forwardToolCall, unknownProject: unknownBrain } = await loadFederatedTools();

const frontDoorBrains: FederatedBrains = {
  list: async () => [{ id: config.projectId, scope: config.scope, name: config.name }],
  call: async (brain, call) => {
    const accountToken = await requestCloudToken(config.home, config.mcpResource);
    return forwardToolCall(
      (request) => fetch(request),
      config.brainMcpUrl,
      {
        'openknowledge-connection-type': 'local_mcp',
        authorization: `Bearer ${accountToken?.token}`,
      },
      {
        ...call,
        arguments: withoutSelectors(call.arguments),
      },
      () => unknownBrain(`${brain.scope}/${brain.name}`),
    );
  },
};

const cloudWire: typeof fetch = async (input, init) => {
  const request = new Request(input, init);
  const body: unknown = await request.clone().json();
  const tool = ToolCallSchema.safeParse(body).data?.params.name;
  const cut = currentCut();
  if (cut === 'everything' || (cut === 'tool-calls' && tool !== 'brains'))
    return fetch('http://127.0.0.1:1/', { signal: request.signal });
  return serveFrontDoor(request, body, frontDoorBrains);
};

const cloud = createCloudBrains({
  home: config.home,
  fetch: cloudWire,
  openSignIn: async () => false,
});

serveFederatedBrains(
  createFederatedLocalBrains({
    startupCwd: config.home,
    stateRoot: config.home,
    cloud,
    discover: () => [],
  }),
  'offline cloud bridge ready',
);
