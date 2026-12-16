import * as z from 'zod';
import { ResourceIdSchemas } from '../../resource-ids.ts';
import { AccountLinksSchema, LocalIdentitySchema } from '../../schemas/api/_envelope.ts';
import { BRAIN_BOOTSTRAP_PATH } from '../brain-bootstrap-path.ts';
import { procedure } from '../define.ts';
import { BrainApiIdSchema, brainReadPermission } from './shared.ts';

export const BrainBootstrapSchema = z
  .strictObject({
    projectId: ResourceIdSchemas.brain
      .nullable()
      .prefault(null)
      .describe('Brain ID, or null when this host has no brain identity.'),
    projectName: z
      .string()
      .min(1)
      .nullable()
      .prefault(null)
      .describe('Display name of the brain, or null when unavailable.'),
    collabUrl: z
      .string()
      .nullable()
      .describe('Collaboration WebSocket URL, or null when unavailable.'),
    previewUrl: z.string().nullable().describe('Preview server URL, or null when unavailable.'),
    port: z
      .int()
      .min(0)
      .max(65535)
      .describe('Serving port reported by the host; zero means no port is advertised.'),
    singleFile: z.boolean().describe('Whether this host opens a single file.'),
    runtimeProfile: z.literal('store-backed').describe('Storage runtime used by this brain.'),
    searchProvider: z
      .enum(['orama', 'sqlite-fts5'])
      .nullable()
      .prefault(null)
      .describe('Search provider, or null when search is unavailable.'),
    commentsProvider: z
      .literal('sqlite-comments-v1')
      .nullable()
      .prefault(null)
      .describe('Comments provider, or null when comments are unavailable.'),
    suspendHiddenCollaboration: z
      .boolean()
      .prefault(false)
      .describe('Whether hidden app windows may suspend collaboration.'),
    collabLiveness: z
      .literal('ping')
      .nullable()
      .prefault(null)
      .describe('Advertised collaboration keep-alive protocol, or null when none is advertised.'),
    agentThreads: z
      .boolean()
      .nullable()
      .prefault(null)
      .describe(
        'Whether this brain supports agent threads, or null when support is still unknown.',
      ),
    serverSkillMoves: z
      .boolean()
      .prefault(false)
      .describe('Whether the server handles skill moves.'),
    account: AccountLinksSchema.nullable()
      .prefault(null)
      .describe('Account navigation links, or null when unavailable.'),
    localIdentity: LocalIdentitySchema.nullable()
      .prefault(null)
      .describe('Authenticated local caller identity, or null when unavailable.'),
  })
  .meta({
    id: 'BrainBootstrap',
    description: 'Connection and identity information used to open this brain in an app.',
  });

export type BrainBootstrap = z.output<typeof BrainBootstrapSchema>;
export type BrainBootstrapSource = z.input<typeof BrainBootstrapSchema>;

export { brainBootstrapPath, isBrainBootstrapPath } from '../brain-bootstrap-path.ts';

export const getBrainBootstrap = procedure(
  {
    method: 'GET',
    path: BRAIN_BOOTSTRAP_PATH,
    operationId: 'brains_bootstrap_get',
    summary: 'Get app connection bootstrap',
    description:
      'Returns the connection, identity and runtime information an app needs to open this brain.',
  },
  {
    credentials: 'api-client',
    permission: brainReadPermission,
    stability: 'alpha',
    effect: 'read',
    unlisted: true,
  },
)
  .errors({ NOT_FOUND: {} })
  .input(z.strictObject({ brainId: BrainApiIdSchema }))
  .output(BrainBootstrapSchema);
