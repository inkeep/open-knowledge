import type {
  ContractRouterClient,
  InferContractRouterInputs,
  InferContractRouterOutputs,
  InferSchemaInput,
  InferSchemaOutput,
  ProcedureContract,
  RouterContract,
  Schema,
} from '@orpc/contract';
import type { BRAIN_WRITE_CLIENT_PATHS } from './brain-routes.generated.ts';
import { publicApiContract } from './contract.ts';
import { createContractClient, type PublicApiClientOptions } from './contract-client.ts';
import type { PublicApiValidation } from './forward-compatible.ts';
import type { ReceivedWarning } from './warnings.ts';

type BrainWriteClientPath = (typeof BRAIN_WRITE_CLIENT_PATHS)[number];

type BrainWriteOutput<Output> = Output & { warnings?: ReceivedWarning[] };

type PublicApiClientContract<
  Router extends RouterContract,
  Validation extends PublicApiValidation,
  Path extends string = '',
> =
  Router extends ProcedureContract<infer Input, infer Output, infer Errors>
    ? Path extends BrainWriteClientPath
      ? ProcedureContract<
          Input,
          Schema<InferSchemaInput<Output>, BrainWriteOutput<InferSchemaOutput<Output>>>,
          Errors
        >
      : Router
    : {
        [Key in keyof Router]: Router[Key] extends RouterContract
          ? PublicApiClientContract<
              Router[Key],
              Validation,
              `${Path}${Path extends '' ? '' : '.'}${Key & string}`
            >
          : never;
      };

export type PublicApiClient<Validation extends PublicApiValidation = PublicApiValidation> =
  ContractRouterClient<PublicApiClientContract<typeof publicApiContract, Validation>>;
export type PublicApiInputs = InferContractRouterInputs<typeof publicApiContract>;
export type PublicApiOutputs<Validation extends PublicApiValidation = 'full'> =
  InferContractRouterOutputs<PublicApiClientContract<typeof publicApiContract, Validation>>;

export type InferContractRouterHandlerOutputs<T extends RouterContract> =
  T extends ProcedureContract<infer _Input, infer UOutputSchema, infer _Errors>
    ? InferSchemaInput<UOutputSchema>
    : {
        [K in keyof T]: T[K] extends RouterContract
          ? InferContractRouterHandlerOutputs<T[K]>
          : never;
      };

export type PublicApiHandlerOutputs = InferContractRouterHandlerOutputs<typeof publicApiContract>;

export function createPublicApiClient<Validation extends PublicApiValidation>(
  options: PublicApiClientOptions & { readonly validation: Validation },
): PublicApiClient<Validation> {
  return createContractClient(publicApiContract, options) as PublicApiClient<Validation>;
}

export { paginate } from './paginate.ts';
