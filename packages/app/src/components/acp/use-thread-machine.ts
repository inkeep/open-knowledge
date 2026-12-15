import { useState, useSyncExternalStore } from 'react';
import { type ThreadMachine, ThreadMachineRunner } from '@/lib/acp/thread-machine';
import type { ThreadMachineTelemetry } from '@/lib/acp/thread-machine-telemetry';

export function useThreadMachine<
  State,
  Event extends { readonly kind: string },
  Refusal extends string,
  Label extends string,
>(
  machine: ThreadMachine<State, Event, Refusal, Label>,
  telemetry: ThreadMachineTelemetry,
): {
  readonly state: State;
  readonly send: (event: Event) => State | null;
  readonly snapshot: () => State;
} {
  const [runner] = useState(() => new ThreadMachineRunner(machine, telemetry));
  const state = useSyncExternalStore(runner.subscribe, runner.snapshot, runner.snapshot);
  return { state, send: runner.send, snapshot: runner.snapshot };
}
