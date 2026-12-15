import type {
  ContractRouterClient,
  InferContractRouterInputs,
  InferContractRouterOutputs,
} from '@orpc/contract';
import type { InferContractRouterHandlerOutputs } from '../public-api/client.ts';
import {
  createContractClient,
  type PublicApiClientOptions,
} from '../public-api/contract-client.ts';
import { type localEndpointContract, localServerContract } from './contract.ts';

export type LocalApiClient = ContractRouterClient<typeof localServerContract>;
export type LocalEndpointClient = ContractRouterClient<typeof localEndpointContract>;
export type LocalApiInputs = InferContractRouterInputs<typeof localServerContract>;
export type LocalApiOutputs = InferContractRouterOutputs<typeof localServerContract>;
export type LocalApiHandlerOutputs = InferContractRouterHandlerOutputs<typeof localServerContract>;
export type LocalEndpointInputs = InferContractRouterInputs<typeof localEndpointContract>;
export type LocalEndpointHandlerOutputs = InferContractRouterHandlerOutputs<
  typeof localEndpointContract
>;

export type LocalApiClientOptions = Omit<
  PublicApiClientOptions,
  'basePath' | 'token' | 'connection'
>;

export function createLocalApiClient(options: LocalApiClientOptions): LocalApiClient {
  return createContractClient(localServerContract, {
    ...options,
    connection: 'relay',
    headers: { accept: 'application/json', ...options.headers },
  });
}
