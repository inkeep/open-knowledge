import { NameSchema } from '@inkeep/openknowledge-core/public-api/schemas';
import { z } from 'zod';
import type { RunHandWrittenOp } from './types.ts';

export const CREATE_LOCAL = 'create_local';

export const createLocalBranch = z
  .strictObject({
    kind: z.literal(CREATE_LOCAL),
    source: z.enum(['new', 'existing']).meta({
      description:
        '`new` makes a brain in a folder that is missing or empty, making the folder when it is missing; `existing` imports a folder that already has files.',
    }),
    folder: z.string().min(1).meta({
      description:
        'The folder on this computer: an absolute path, or one starting with `~/` for the home folder. A relative path resolves against the folder this connection started in and is refused when the connection has none, so pass an absolute path.',
    }),
    name: NameSchema.optional().meta({
      description: "The brain's display name. Defaults to the folder's name.",
    }),
  })
  .meta({
    description:
      'Make a brain in a folder on this computer, kept there as files. Run it only when the user asks for a brain on this computer; `create` makes an OpenKnowledge Cloud brain in a workspace instead. When the user does not say where, use a new folder named after the brain inside the user\'s Documents folder, in `OpenKnowledge/<name>`, with `source: "new"`. Safe to repeat: a folder that is already a brain answers with that brain and changes nothing',
  });

export type CreateLocalOp = z.infer<typeof createLocalBranch>;

const brain = z.object({
  id: z.string().describe('Identifier for matching a brain; it is not accepted as `brain`.'),
  name: z
    .string()
    .describe(
      'The brain’s display name, which people see. It is not accepted as `brain`; pass `alias` or `qualifiedName`.',
    ),
  alias: z
    .string()
    .describe('The brain’s short name on this computer, accepted as `brain` on the other tools.'),
  qualifiedName: z.string().describe('Pass it as `brain` to the other tools.'),
  folder: z.string(),
});

const output = z
  .discriminatedUnion('result', [
    z.object({
      result: z.literal('created').describe('The brain was made.'),
      folder: z.string(),
      brain,
    }),
    z.object({
      result: z
        .literal('already-a-brain')
        .describe('The folder was already a brain, and nothing changed.'),
      folder: z.string(),
      brain,
      message: z
        .string()
        .optional()
        .describe(
          'Present when the request gave a `name` the brain does not have: that name was not applied, and the brain keeps the one in `brain.name`. Change it with `brains update`.',
        ),
    }),
    z.object({
      result: z
        .literal('opening')
        .describe(
          'The brain is still opening, such as while its first import runs; read it with `brains` again shortly.',
        ),
      folder: z.string(),
      brain: brain.optional(),
      message: z.string(),
    }),
  ])
  .meta({ description: 'The local brain made or found in `folder`.' });

export const brainsCreateLocal: RunHandWrittenOp = {
  op: CREATE_LOCAL,
  effect: 'create',
  localOnly: {
    toolDescription:
      '`create_local` makes a brain in a folder on this computer, a new one or an existing folder of notes, when the user asks for one there; `create` makes a Cloud brain.',
  },
  branch: createLocalBranch,
  output,
  bind: (runners) => runners.createLocal,
};
