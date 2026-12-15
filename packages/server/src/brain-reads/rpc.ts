import {
  type BrainReadClient,
  brainReadsContract,
  createCompleteBrainReadClient,
} from '@inkeep/openknowledge-core/brain-reads';
import { createRouterClient, implement } from '@orpc/server';
import { RPCHandler } from '@orpc/server/fetch';
import { RequestLimitHandlerPlugin } from '@orpc/server/plugins';
import type { BrainReadService } from './service.ts';

export function createBrainReadRouter(service: BrainReadService) {
  const contract = implement(brainReadsContract);
  return contract.router({
    listProjectEntries: contract.listProjectEntries.handler(({ input, signal }) =>
      service.listProjectEntries(input, { signal }),
    ),
    readDocumentTexts: contract.readDocumentTexts.handler(({ input, signal }) =>
      service.readDocumentTexts(input, { signal }),
    ),
    streamDocumentTexts: contract.streamDocumentTexts.handler(({ input, signal }) =>
      service.streamDocumentTexts(input, { signal }),
    ),
    getDocumentMetadata: contract.getDocumentMetadata.handler(({ input, signal }) =>
      service.getDocumentMetadata(input, { signal }),
    ),
    findDocumentsPossiblyContainingText: contract.findDocumentsPossiblyContainingText.handler(
      ({ input, signal }) => service.findDocumentsPossiblyContainingText(input, { signal }),
    ),
  });
}

export function createBrainReadRpcHandler(service: BrainReadService) {
  return new RPCHandler(createBrainReadRouter(service), {
    plugins: [new RequestLimitHandlerPlugin({ maxBodySize: 64 * 1024 })],
  });
}

export function createBrainReadRouterClient(service: BrainReadService): BrainReadClient {
  return createCompleteBrainReadClient(createRouterClient(createBrainReadRouter(service)));
}
