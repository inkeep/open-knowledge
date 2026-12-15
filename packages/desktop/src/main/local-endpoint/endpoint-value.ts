import type { BackgroundHostStatus } from '@inkeep/openknowledge-core/desktop-bridge';
import type { LocalEndpointRead } from '@inkeep/openknowledge-core/shell-bridge';
import type { LocalEndpointRead as HostEndpointRead } from '../background/client/host-client.ts';
import type { DeliveredLocalEndpointCertificate } from '../local-endpoint-certificate-pin.ts';

export interface EndpointHost {
  status(): BackgroundHostStatus;
  onStatus(listener: (status: BackgroundHostStatus) => void): () => void;
  localEndpoint(): Promise<HostEndpointRead>;
}

export interface LocalEndpointValueDeps {
  readonly host: EndpointHost;
  readonly push: (value: LocalEndpointRead) => void;
}

export interface LocalEndpointValue {
  current(): LocalEndpointRead;
  deliveredCertificate(): DeliveredLocalEndpointCertificate;
  statusForWindows(): BackgroundHostStatus;
  onStatusForWindows(listener: (status: BackgroundHostStatus) => void): () => void;
  dispose(): void;
}

const NONE_YET: LocalEndpointRead = { state: 'none-yet' };

function sameRead(a: LocalEndpointRead, b: LocalEndpointRead): boolean {
  if (a.state !== 'available' || b.state !== 'available') return a.state === b.state;
  return a.endpoint.origin === b.endpoint.origin && a.endpoint.capability === b.endpoint.capability;
}

export function windowStatusOf(
  host: BackgroundHostStatus,
  endpoint: LocalEndpointRead,
): BackgroundHostStatus {
  return host === 'running' && endpoint.state === 'unavailable' ? 'shutdown-unconfirmed' : host;
}

export function createLocalEndpointValue(deps: LocalEndpointValueDeps): LocalEndpointValue {
  let current = NONE_YET;
  let delivered: DeliveredLocalEndpointCertificate = null;
  let reads = 0;
  let windowStatus = windowStatusOf(deps.host.status(), current);
  const statusListeners = new Set<(status: BackgroundHostStatus) => void>();

  const settleWindowStatus = () => {
    const next = windowStatusOf(deps.host.status(), current);
    if (next === windowStatus) return;
    windowStatus = next;
    for (const listener of statusListeners) listener(next);
  };

  const publish = (next: LocalEndpointRead) => {
    if (!sameRead(current, next)) {
      current = next;
      deps.push(next);
    }
    settleWindowStatus();
  };

  const follow = async (status: BackgroundHostStatus) => {
    const read = ++reads;
    settleWindowStatus();
    if (status !== 'running') {
      publish(NONE_YET);
      return;
    }
    const answer = await deps.host.localEndpoint();
    if (read !== reads) return;
    switch (answer.state) {
      case 'available': {
        const { origin, capability, fingerprint256, offersStartAtLogin } = answer.endpoint;
        delivered = { fingerprint256 };
        publish({ state: 'available', endpoint: { origin, capability, offersStartAtLogin } });
        return;
      }
      case 'unavailable':
        publish({ state: 'unavailable' });
        return;
      case 'none-yet':
        publish(NONE_YET);
        return;
    }
  };

  const stop = deps.host.onStatus((status) => void follow(status));
  void follow(deps.host.status());

  return {
    current: () => current,
    deliveredCertificate: () => delivered,
    statusForWindows: () => windowStatus,
    onStatusForWindows(listener) {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
    dispose() {
      reads += 1;
      stop();
      statusListeners.clear();
    },
  };
}
