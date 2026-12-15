import type { Router } from '@orpc/server';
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
import type { PublicApiHandlerOptions, PublicApiServedProcedures } from './handler.ts';
import { type PublicApiOperations, publicApiOperations } from './host.ts';
import type { LocalCallSemantics } from './local-call-semantics.ts';
import { withoutLocalCallSemantics } from './without-local-call-semantics.ts';

export interface BrainCallSemanticsOptions {
  readonly semantics?: LocalCallSemantics;
}

export type BrainFamilyOptions = BrainIdOptions &
  BrainAuthorizationOptions &
  BrainAbandonedWorkOptions &
  BrainCallSemanticsOptions;

export function callSemanticsOf(options: BrainCallSemanticsOptions): LocalCallSemantics {
  return options.semantics ?? withoutLocalCallSemantics;
}

export function brainFamily(options: BrainFamilyOptions, notFoundData?: unknown) {
  const authorized = brainAuthorization(options);
  return {
    authorized,
    owned: brainOwnership(options, notFoundData),
    semantics: callSemanticsOf(options),
    serve: (
      router: Router<BrainRequestContext>,
      handlerOptions: Pick<
        PublicApiHandlerOptions<BrainRequestContext>,
        'onFailure' | 'maxBodyBytes'
      > = {},
    ): PublicApiOperations & PublicApiServedProcedures =>
      publicApiOperations(
        createBrainPublicApiHandler(router, authorized, {
          ...brainHandlerOptions(options),
          ...handlerOptions,
        }),
      ),
  };
}
