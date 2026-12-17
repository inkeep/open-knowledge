import { implement } from '@orpc/server';
import { z } from 'zod';
import type { ResolvedClient, ResolvedPrincipal } from '../identity/principal-resolver.ts';
import { getLogger } from '../runtime-logger.ts';
import {
  type BrainCapacityReader,
  type BrainSpaceState,
  type BrainUsageDetails,
  brainSpaceOf,
} from '../storage/brain-capacity.ts';
import {
  type BrainSpaceListPosition,
  type BrainSpaceListRequest,
  type BrainSpaceReader,
  type BrainUsageAsset,
  type BrainUsageDocument,
  breakdownOf,
  spaceListPositionOf,
} from '../storage/brain-space-reader.ts';
import { inboundRequestId } from './boundary.ts';
import type { BrainPublicAuthorization, BrainRequestContext } from './brain-authorization.ts';
import { type BrainFamilyOptions, brainFamily } from './family.ts';
import { causeDetail } from './handler.ts';
import { localV1Routes } from './local-v1-routes.ts';

export interface BrainUsagePublicApiOptions extends BrainFamilyOptions {
  readonly capacity: BrainCapacityReader;
  readonly spaceReader: BrainSpaceReader;
}

interface SpaceReadContext extends BrainRequestContext {
  readonly principal?: ResolvedPrincipal;
  readonly client?: ResolvedClient;
  readonly getAuthorization?: Extract<
    BrainPublicAuthorization,
    { outcome: 'resolved' }
  >['getAuthorization'];
}

const log = getLogger('public-api.usage');

async function logShownToEditor(
  context: SpaceReadContext,
  projectId: string,
  state: Exclude<BrainSpaceState, 'ok'>,
): Promise<void> {
  const requestId = inboundRequestId(context.request);
  let canEdit: boolean;
  try {
    const applied = await context.getAuthorization?.();
    canEdit = applied?.decision.allowed === true && applied.decision.capabilities.canEdit;
  } catch (cause) {
    log.warn(
      { brainId: projectId, requestId, cause: causeDetail(cause) },
      'Storage capacity shown line skipped: project authorization unavailable',
    );
    return;
  }
  if (!canEdit) return;
  log.info(
    {
      event: 'storage.capacity.shown',
      brainId: projectId,
      state,
      principalId: context.principal?.id,
      ...(context.client === undefined ? {} : { clientId: context.client.id }),
      ...(requestId === undefined ? {} : { requestId }),
    },
    'Storage capacity state shown to an editor',
  );
}

async function measuredSpace(reader: BrainSpaceReader): Promise<BrainUsageDetails> {
  const measurement = await reader.measure();
  return { ...brainSpaceOf(measurement.capacity), breakdown: breakdownOf(measurement) };
}

type SpaceListKind = 'documents' | 'assets';

interface SpaceListScope {
  readonly kind: SpaceListKind;
  readonly brainId: string;
}

const SpaceListCursorSchema = z.tuple([
  z.enum(['documents', 'assets']),
  z.int().nonnegative(),
  z.string().min(1),
  z.string().min(1),
]);

function spaceListCursor(
  { kind, brainId }: SpaceListScope,
  { keptBytes, id }: BrainSpaceListPosition,
): string {
  const bytes = new TextEncoder().encode(JSON.stringify([kind, keptBytes, id, brainId]));
  return btoa(String.fromCharCode(...bytes));
}

function spaceListCursorPosition(
  { kind, brainId }: SpaceListScope,
  cursor: string,
): BrainSpaceListPosition | undefined {
  try {
    const parsed = SpaceListCursorSchema.safeParse(
      JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(
          Uint8Array.from(atob(cursor), (character) => character.charCodeAt(0)),
        ),
      ),
    );
    if (parsed.success && parsed.data[0] === kind && parsed.data[3] === brainId)
      return { keptBytes: parsed.data[1], id: parsed.data[2] };
  } catch {}
  return undefined;
}

async function spaceListPage<Item extends BrainUsageDocument | BrainUsageAsset>(
  scope: SpaceListScope,
  input: { readonly cursor?: string; readonly limit: number; readonly includeTotalCount: boolean },
  refuseCursor: (message: string) => Error,
  read: (request: BrainSpaceListRequest) => Promise<Item[]>,
  totalCount: () => Promise<number>,
): Promise<{ items: Item[]; nextCursor: string | null; totalCount?: number }> {
  const after =
    input.cursor === undefined ? undefined : spaceListCursorPosition(scope, input.cursor);
  if (input.cursor !== undefined && after === undefined)
    throw refuseCursor(`This cursor is not a nextCursor from this brain's ${scope.kind} list`);
  const listed = await read({ limit: input.limit + 1, ...(after === undefined ? {} : { after }) });
  const items = listed.slice(0, input.limit);
  const last = items.at(-1);
  return {
    items,
    nextCursor:
      listed.length > items.length && last !== undefined
        ? spaceListCursor(scope, spaceListPositionOf(last))
        : null,
    ...(input.includeTotalCount ? { totalCount: await totalCount() } : {}),
  };
}

export function createBrainUsagePublicApi(options: BrainUsagePublicApiOptions) {
  const family = brainFamily(options);
  const os = implement(localV1Routes.usage.contract).$context<BrainRequestContext>();
  const api = os.use(family.authorized).use(family.owned);
  return family.serve(
    os.router({
      brains: {
        usage: {
          get: api.brains.usage.get.handler(async ({ context, input }) => {
            const space =
              input.includeBreakdown === true
                ? await measuredSpace(options.spaceReader)
                : brainSpaceOf(options.capacity.snapshot());
            if (space.state !== 'ok')
              await logShownToEditor(context, options.projectId, space.state);
            return space;
          }),
          documents: {
            list: api.brains.usage.documents.list.handler(({ input, errors }) =>
              spaceListPage(
                { kind: 'documents', brainId: options.projectId },
                input,
                (message) => errors.BAD_REQUEST({ message }),
                (request) => options.spaceReader.largestDocuments(request),
                () => options.spaceReader.documentCount(),
              ),
            ),
            get: api.brains.usage.documents.get.handler(async ({ input, errors }) => {
              const document = await options.spaceReader.document(input.documentId);
              if (document !== undefined) return document;
              throw errors.NOT_FOUND({
                message: 'Document not found',
                data: { resource: 'document' },
              });
            }),
          },
          assets: {
            list: api.brains.usage.assets.list.handler(({ input, errors }) =>
              spaceListPage(
                { kind: 'assets', brainId: options.projectId },
                input,
                (message) => errors.BAD_REQUEST({ message }),
                (request) => options.spaceReader.largestAssets(request),
                () => options.spaceReader.assetCount(),
              ),
            ),
            get: api.brains.usage.assets.get.handler(async ({ input, errors }) => {
              const asset = await options.spaceReader.asset(input.assetId);
              if (asset !== undefined) return asset;
              throw errors.NOT_FOUND({
                message: 'Uploaded file not found',
                data: { resource: 'asset' },
              });
            }),
          },
        },
      },
    }),
  );
}
