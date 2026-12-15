import { SearchRefusedError } from '@inkeep/openknowledge-core/public-api';
import { SearchIndexBuildingError } from '@inkeep/openknowledge-core/public-api/search-refused';
import { implement, ORPCError } from '@orpc/server';
import { BRAIN_OPENING_RETRY_AFTER_SECONDS, BrainOpenRefusal } from '../brain-open-refusal.ts';
import type { SearchService } from '../services/search.ts';
import { inboundRequestId } from './boundary.ts';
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
import {
  logExpectedRefusalAtInfo,
  PUBLIC_API_DEFAULT_RETRY_AFTER_SECONDS,
  publicApiRemainingMs,
  withoutRetryAfter,
  withRetryAfter,
} from './handler.ts';
import { publicApiOperations } from './host.ts';
import { localV1Routes } from './local-v1-routes.ts';

export interface BrainSearchPublicApiOptions
  extends BrainIdOptions,
    BrainAuthorizationOptions,
    BrainAbandonedWorkOptions {
  readonly search: Pick<SearchService, 'buildSearchResponse'> | undefined;
}

const reportBuildingRefusal = logExpectedRefusalAtInfo(
  (failure) =>
    failure.cause instanceof ORPCError && failure.cause.code === 'DERIVED_INDEX_BUILDING',
  'Public API search refused while the index builds',
);

type SearchFailure = Parameters<typeof reportBuildingRefusal>[0];

function refusedForOpen(failure: SearchFailure): boolean {
  return failure.cause instanceof ORPCError && failure.cause.cause instanceof BrainOpenRefusal;
}

const reportSearchFailure = logExpectedRefusalAtInfo(
  refusedForOpen,
  'Public API search refused because the brain did not finish opening',
  reportBuildingRefusal,
);

export function createBrainSearchPublicApi(options: BrainSearchPublicApiOptions) {
  const os = implement(localV1Routes.search.contract).$context<BrainRequestContext>();
  const authorized = brainAuthorization(options);
  const api = os.use(authorized).use(brainOwnership(options));
  const router = os.router({
    brains: {
      search: api.brains.search.handler(async ({ input, errors, signal, context }) => {
        if (!options.search)
          throw withoutRetryAfter(
            errors.SERVICE_UNAVAILABLE({ message: 'Project search unavailable' }),
          );
        try {
          return await options.search.buildSearchResponse({
            query: input.query,
            intent: input.intent ?? 'full_text',
            ranking: input.ranking,
            scopes: input.scopes,
            limit: input.limit,
            signal,
            remainingMs: () => publicApiRemainingMs(signal),
            requestId: inboundRequestId(context.request),
          });
        } catch (error) {
          if (error instanceof SearchIndexBuildingError)
            throw withRetryAfter(
              errors.DERIVED_INDEX_BUILDING({
                message: error.message,
                cause: error,
                data: { retryAfterSeconds: Number(PUBLIC_API_DEFAULT_RETRY_AFTER_SECONDS) },
              }),
              PUBLIC_API_DEFAULT_RETRY_AFTER_SECONDS,
            );
          if (error instanceof BrainOpenRefusal) {
            const refused = errors.SERVICE_UNAVAILABLE({ message: error.message, cause: error });
            if (error.lasting) throw withoutRetryAfter(refused);
            throw withRetryAfter(refused, String(BRAIN_OPENING_RETRY_AFTER_SECONDS));
          }
          if (!(error instanceof SearchRefusedError)) throw error;
          throw errors.SEARCH_TOO_BROAD({
            message: error.message,
            cause: error,
            data: error.reason === undefined ? {} : { limit: error.reason },
          });
        }
      }),
    },
  });
  const handler = createBrainPublicApiHandler(router, authorized, {
    ...brainHandlerOptions(options),
    onFailure: reportSearchFailure,
  });
  return publicApiOperations(handler);
}
