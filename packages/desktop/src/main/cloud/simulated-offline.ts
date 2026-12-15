import {
  SIMULATED_OFFLINE_REQUEST,
  SimulatedOfflineReplySchema,
  type SimulatedOfflineRequest,
} from '@inkeep/openknowledge-core/server';
import type { HostAnswer } from '../background/client/host-client.ts';

declare const __OK_SIMULATE_OFFLINE__: string | undefined;

const SIMULATE_OFFLINE_ENV = 'OK_DESKTOP_SIMULATE_OFFLINE';

export function simulateOfflineAvailable(input: {
  readonly packaged: boolean;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly builtIn?: boolean;
}): boolean {
  const builtIn =
    input.builtIn ??
    (typeof __OK_SIMULATE_OFFLINE__ === 'string' && __OK_SIMULATE_OFFLINE__ === '1');
  return !input.packaged || builtIn || input.env[SIMULATE_OFFLINE_ENV] === '1';
}

export interface SimulatedOfflineSwitch {
  readonly enabled: boolean;
  refresh(): Promise<void>;
  setEnabled(enabled: boolean): Promise<void>;
}

export function createSimulatedOfflineSwitch(deps: {
  readonly ask: (kind: string, params: SimulatedOfflineRequest) => Promise<HostAnswer>;
  readonly logger: { warn(record: Record<string, unknown>, message: string): void };
}): SimulatedOfflineSwitch {
  let enabled = false;

  const send = async (request: SimulatedOfflineRequest): Promise<void> => {
    let answer: HostAnswer;
    try {
      answer = await deps.ask(SIMULATED_OFFLINE_REQUEST, request);
    } catch (error) {
      deps.logger.warn(
        { err: error },
        'the background process refused the Simulate Offline request',
      );
      return;
    }
    const reply = answer.answered ? SimulatedOfflineReplySchema.safeParse(answer.reply) : null;
    if (reply?.success !== true) {
      deps.logger.warn(
        { answered: answer.answered },
        'the background process gave no Simulate Offline value',
      );
      return;
    }
    enabled = reply.data.enabled;
  };

  return {
    get enabled() {
      return enabled;
    },
    refresh: () => send({}),
    setEnabled: (next) => send({ enabled: next }),
  };
}
