import { ServerMutationShuttingDownError } from './server-content-policy.ts';

export interface WriteWaitBudget {
  runWithinWriteWaitBudget<T>(fn: () => T): T;
}

export interface WriteAdmissionCall {
  readonly operationId?: string;
  readonly signal?: AbortSignal;
}

export interface WriteAdmission {
  admitsNow(call: WriteAdmissionCall): boolean;
  admit<T>(write: () => Promise<T>, call: WriteAdmissionCall): Promise<T>;
}

export interface MutationGate {
  run<T>(operation: () => Promise<T>, call?: WriteAdmissionCall): Promise<T>;
  close(): Promise<void>;
}

export function createMutationGate(
  budget: WriteWaitBudget,
  admission?: WriteAdmission,
): MutationGate {
  let closing = false;
  const pending = new Set<Promise<unknown>>();
  const tracked = async <T>(operation: () => Promise<T>): Promise<T> => {
    if (closing) throw new ServerMutationShuttingDownError();
    const task = budget.runWithinWriteWaitBudget(operation);
    pending.add(task);
    try {
      return await task;
    } finally {
      pending.delete(task);
    }
  };
  return {
    async run(operation, call = {}) {
      if (closing) throw new ServerMutationShuttingDownError();
      return admission === undefined
        ? tracked(operation)
        : admission.admit(() => tracked(operation), call);
    },
    async close() {
      closing = true;
      await Promise.allSettled(pending);
    },
  };
}
