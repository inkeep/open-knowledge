import type { BackgroundHostStatus } from '@inkeep/openknowledge-core/desktop-bridge';
import type { BackgroundProcessState } from './clients';

export interface BackgroundHostStatusMember {
  status(): Promise<BackgroundHostStatus | null>;
  onStatus(listener: (status: BackgroundHostStatus) => void): () => void;
}

export function backgroundProcessState(member: BackgroundHostStatusMember): BackgroundProcessState {
  let current: BackgroundHostStatus | null = null;
  let started = false;
  let pushed = false;
  const listeners = new Set<() => void>();
  const apply = (next: BackgroundHostStatus | null) => {
    if (next === current) return;
    current = next;
    for (const listener of listeners) listener();
  };
  const start = () => {
    if (started) return;
    started = true;
    member.onStatus((next) => {
      pushed = true;
      apply(next);
    });
    void member.status().then(
      (read) => {
        if (!pushed) apply(read);
      },
      (error: unknown) => {
        console.warn('[background-process-state] the status read was refused', error);
      },
    );
  };
  return {
    current() {
      start();
      return current;
    },
    subscribe(listener) {
      start();
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
