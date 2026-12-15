import type { DeviceSettingValue } from '@inkeep/openknowledge-core/settings';

interface ServerDiagnosticsDependencies {
  findServers(): Promise<readonly string[]>;
  readRecording(): Promise<DeviceSettingValue<'diagnostics.record'> | undefined>;
  send(lockDir: string, record: boolean, signal: AbortSignal): Promise<void>;
  onFailure(error: unknown): void;
}

const RECORDING_REQUEST_TIMEOUT_MS = 5_000;

export function deliverServerDiagnostics({
  findServers,
  readRecording,
  send,
  onFailure,
}: ServerDiagnosticsDependencies) {
  const lifetime = new AbortController();
  const sendRecording = async (server: string, record: boolean) => {
    const deadline = new AbortController();
    const timer = setTimeout(
      () => deadline.abort(new DOMException('Recording request timed out', 'TimeoutError')),
      RECORDING_REQUEST_TIMEOUT_MS,
    );
    try {
      await send(server, record, AbortSignal.any([lifetime.signal, deadline.signal]));
    } finally {
      clearTimeout(timer);
    }
  };
  let active: Promise<void> | undefined;
  let pending = false;
  const deliver = async () => {
    try {
      while (pending && !lifetime.signal.aborted) {
        pending = false;
        try {
          const record = await readRecording();
          if (record === undefined) continue;
          const servers = await findServers();
          if (lifetime.signal.aborted) return;
          if (pending) continue;
          await Promise.all(servers.map((server) => sendRecording(server, record)));
        } catch (error) {
          if (!lifetime.signal.aborted) onFailure(error);
        }
      }
    } finally {
      active = undefined;
    }
  };
  return {
    changed() {
      if (lifetime.signal.aborted) return;
      pending = true;
      if (active) return active;
      active = deliver();
      return active;
    },
    async close() {
      lifetime.abort();
      await active;
    },
  };
}
