import {
  BRAIN_FULL_AGENT_MESSAGE,
  documentOpenLimitDetail,
} from '@inkeep/openknowledge-core/cloud-constants';
import { publicApiContract } from '@inkeep/openknowledge-core/public-api';
import { implement, ORPCError } from '@orpc/server';
import { toBroadcasterKey } from '../agent-id.ts';
import { AgentSessionCapacityError, DocumentClosingError } from '../agent-sessions.ts';
import type { BrainActionAccess } from '../brain-action-authority.ts';
import type { BrainApplication } from '../brain-application.ts';
import {
  applyNamedAssetLinkEdits,
  collectNamedAssetLinkRemovals,
  collectNamedAssetReferenceRewrites,
} from '../brain-asset-reference-rewrite.ts';
import { admittedAssetPath } from '../brain-document-name.ts';
import { BrainOperationError } from '../brain-operation-error.ts';
import { BrainBusyError } from '../brain-work-budget.ts';
import {
  CONCURRENT_OVERWRITE_RETRY_AFTER_SECONDS,
  ConcurrentOverwriteRefusedError,
} from '../concurrent-overwrite-refused-error.ts';
import { isDocumentSettlingLoadError } from '../document-admission.ts';
import type { FolderSyncAdmission } from '../folder-sync/admission.ts';
import { folderSyncRefusalError } from '../folder-sync/refusal.ts';
import { FrontmatterMalformedError } from '../frontmatter-malformed-error.ts';
import {
  AGENT_SESSION_CAPACITY_DETAIL,
  AGENT_SESSION_CAPACITY_RETRY_AFTER_SECONDS,
} from '../http/agent-session-capacity.ts';
import { folderSyncActor, type WriterActor } from '../identity/resolve-actor.ts';
import type { ManagedRenameRewrittenDoc } from '../rename-mappings.ts';
import {
  QuarantinedPageOpenError,
  ResidentLimitError,
  ResidentPageSizeLimitError,
} from '../resident-limit.ts';
import { getLogger } from '../runtime-logger.ts';
import {
  AgentWriteRefusedError,
  QUARANTINED_PAGE_DETAIL,
  QuarantinedDocumentError,
  SEGMENT_REFUSED_ERROR_NAME,
} from '../storage/providers.ts';
import {
  type BrainAbandonedWorkOptions,
  type BrainAuthorizationOptions,
  type BrainRequestContext,
  brainAuthorization,
  brainHandlerOptions,
  brainOwnership,
  createBrainPublicApiHandler,
} from './brain-authorization.ts';
import type { BrainIdOptions } from './brain-id.ts';
import { type BrainCallSemanticsOptions, callSemanticsOf } from './family.ts';
import { type PublicApiErrorFactories, withRetryAfter } from './handler.ts';
import { publicApiOperations } from './host.ts';
import type { OperationContext } from './operations.ts';

type WriteContentArguments = Parameters<BrainApplication['writeContent']>;

export interface BrainAssetLinksPublicApiOptions
  extends BrainIdOptions,
    BrainAuthorizationOptions,
    BrainAbandonedWorkOptions,
    BrainCallSemanticsOptions {
  readonly application: Pick<
    BrainApplication,
    | 'documentReadService'
    | 'docRegistry'
    | 'sessionManager'
    | 'writeContent'
    | 'signal'
    | 'hocuspocus'
    | 'workBudget'
    | 'residentCapacity'
  >;
  readonly folderSync?: Pick<FolderSyncAdmission, 'classify' | 'refusal'>;
}

type LinkEditFailureCode =
  | 'PAYLOAD_TOO_LARGE'
  | 'SERVICE_UNAVAILABLE'
  | 'STORAGE_FULL'
  | 'STORAGE_LIMIT_REACHED'
  | 'FRONTMATTER_MALFORMED'
  | 'CONCURRENT_OVERWRITE_REFUSED'
  | 'TOO_MANY_AGENT_SESSIONS';

const servedContract = { brains: { assetLinks: publicApiContract.brains.assetLinks } };

const log = getLogger('public-api.asset-links');

function admittedAssetPaths(
  errors: PublicApiErrorFactories<'BAD_REQUEST'>,
  paths: readonly { readonly field: string; readonly value: string }[],
): string[] {
  return paths.map(({ field, value }) => {
    try {
      return admittedAssetPath(value);
    } catch (cause) {
      if (cause instanceof BrainOperationError)
        throw errors.BAD_REQUEST({
          message: `${field} (${JSON.stringify(value)}): ${cause.problem.title}`,
          cause,
        });
      throw cause;
    }
  });
}

interface LinkEditFailure {
  readonly code: LinkEditFailureCode;
  readonly message: string;
}

const LINK_EDIT_RETRY_AFTER_SECONDS: Partial<Record<LinkEditFailureCode, number>> = {
  TOO_MANY_AGENT_SESSIONS: AGENT_SESSION_CAPACITY_RETRY_AFTER_SECONDS,
  CONCURRENT_OVERWRITE_REFUSED: CONCURRENT_OVERWRITE_RETRY_AFTER_SECONDS,
};

function failureError(
  failure: LinkEditFailure,
  progress: object,
  failedDoc: string | undefined,
  cause: unknown,
): ORPCError<LinkEditFailureCode, object> {
  const answer = {
    message: failure.message,
    data: { ...progress, ...(failedDoc === undefined ? {} : { failedDoc }) },
    cause,
  };
  const error = new ORPCError(failure.code, answer);
  const retryAfter = LINK_EDIT_RETRY_AFTER_SECONDS[failure.code];
  if (retryAfter !== undefined)
    withRetryAfter(error as Parameters<typeof withRetryAfter>[0], String(retryAfter));
  return error;
}

function editFailure(cause: unknown): LinkEditFailure | undefined {
  if (cause instanceof AgentWriteRefusedError) {
    switch (cause.reason) {
      case 'document-too-large':
        return {
          code: 'PAYLOAD_TOO_LARGE',
          message:
            cause instanceof QuarantinedDocumentError
              ? QUARANTINED_PAGE_DETAIL
              : 'The edit would exceed the document size limit.',
        };
      case 'document-not-registered':
        return {
          code: 'CONCURRENT_OVERWRITE_REFUSED',
          message: 'The document was removed while its links were being edited.',
        };
      case 'document-replaced':
        return {
          code: 'SERVICE_UNAVAILABLE',
          message: 'The document is not available. Retry shortly.',
        };
      case 'project-storage-full':
        return {
          code: 'STORAGE_FULL',
          message: BRAIN_FULL_AGENT_MESSAGE,
        };
      case 'storage-limit-reached':
        return {
          code: 'STORAGE_LIMIT_REACHED',
          message: cause.message,
        };
      default:
        throw new Error(`Unclassified write refusal: ${cause.reason satisfies never}`);
    }
  }
  if (cause instanceof FrontmatterMalformedError)
    return {
      code: 'FRONTMATTER_MALFORMED',
      message: 'The document has malformed frontmatter.',
    };
  if (cause instanceof ConcurrentOverwriteRefusedError)
    return {
      code: 'CONCURRENT_OVERWRITE_REFUSED',
      message: 'The document changed during the edit.',
    };
  if (cause instanceof ResidentPageSizeLimitError)
    return {
      code: 'PAYLOAD_TOO_LARGE',
      message:
        cause instanceof QuarantinedPageOpenError
          ? QUARANTINED_PAGE_DETAIL
          : documentOpenLimitDetail(cause.limit),
    };
  if (cause instanceof AgentSessionCapacityError)
    return { code: 'TOO_MANY_AGENT_SESSIONS', message: AGENT_SESSION_CAPACITY_DETAIL };
  if (
    cause instanceof BrainBusyError ||
    cause instanceof ResidentLimitError ||
    cause instanceof DocumentClosingError ||
    isDocumentSettlingLoadError(cause)
  )
    return {
      code: 'SERVICE_UNAVAILABLE',
      message: 'The brain cannot start this edit yet.',
    };
  if (cause instanceof Error && cause.name === SEGMENT_REFUSED_ERROR_NAME)
    return {
      code: 'SERVICE_UNAVAILABLE',
      message: 'The document storage is temporarily refusing writes.',
    };
  return undefined;
}

export function createBrainAssetLinksPublicApi(options: BrainAssetLinksPublicApiOptions) {
  const os = implement(servedContract).$context<BrainRequestContext>();
  const authorized = brainAuthorization(options);
  const api = os.use(authorized).use(brainOwnership(options)).use(callSemanticsOf(options));
  const writer = (context: OperationContext, resolved: WriterActor | undefined) => {
    const principalId = context.actor.actor.id;
    return {
      attribution: {
        actor: principalId,
        session: crypto.randomUUID(),
        summary: undefined,
        ...(resolved === undefined ? {} : { writer: resolved }),
      },
      sessionKey: toBroadcasterKey(principalId),
    };
  };
  const authorizedWriter = async (actionAccess: BrainActionAccess | undefined) => {
    const authority = await actionAccess?.require();
    return {
      ...options.application,
      writeContent: (...[session, documentPath, attribution, mutate]: WriteContentArguments) =>
        options.application.writeContent(session, documentPath, attribution, mutate, authority),
    };
  };
  const edited = (docs: readonly ManagedRenameRewrittenDoc[]) =>
    docs.map(({ documentPath, rewrites }) => ({ path: documentPath, rewrites }));
  const admitFolderSync = async (context: OperationContext): Promise<WriterActor | undefined> => {
    const { folderSync } = options;
    if (folderSync === undefined) return context.writer;
    const evidence = await folderSync.classify(context.request.headers, context.actor.actor.id);
    const refusal = folderSync.refusal(evidence, 'asset-links');
    if (refusal !== undefined) {
      getLogger('folder-sync').warn(
        { event: 'folder-sync.request.refused', surface: 'asset-links', reason: refusal },
        'A folder sync client was refused a change it may not make through this route',
      );
      throw folderSyncRefusalError(refusal);
    }
    if (context.writer === undefined) return undefined;
    return evidence.purpose === 'daemon-folder-sync'
      ? folderSyncActor(context.writer, evidence.bindingId)
      : context.writer;
  };

  const router = os.router({
    brains: {
      assetLinks: {
        rewrite: api.brains.assetLinks.rewrite.handler(async ({ context, input, errors }) => {
          const resolved = await admitFolderSync(context);
          if (/[\r\n[\]|]/.test(input.toPath))
            throw errors.BAD_REQUEST({
              message: 'toPath must not contain newlines, square brackets or a vertical bar.',
            });
          const [fromPath, toPath] = admittedAssetPaths(errors, [
            { field: 'fromPath', value: input.fromPath },
            { field: 'toPath', value: input.toPath },
          ]);
          if (fromPath === toPath)
            throw errors.BAD_REQUEST({ message: 'The asset path is unchanged.' });
          const { written, skippedDocs } = await applyNamedAssetLinkEdits(
            await authorizedWriter(context.actor.actionAccess),
            writer(context, resolved),
            input.documentPaths,
            (documentPaths) =>
              collectNamedAssetReferenceRewrites(
                options.application,
                { fromPath, toPath },
                documentPaths,
              ),
          );
          const rewrittenDocs = edited(written.rewritten);
          if (!written.ok) {
            const failure = editFailure(written.cause);
            if (failure === undefined) throw written.cause;
            log.warn(
              { code: failure.code, 'doc.name': written.failedPath },
              'Asset link rewrite failed',
            );
            throw failureError(failure, { rewrittenDocs }, written.failedPath, written.cause);
          }
          return { rewrittenDocs, skippedDocs };
        }),
        remove: api.brains.assetLinks.remove.handler(async ({ context, input, errors }) => {
          const resolved = await admitFolderSync(context);
          const assetPaths = [
            ...new Set(
              admittedAssetPaths(
                errors,
                input.paths.map((value, index) => ({ field: `paths[${index}]`, value })),
              ),
            ),
          ];
          const { written, skippedDocs } = await applyNamedAssetLinkEdits(
            await authorizedWriter(context.actor.actionAccess),
            writer(context, resolved),
            input.documentPaths,
            (documentPaths) =>
              collectNamedAssetLinkRemovals(options.application, assetPaths, documentPaths),
          );
          const removedDocs = edited(written.rewritten);
          if (!written.ok) {
            const failure = editFailure(written.cause);
            if (failure === undefined) throw written.cause;
            log.warn(
              { code: failure.code, 'doc.name': written.failedPath },
              'Asset link removal failed',
            );
            throw failureError(failure, { removedDocs }, written.failedPath, written.cause);
          }
          return { removedDocs, skippedDocs };
        }),
      },
    },
  });

  const handler = createBrainPublicApiHandler(router, authorized, brainHandlerOptions(options));
  return publicApiOperations(handler);
}
