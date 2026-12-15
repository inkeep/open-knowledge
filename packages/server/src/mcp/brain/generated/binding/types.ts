import type { RawWriterId } from '../../../../agent-id.ts';
import type { WriterActor } from '../../../../identity/resolve-actor.ts';
import type { RunClientInfo } from '../../../../identity/run-binding.ts';

export interface ForwardedAgentIdentity {
  readonly agentName?: string;
  readonly connectionId?: string;
  readonly connectionType?: string;
}

export interface ForwardedCreator {
  readonly writerId: RawWriterId | undefined;
}

export interface ForwardedCallIdentity extends ForwardedAgentIdentity {
  readonly mcpClient?: RunClientInfo;
  readonly writer?: WriterActor;
}

export interface FederatedApiCall {
  readonly path: readonly string[];
  readonly input: Record<string, unknown>;
  readonly identity?: ForwardedCallIdentity;

  readonly signal: AbortSignal;
}

export interface V1Binding {
  readonly served?: ReadonlySet<string>;
  call(call: FederatedApiCall): Promise<unknown>;
}

export interface V1Host {
  readonly projectId: string;
  readonly served: ReadonlySet<string>;
  fetch(
    request: Request,
    mcpClient?: RunClientInfo,
    writer?: WriterActor,
    creator?: ForwardedCreator,
  ): Promise<Response>;
}
