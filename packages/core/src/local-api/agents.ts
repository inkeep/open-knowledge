import { z } from 'zod';
import type { HandoffTarget } from '../handoff/types.ts';
import { AGENT_LOGGED_IDENTITY_HEADERS } from '../public-api/agent-headers.ts';
import { isPublicApiAnswerObject, nullFilledIn } from '../public-api/answer.ts';
import { procedure } from '../public-api/define.ts';
import { IncludeTotalCountSchema } from '../public-api/list-count.ts';
import { CursorSchema, LimitSchema, PAGE_PAGINATION } from '../public-api/schemas.ts';
import { AcpCatalogSuccessSchema, AcpModelPageSchema } from '../schemas/api/acp-catalog.ts';
import {
  AgentIntegrationsApplySuccessSchema,
  AgentIntegrationsIntentSchema,
} from '../schemas/api/agent-integrations.ts';
import { InstalledAgentsSuccessSchema } from '../schemas/api/metrics.ts';
import { localServer } from './admission.ts';

export const AGENT_READ_BUDGETS_MS = {
  local_agents_catalog_get: 30_000,
  local_agents_models_list: 35_000,
} as const satisfies Readonly<Record<string, number>>;

export const HANDOFF_DISPATCH_TARGETS = [
  'claude-code',
  'codex',
  'cursor',
] as const satisfies readonly HandoffTarget[];

const HandoffTargetNotInstalledSchema = z
  .object({
    target: z.enum(HANDOFF_DISPATCH_TARGETS).meta({ description: 'The app that is missing.' }),
  })
  .meta({
    id: 'HandoffTargetNotInstalled',
    description: 'The app or command line tool the handoff needs is not installed here.',
  });

function agentCatalogFilledIn(answer: unknown) {
  return isPublicApiAnswerObject(answer) ? { registryUnreachable: false, ...answer } : answer;
}

const getAgentCatalog = procedure(
  {
    method: 'GET',
    path: '/v1/local/agents/catalog',
    operationId: 'local_agents_catalog_get',
    summary: 'List available agents',
    description:
      'Lists agents in the Agent Client Protocol registry, their support, installation and sign-in status, and the thread limit. If the registry is offline, `stale: true` indicates cached results. Returns `503` if no cache is available and `404` if this server does not run agents.',
    tags: ['Agents'],
  },
  {
    permission: localServer('ingress'),
    stability: 'stable',
    effect: 'read',
    earlierAnswer: agentCatalogFilledIn,
  },
)
  .errors({ NOT_FOUND: {} })
  .output(AcpCatalogSuccessSchema);

const listAgentModels = procedure(
  {
    method: 'GET',
    path: '/v1/local/agents/models',
    operationId: 'local_agents_models_list',
    summary: 'List models for an agent',
    description:
      'Lists models available through the agent’s CLI. If `items` is empty, check `reason` for `unsupported` or `unavailable`. Pass `nextCursor` as `cursor` with the same `agent`. The CLI refreshes the list on each request, so models may repeat or disappear between pages.',
    tags: ['Agents'],
  },
  {
    defaultOrder: {
      kind: 'natural',
      name: 'provider_order',
      reason: 'the order the agent’s command line tool gives them',
    },
    permission: localServer('ingress'),
    stability: 'stable',
    effect: 'read',
    pagination: PAGE_PAGINATION,
  },
)
  .input(
    z.strictObject({
      agent: z.string().min(1),
      cursor: CursorSchema,
      limit: LimitSchema,
      includeTotalCount: IncludeTotalCountSchema,
    }),
  )
  .output(AcpModelPageSchema);

const getInstalledAgents = procedure(
  {
    method: 'GET',
    path: '/v1/local/agents/installed',
    operationId: 'local_agents_installed_get',
    summary: 'Check which agent apps are installed',
    description: 'Installation status of Claude, Codex and Cursor on this computer.',
    tags: ['Agents'],
  },
  { permission: localServer('ingress'), stability: 'stable', effect: 'read' },
).output(InstalledAgentsSuccessSchema);

const applyAgentIntegrations = procedure(
  {
    method: 'POST',
    path: '/v1/local/agents/apply-integrations',
    operationId: 'local_agents_applyIntegrations',
    summary: 'Connect or disconnect AI tools',
    description:
      'Connects or disconnects the selected tools by updating their MCP servers, skills and related settings. The response lists completed, skipped, conflicting and failed steps and the final connection status. Check the result even when the request succeeds. Also available in single-file previews.',
    tags: ['Agents'],
  },
  {
    permission: localServer('ingress'),
    stability: 'stable',
    effect: 'action',
    headers: AGENT_LOGGED_IDENTITY_HEADERS,
    earlierAnswer: nullFilledIn('actions[].errorId'),
  },
)
  .input(z.strictObject({ intents: z.array(AgentIntegrationsIntentSchema) }))
  .output(AgentIntegrationsApplySuccessSchema);

const dispatchHandoff = procedure(
  {
    method: 'POST',
    path: '/v1/local/agents/hand-off',
    operationId: 'local_agents_handOff',
    summary: 'Open a task in an agent app',
    description:
      'Opens `url` in the selected app and starts it if necessary. Cursor requires a `workspacePath` inside the content directory. Also available in single-file previews.\n\n- `400` The URL scheme does not match `target`.\n- `403` The workspace is outside the content directory.\n- `404` The app is not installed.\n- `503` The app did not start in time.',
    tags: ['Agents'],
  },
  { permission: localServer('ingress'), stability: 'stable', effect: 'action' },
)
  .errors({ NOT_FOUND: { data: HandoffTargetNotInstalledSchema } })
  .input(
    z.strictObject({
      target: z.enum(HANDOFF_DISPATCH_TARGETS),
      url: z.string().min(1).max(4096),
      workspacePath: z.string().optional(),
    }),
  )
  .output(z.object({}));

export const localAgentsContract = {
  catalog: { get: getAgentCatalog },
  models: { list: listAgentModels },
  installed: { get: getInstalledAgents },
  applyIntegrations: applyAgentIntegrations,
  handOff: dispatchHandoff,
};
