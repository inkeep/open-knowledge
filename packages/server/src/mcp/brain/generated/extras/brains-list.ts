import { listPublicApiProcedures, publicApiContract } from '@inkeep/openknowledge-core/public-api';
import { z } from 'zod';
import { federatedBrainsOutputSchema } from '../../federated/catalog.ts';
import type { ToolError } from '../../shared/schemas.ts';
import type { RunHandWrittenOp } from './types.ts';

const BRAINS_LIST = 'brains_list';

const listBrains = listPublicApiProcedures(publicApiContract).find(
  ({ route }) => route.operationId === BRAINS_LIST,
);
if (!(listBrains?.input instanceof z.ZodObject) || !(listBrains.output instanceof z.ZodObject))
  throw new Error(`${BRAINS_LIST} needs an object input and output.`);

const pageFields: Record<string, z.ZodType> = Object.fromEntries(
  Object.entries(listBrains.input.shape).map(([name, field]) => [
    name,
    field instanceof z.ZodDefault
      ? z.optional(field.unwrap()).meta({ ...field.meta(), default: field.def.defaultValue })
      : field.optional(),
  ]),
);
const WORKSPACE_PAGE_FIELDS = Object.keys(pageFields).filter((name) => name !== 'workspaceId');

export function listsWorkspaceBrains(args: Record<string, unknown>): boolean {
  const op = args.op;
  return (
    typeof op === 'object' &&
    op !== null &&
    'kind' in op &&
    op.kind === 'list' &&
    'workspaceId' in op
  );
}

function unscopedPageFields(args: Record<string, unknown>): readonly string[] {
  const op = args.op;
  if (typeof op !== 'object' || op === null || listsWorkspaceBrains(args)) return [];
  return WORKSPACE_PAGE_FIELDS.filter((field) => field in op);
}

export function unscopedPagingError(args: Record<string, unknown>): ToolError | undefined {
  const stray = unscopedPageFields(args);
  if (stray.length === 0) return undefined;
  return {
    code: 'invalid-request',
    message: `${stray.map((field) => `\`${field}\``).join(', ')} page the brains of one workspace: pass \`workspaceId\` too.`,
    retryable: false,
  };
}

export const brainsListOnThisComputer: RunHandWrittenOp = {
  op: 'list',
  standsFor: BRAINS_LIST,
  branch: z.strictObject({ kind: z.literal('list') }).meta({
    description:
      'List the brains reachable through this connection, local and Cloud, the same as no op; with `brain`, mark that brain `pinned` for this call. A `qualifiedName` that starts with `this-device/` is a brain kept only on this computer; any other is `<workspace>/<name>`, a Cloud brain',
  }),
  output: federatedBrainsOutputSchema,
  bind: (runners) => runners.list,
};

export const brainsList: RunHandWrittenOp = {
  op: 'list',
  standsFor: BRAINS_LIST,
  branch: z.strictObject({ kind: z.literal('list'), ...pageFields }).meta({
    description:
      "List the brains reachable through this connection, local and Cloud, the same as no op; with `brain`, mark that brain `pinned` for this call. With `workspaceId`, list instead the Cloud brains you can open in that workspace as `items`, a page at a time, plus any still being set up or reopening for you, which have no role and cannot be opened until their `status` is `ready`; `includeUsage` adds each one's `usage`: `documentStorage` and `assetStorage`, whose sum can be less than the workspace total `workspaces` `get` gives, and the brain's own limits and totals (`databaseStorage`, `retainedAssetStorage`, `historyStorage`, `trashStorage`). An item's `name` is its display name: pass its `id` as `brain`. It lists the newest first; `sortBy` `lastOpenedAt` puts the brains you opened most recently first and `size`, `documentStorage` or `assetStorage` the largest first, and `sortOrder` `asc` puts the oldest or smallest first; under `lastOpenedAt`, never-opened brains stay last either way. A `cursor` sent without the `sortBy` and `sortOrder` that issued it is refused with `400` `CURSOR_MISMATCH`. For the five largest send `sortBy` `size` with `limit` 5, and follow `nextCursor` only until you have five, sending it as `cursor` with the same `sortBy` and `sortOrder`. `cursor`, `limit`, `includeTotalCount`, `includeUsage`, `sortBy` and `sortOrder` apply only with `workspaceId`, and `brain` is refused with it",
  }),
  output: federatedBrainsOutputSchema.extend(listBrains.output.partial().shape),
  bind: (runners) => async (args, context) => {
    if (listsWorkspaceBrains(args)) {
      const [{ runFederatedApiOperation }, { apiOperationsOf }] = await Promise.all([
        import('../binding/cloud-api.ts'),
        import('../tools/operations.ts'),
      ]);
      const ops = apiOperationsOf('brains').filter(
        ({ route }) => route.operationId === BRAINS_LIST,
      );
      return runFederatedApiOperation(
        { name: 'brains', ops },
        args,
        context.projects,
        context.signal,
        context.relay,
        context,
      );
    }
    const stray = unscopedPagingError(args);
    if (stray) {
      const { toolResult } = await import('../../shared/tool-result.ts');
      return toolResult({ error: stray });
    }
    return runners.list(args, context);
  },
};
