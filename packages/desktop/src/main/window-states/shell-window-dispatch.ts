import {
  type LocalEndpointRead,
  ShellWindowRequestSchema,
  type ShellWindowResult,
} from '@inkeep/openknowledge-core/shell-bridge';
import type { IpcMainInvokeEvent } from 'electron';
import type { RequestChannels } from '../../shared/ipc-channels.ts';
import { type ShellWindowRegistry, senderWindow } from './registry.ts';
import type { ShellWindowStateStore } from './window-states.ts';

const CHANNEL = 'ok:shell-window:dispatch';

export interface ShellWindowDispatchDeps {
  readonly registry: Pick<ShellWindowRegistry, 'windowOf'>;
  readonly states: Pick<ShellWindowStateStore, 'report'>;
  readonly endpoint: { current(): LocalEndpointRead };
}

export function shellWindowDispatch(
  deps: ShellWindowDispatchDeps,
): (
  event: IpcMainInvokeEvent,
  ...args: RequestChannels[typeof CHANNEL]['args']
) => ShellWindowResult {
  return (event, raw) => {
    const window = senderWindow(deps.registry, event, CHANNEL);
    const request = ShellWindowRequestSchema.parse(raw);
    switch (request.kind) {
      case 'report':
        if (window.kind === 'main')
          deps.states.report(window.id, {
            view: request.view,
            toasts: request.toasts,
            ...(request.settled === undefined ? {} : { settled: request.settled }),
            ...(request.page === undefined ? {} : { page: request.page }),
          });
        return { kind: 'report', result: null };
      case 'local-endpoint':
        return { kind: 'local-endpoint', result: deps.endpoint.current() };
    }
  };
}
