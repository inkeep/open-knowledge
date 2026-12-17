import {
  AccessCurrentEtagSchema,
  DOCUMENT_ACCESS_NOT_FOUND_MESSAGE,
  type DocumentAccessServiceChangeInput,
  listPublicApiProcedures,
  publicApiContract,
  publicDocumentAccessAdded,
  publicDocumentAccessEntry,
  publicDocumentAccessList,
  publicDocumentAccessRemoved,
  publicDocumentGeneralAccessChange,
} from '@inkeep/openknowledge-core/public-api';
import { implement, ORPCError, type ORPCErrorConstructorMap } from '@orpc/server';
import { z } from 'zod';
import { ifMatchSatisfied } from '../asset-conditional.ts';
import type { BrainActionAccess, DocumentRequestAccess } from '../brain-action-authority.ts';
import { admissiblePath } from '../brain-document-name.ts';
import { requireEffectiveDocumentAuthority } from '../document-action-authority.ts';
import { parseDocId } from '../storage/doc-id.ts';
import type { DocumentReadService } from '../storage/document-read-service.ts';
import type { DocRegistry } from '../storage/providers.ts';
import {
  type BrainAbandonedWorkOptions,
  type BrainAuthorizationOptions,
  type BrainRequestContext,
  brainAuthorization,
  brainOwnership,
  createBrainPublicApiHandler,
} from './brain-authorization.ts';
import type { BrainIdOptions } from './brain-id.ts';
import { BRAIN_NOT_FOUND_MESSAGE } from './brain-ownership.ts';
import { type BrainCallSemanticsOptions, callSemanticsOf } from './family.ts';
import { ifMatchHeader } from './handler.ts';
import { publicApiOperations } from './host.ts';

export const DOCUMENT_ACCESS_OPERATION_IDS: readonly string[] = listPublicApiProcedures({
  operation0: publicApiContract.brains.documents.access.list,
  operation1: publicApiContract.brains.documents.access.add,
  operation2: publicApiContract.brains.documents.access.get,
  operation3: publicApiContract.brains.documents.access.remove,
  operation4: publicApiContract.brains.documents.access.update,
}).map((entry) => entry.route.operationId);

type AccessChangeErrors = ORPCErrorConstructorMap<
  (typeof publicApiContract.brains.documents.access.update)['~orpc']['errorMap']
>;

function accessConditions(signal: AbortSignal | undefined, ifMatch: string) {
  return ifMatchSatisfied(ifMatchHeader(signal), ifMatch, true)
    ? { ifMatch }
    : { ifMatch, ifMatchHeaderMismatch: true as const };
}

async function refusingChanges<T>(
  errors: Pick<AccessChangeErrors, 'PRECONDITION_FAILED'>,
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await work();
  } catch (cause) {
    if (cause instanceof ORPCError && !cause.defined && cause.code === 'PRECONDITION_FAILED') {
      const current = AccessCurrentEtagSchema.safeParse(cause.data);
      if (current.success)
        throw errors.PRECONDITION_FAILED({ message: cause.message, data: current.data, cause });
    }
    throw cause;
  }
}

const RequestedDocumentSchema = z.union([
  z.looseObject({ documentId: z.string() }).transform((input) => input.documentId),
  z
    .looseObject({ params: z.looseObject({ documentId: z.string() }) })
    .transform((input) => input.params.documentId),
]);

function requestedDocumentId(input: unknown): string | undefined {
  const parsed = RequestedDocumentSchema.safeParse(input);
  return parsed.success ? parsed.data : undefined;
}

export function createDocumentAccessPublicApi(
  options: BrainAuthorizationOptions &
    BrainCallSemanticsOptions &
    BrainIdOptions &
    Pick<BrainAbandonedWorkOptions, 'capacity'> & {
      registry: Pick<DocRegistry, 'idForPath'> & Partial<Pick<DocRegistry, 'pathForId'>>;
      documents: Pick<DocumentReadService, 'exists'>;
      contentScopeOf?: (documentPath: string) => 'in-scope' | 'retired' | 'out-of-scope';
    },
) {
  const os = implement({
    brains: { documents: { access: publicApiContract.brains.documents.access } },
  }).$context<BrainRequestContext>();
  const authorized = brainAuthorization(options, DOCUMENT_ACCESS_OPERATION_IDS);
  const api = os
    .use(authorized)
    .use(brainOwnership(options))
    .use(callSemanticsOf(options))
    .use(async ({ next, errors, context }, input: unknown) => {
      try {
        return await next();
      } catch (cause) {
        if (
          cause instanceof ORPCError &&
          cause.code === 'NOT_FOUND' &&
          context.resourceAccess?.scope === 'documents' &&
          !(await opensDocument(context.resourceAccess, context.actor.actionAccess, input))
        )
          throw errors.NOT_FOUND({
            message: BRAIN_NOT_FOUND_MESSAGE,
            data: { resource: 'brain' },
            cause,
          });
        throw cause;
      }
    });
  const opensDocument = async (
    access: Extract<DocumentRequestAccess, { scope: 'documents' }>,
    brainAccess: BrainActionAccess | undefined,
    input: unknown,
  ): Promise<boolean> => {
    const documentId = requestedDocumentId(input);
    if (documentId === undefined) return false;
    try {
      await requireEffectiveDocumentAuthority(
        access,
        brainAccess,
        () =>
          target(documentId)
            ? { documentId, exists: true }
            : { documentId: undefined, exists: false },
        'can_view',
      );
      return true;
    } catch (error) {
      if (error instanceof ORPCError && error.code === 'NOT_FOUND') return false;
      throw error;
    }
  };
  const target = (documentId: string) => {
    const path = options.registry.pathForId?.(parseDocId(documentId));
    const admitted = path ? admissiblePath(path) : null;
    if (
      !admitted ||
      options.registry.idForPath(admitted) !== documentId ||
      !options.documents.exists(admitted) ||
      (options.contentScopeOf?.(admitted) ?? 'in-scope') !== 'in-scope'
    )
      return false;
    return true;
  };
  const service = (context: BrainRequestContext, documentId: string, includeDeleted = false) => {
    if (!context.documentAccessService)
      throw new ORPCError('NOT_FOUND', {
        message: 'Document access is unavailable on this server',
      });
    const targetMissing = !target(documentId);
    if (targetMissing && !includeDeleted)
      throw new ORPCError('NOT_FOUND', { message: DOCUMENT_ACCESS_NOT_FOUND_MESSAGE });
    return { access: context.documentAccessService, targetMissing };
  };
  const checkWriteAvailability = async (
    context: BrainRequestContext & { readonly resourceAccess?: DocumentRequestAccess | undefined },
    input: DocumentAccessServiceChangeInput,
  ) => {
    const access = context.resourceAccess?.documentAccess;
    if (access?.assertAvailable === undefined) return;
    const service = context.documentAccessService;
    if (!service?.authorizeChange) throw new ORPCError('SERVICE_UNAVAILABLE');
    await service.authorizeChange(input);
    access.assertAvailable();
  };
  const router = os.router({
    brains: {
      documents: {
        access: {
          list: api.brains.documents.access.list.handler(async ({ input, context }) => {
            const { access, targetMissing } = service(
              context,
              input.documentId,
              input.includeDeleted,
            );
            return publicDocumentAccessList(
              await access.list({
                documentId: input.documentId,
                cursor: input.cursor,
                limit: input.limit,
                includeTotalCount: input.includeTotalCount,
                ...(targetMissing ? { targetMissing: true } : {}),
              }),
            );
          }),
          add: api.brains.documents.access.add.handler(async ({ input, context }) => {
            const { access } = service(context, input.documentId);
            const change = { kind: 'add' as const, ...input };
            const { brainId: _brainId, ...request } = change;
            await checkWriteAvailability(context, request);
            return publicDocumentAccessAdded(await access.change(request));
          }),
          get: api.brains.documents.access.get.handler(async ({ input, context }) => {
            const { access, targetMissing } = service(
              context,
              input.documentId,
              input.includeDeleted,
            );
            return publicDocumentAccessEntry(
              await access.get({
                documentId: input.documentId,
                userId: input.userId,
                ...(targetMissing ? { targetMissing: true } : {}),
              }),
            );
          }),
          update: api.brains.documents.access.update.handler(({ input, context, errors, signal }) =>
            refusingChanges(errors, async () => {
              const change = {
                kind: 'general' as const,
                documentId: input.documentId,
                ...accessConditions(signal, input.ifMatch),
                generalAccess: input.generalAccess,
              };
              const { access, targetMissing } = service(
                context,
                input.documentId,
                input.generalAccess === 'restricted',
              );
              const request = targetMissing ? { ...change, targetMissing } : change;
              await checkWriteAvailability(context, request);
              return publicDocumentGeneralAccessChange(await access.setGeneralAccess(request));
            }),
          ),
          remove: api.brains.documents.access.remove.handler(({ input, context, errors, signal }) =>
            refusingChanges(errors, async () => {
              if (!context.documentAccessService) throw new ORPCError('NOT_FOUND');
              const request = {
                kind: 'remove' as const,
                documentId: input.params.documentId,
                userId: input.params.userId,
                ...accessConditions(signal, input.query.ifMatch),
                targetMissing: !target(input.params.documentId),
              };
              await checkWriteAvailability(context, request);
              const removal = await context.documentAccessService.remove(request);
              return publicDocumentAccessRemoved(removal);
            }),
          ),
        },
      },
    },
  });
  return publicApiOperations(
    createBrainPublicApiHandler(
      router,
      authorized,
      options.capacity === undefined ? {} : { capacity: options.capacity },
    ),
  );
}
