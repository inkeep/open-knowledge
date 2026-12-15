import { createMcpHandler, type ProtocolEra } from '@modelcontextprotocol/server';
import type { RunClientInfo } from '../../../identity/run-binding.ts';
import {
  handshakeClientOf,
  LEGACY_SESSION_HEADER,
  withHandshakeSession,
} from '../shared/handshake-session.ts';
import { isSubscriptionListen } from '../shared/protocol.ts';
import { buildFederatedMcpServer } from './server.ts';
import type { FederatedBrains, FederatedMcpFetch, FederatedServeOptions } from './types.ts';

export function createFederatedMcpFetch(version: string): FederatedMcpFetch {
  const scopes = new WeakMap<
    Request,
    {
      readonly projects: FederatedBrains;
      readonly options: FederatedServeOptions;
      readonly handshake: RunClientInfo | undefined;
    }
  >();
  const factory = (context: { era: ProtocolEra; requestInfo?: Request }) => {
    const request = context.requestInfo;
    const scope = request === undefined ? undefined : scopes.get(request);
    if (request === undefined || scope === undefined)
      throw new Error('The federated MCP handler built a server for a request it did not carry.');
    return buildFederatedMcpServer(
      version,
      scope.projects,
      request.signal,
      scope.options,
      scope.handshake,
    );
  };
  const handler = createMcpHandler(factory);
  return async (request, body, brains, options = {}) => {
    scopes.set(request, {
      projects: brains,
      options,
      handshake: handshakeClientOf(request.headers.get(LEGACY_SESSION_HEADER)),
    });
    const listen = isSubscriptionListen(body) ? createMcpHandler(factory) : undefined;
    try {
      return withHandshakeSession(
        body,
        await (listen ?? handler).fetch(request, { parsedBody: body }),
      );
    } finally {
      scopes.delete(request);
      await listen?.close().catch(() => undefined);
    }
  };
}
