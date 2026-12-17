import { z } from 'zod';
import { ACP_HARNESS_CLI_IDS } from '../../agent-registry/ids.ts';
import { ListTotalCountSchema } from '../../public-api/list-count.ts';
import { responseEnum } from '../../public-api/response-enum.ts';
import { NextCursorSchema } from '../../public-api/schemas.ts';

export const ACP_HARNESS_AVAILABILITIES = ['present', 'not_found', 'unknown'] as const;

export const AcpCatalogAgentSchema = z.object({
  id: z.string(),
  name: z.string(),
  version: z.string(),
  description: z.string().nullable(),
  license: z.string().nullable(),
  iconUrl: z.string().nullable(),
  website: z.string().nullable(),
  source: responseEnum(['registry', 'custom']),
  supported: z.boolean(),
  featured: z.boolean(),
  harness: z
    .object({
      cli: responseEnum(ACP_HARNESS_CLI_IDS, {
        description: 'Command-line tool that runs this agent.',
      }),
      availability: responseEnum(ACP_HARNESS_AVAILABILITIES, {
        description: 'Whether the tool was found on this computer.',
      }),
      credentials: responseEnum(['present', 'unknown'], {
        description: 'Whether credentials were detected. `unknown` does not mean signed out.',
      }),
    })
    .meta({
      id: 'LocalAgentHarness',
      description:
        'The command-line harness that runs the agent, whether it is available and whether it has credentials.',
    })
    .nullable(),
});
export type AcpCatalogAgent = z.infer<typeof AcpCatalogAgentSchema>;

export const AcpCatalogSuccessSchema = z.object({
  agents: z.array(AcpCatalogAgentSchema),
  stale: z.boolean(),
  registryUnreachable: z.boolean().meta({
    description: 'Whether only test agents are available because the registry returned no catalog.',
  }),
  maxThreads: z.number(),
});
export type AcpCatalogSuccess = z.infer<typeof AcpCatalogSuccessSchema>;

const AcpModelCandidateSchema = z.object({
  value: z.string(),
  label: z.string(),
  description: z.string().nullable(),
  group: z.string().nullable(),
  contextChoices: z.array(z.number()),
  context: z
    .object({
      effectiveTokens: z
        .number()
        .meta({ description: 'Size of the available context window in tokens.' }),
      origin: z.string().meta({ description: 'Where the context window estimate came from.' }),
    })
    .meta({
      id: 'LocalModelContext',
      description:
        'The context window the model gets, in tokens, and where that figure comes from.',
    })
    .nullable(),
  selectability: z.string(),
  setPhase: z.string(),
});

const AcpModelsReasonSchema = responseEnum(['unsupported', 'unavailable']).nullable();

export const AcpModelPageSchema = z.object({
  agentId: z.string(),
  reason: AcpModelsReasonSchema,
  items: z.array(AcpModelCandidateSchema).meta({
    description: 'The models on this page, in the order the agent’s command line tool lists them.',
  }),
  nextCursor: NextCursorSchema,
  totalCount: ListTotalCountSchema,
});
export type AcpModelPage = z.infer<typeof AcpModelPageSchema>;
