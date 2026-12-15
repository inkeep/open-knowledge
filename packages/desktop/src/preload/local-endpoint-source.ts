import type {
  LocalEndpointRead,
  LocalEndpointSource,
} from '@inkeep/openknowledge-core/shell-bridge';

export interface LocalEndpointHolder {
  readonly source: LocalEndpointSource;
  receive(read: LocalEndpointRead): void;
}

export function createLocalEndpointHolder(
  read: () => Promise<LocalEndpointRead>,
): LocalEndpointHolder {
  let latest: LocalEndpointRead = { state: 'none-yet' };
  let pushed = false;
  let asked = false;
  const listeners = new Set<() => void>();

  const publish = (next: LocalEndpointRead): void => {
    latest = next;
    for (const listener of listeners) listener();
  };

  const askOnce = (): void => {
    if (asked || pushed) return;
    asked = true;
    read().then(
      (answer) => {
        if (!pushed) publish(answer);
      },
      (error: unknown) => {
        console.warn(
          JSON.stringify({
            event: 'local-endpoint-read-failed',
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      },
    );
  };

  return {
    source: {
      current() {
        askOnce();
        return latest;
      },
      subscribe(listener) {
        listeners.add(listener);
        askOnce();
        return () => {
          listeners.delete(listener);
        };
      },
    },
    receive(next) {
      pushed = true;
      publish(next);
    },
  };
}
