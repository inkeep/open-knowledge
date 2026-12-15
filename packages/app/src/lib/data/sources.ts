import {
  classifyPublicApiError,
  type PublicApiClient,
  type PublicApiClientOptions,
  publicApiResponseIssueFields,
  retryAfterMs,
} from '@inkeep/openknowledge-core/public-api';
import { BrainApiUnavailableError, callBrainApi, connectBrainApi } from '@/lib/brain-api-support';
import { type ListPage, nextPageQuery, readListPages } from '@/lib/list-pages';
import { connectPublicApi } from '@/lib/public-api-client';
import {
  publicApiCall,
  warnUnlabelledPublicApiFailure,
  warnUnreadablePublicApiResponse,
} from '@/lib/public-api-failure';
import type { ResourceFetchContext, ResourceParam } from './resource';
import { ResourceError } from './resource-error';

type Procedure = (...args: never[]) => Promise<unknown>;

type ProcedureInput<Selected extends Procedure> = Parameters<Selected>[0];

type ProcedureOutput<Selected extends Procedure> = Awaited<ReturnType<Selected>>;

type V1Connection<Input> = Input extends { readonly brainId: string }
  ? { readonly brainId: string }
  : Readonly<Record<never, never>>;

type PublicApiValidation = PublicApiClientOptions['validation'];

type SourceLoad<T, P extends readonly ResourceParam[]> = (
  context: ResourceFetchContext,
  ...params: P
) => Promise<T>;

export interface V1Source<T, P extends readonly ResourceParam[]> {
  readonly procedure: string;
  readonly effect: 'read' | 'write';
  readonly api: 'project' | 'account';
  readonly load: SourceLoad<T, P>;
}

function cancelled(context: ResourceFetchContext, error: unknown): unknown {
  return context.signal.aborted ? error : null;
}

export function v1LoadFailure(
  context: ResourceFetchContext,
  procedure: string,
  error: unknown,
  retryAfter?: number,
): unknown {
  if (error instanceof ResourceError) return error;
  return cancelled(context, error) ?? v1Failure(procedure, error, retryAfter);
}

export const DIAGNOSTICS_AREA = 'resources';

export function v1Failure(
  procedure: string,
  error: unknown,
  retryAfter: number | undefined,
): ResourceError {
  if (error instanceof BrainApiUnavailableError)
    return new ResourceError(error.message, { status: null, source: 'client' }, { cause: error });
  const classification = classifyPublicApiError(error);
  const { kind, source, status } = classification;
  if (kind === 'malformed-response')
    warnUnreadablePublicApiResponse(
      DIAGNOSTICS_AREA,
      procedure,
      status ?? null,
      publicApiResponseIssueFields(error),
    );
  warnUnlabelledPublicApiFailure(DIAGNOSTICS_AREA, procedure, classification, error);
  const message = error instanceof Error ? error.message : String(error);
  return new ResourceError(
    message,
    { status: status ?? null, source, retryAfterMs: retryAfter },
    { cause: error },
  );
}

export function retryAfterOf(response: Response): number | undefined {
  const wait = retryAfterMs(response.headers.get('Retry-After'), Date.now());
  return wait === undefined ? undefined : Math.max(0, wait);
}

export function v1<Selected extends Procedure, P extends readonly ResourceParam[] = []>(
  select: (api: PublicApiClient) => Selected,
  input: (
    connection: V1Connection<ProcedureInput<Selected>>,
    ...params: P
  ) => ProcedureInput<Selected>,
  { validation = 'except-outputs' }: { readonly validation?: PublicApiValidation } = {},
): V1Source<ProcedureOutput<Selected>, P> {
  const call = publicApiCall(select);
  const api = call.brainScoped ? 'project' : 'account';
  const send = (
    procedure: Selected,
    procedureInput: ProcedureInput<Selected>,
    signal: AbortSignal,
  ): Promise<ProcedureOutput<Selected>> =>
    (
      procedure as unknown as (
        value: ProcedureInput<Selected>,
        options: { readonly signal: AbortSignal },
      ) => Promise<ProcedureOutput<Selected>>
    )(procedureInput, { signal });
  return {
    procedure: call.procedure,
    effect: call.effect,
    api,
    load: async (context, ...params): Promise<ProcedureOutput<Selected>> => {
      let retryAfter: number | undefined;
      const observe = (response: Response) => {
        retryAfter = retryAfterOf(response);
      };
      try {
        if (api === 'project') {
          const connection = await connectBrainApi(validation, { observe });
          return await callBrainApi<Selected, ProcedureOutput<Selected>>(
            call,
            connection,
            (procedure, brainId) =>
              send(
                procedure,
                input({ brainId } as V1Connection<ProcedureInput<Selected>>, ...params),
                context.signal,
              ),
          );
        }
        const client = await connectPublicApi({ validation, observe });
        if (client === undefined)
          throw new ResourceError('No public API client is available in this window', {
            status: null,
            source: 'client',
          });
        return await send(
          call.select(client),
          input({} as V1Connection<ProcedureInput<Selected>>, ...params),
          context.signal,
        );
      } catch (error) {
        throw v1LoadFailure(context, call.procedure, error, retryAfter);
      }
    },
  };
}

type ListProcedure = (...args: never[]) => Promise<ListPage<unknown>>;

type FlatPagedInput<Selected extends Procedure> = 'cursor' extends keyof NonNullable<
  ProcedureInput<Selected>
>
  ? unknown
  : never;

export function v1EveryPage<
  Selected extends ListProcedure,
  P extends readonly ResourceParam[] = [],
>(
  select: (api: PublicApiClient) => Selected,
  input: (
    connection: V1Connection<ProcedureInput<Selected>>,
    ...params: P
  ) => ProcedureInput<Selected> & FlatPagedInput<Selected>,
  options: {
    readonly validation?: PublicApiValidation;
    readonly order?: (
      a: ProcedureOutput<Selected>['items'][number],
      b: ProcedureOutput<Selected>['items'][number],
    ) => number;
  } = {},
): V1Source<ProcedureOutput<Selected>, P> {
  const pageAt = (cursor: string | undefined) =>
    v1(
      select,
      (connection, ...params: P) =>
        Object.assign({}, input(connection, ...params), nextPageQuery(cursor)),
      options,
    );
  const { procedure, effect, api } = pageAt(undefined);
  return {
    procedure,
    effect,
    api,
    load: async (context, ...params) => {
      const { first, items } = await readListPages((cursor) =>
        pageAt(cursor).load(context, ...params),
      );
      return {
        ...first,
        items: options.order === undefined ? items : items.toSorted(options.order),
        nextCursor: null,
      };
    },
  };
}
