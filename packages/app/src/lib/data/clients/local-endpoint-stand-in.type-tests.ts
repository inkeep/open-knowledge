import type { StandInRelay } from './local-endpoint-stand-in.test-helper';

export function theEndpointClosesARelayedSocketOnlyWithItsOwnCodes(relay: StandInRelay): void {
  relay.closeFromEndpoint(1001);
  relay.closeFromEndpoint(1014);
  // @ts-expect-error the endpoint closes a relayed socket only with its own two codes, never with the Cloud's
  relay.closeFromEndpoint(4403);
}
