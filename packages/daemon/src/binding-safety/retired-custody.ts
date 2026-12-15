import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { currentHomePath } from '@inkeep/openknowledge-core/constants/openknowledge-user-home';
import { CustodyStore } from '../custody-store.ts';
import type { DaemonLogger } from '../logger.ts';

export interface DisabledBindingCustody {
  readonly stateDir: string;
  readonly serverUrl: string;
  readonly workspaceId: string;
  readonly principalId: string | null;
  readonly cause: string;
}

export type DisabledBindingOutcome = 'held' | 'already-held' | 'no-custody';

export interface DisabledBindingOptions {
  readonly now?: () => number;
  readonly logger?: DaemonLogger;
}

export interface ReenabledBindingCustody {
  readonly stateDir: string;
  readonly workspaceId: string;
  readonly principalId: string | null;
}

export type ReenabledBindingOutcome = 'reenabled' | 'not-held' | 'no-custody' | 'not-owned';

export function persistBindingReenabled(
  target: ReenabledBindingCustody,
  options: Pick<DisabledBindingOptions, 'logger'> = {},
): ReenabledBindingOutcome {
  const path = join(currentHomePath(target.stateDir), 'custody.db');
  if (!existsSync(path)) return 'no-custody';
  const custody = CustodyStore.open(
    path,
    options.logger === undefined ? undefined : { logger: options.logger },
  );
  try {
    const store = custody.safetyFor(target.workspaceId);
    if (!store.holds().some((hold) => hold.kind === 'binding-disabled')) return 'not-held';
    const stored = store.read();
    if (
      stored === null ||
      (stored.principalId !== null && stored.principalId !== target.principalId)
    )
      return 'not-owned';
    store.deleteHold('binding-disabled');
    store.writeGeneration(stored.generation + 1);
    return 'reenabled';
  } finally {
    custody.close();
  }
}

export function persistBindingDisabled(
  target: DisabledBindingCustody,
  options: DisabledBindingOptions = {},
): DisabledBindingOutcome {
  const path = join(currentHomePath(target.stateDir), 'custody.db');
  if (!existsSync(path)) return 'no-custody';
  const custody = CustodyStore.open(
    path,
    options.logger === undefined ? undefined : { logger: options.logger },
  );
  try {
    const store = custody.safetyFor(target.workspaceId);
    const stored =
      store.read() ??
      store.create({
        serverUrl: target.serverUrl,
        workspaceId: target.workspaceId,
        principalId: target.principalId,
      });
    if (store.holds().some((hold) => hold.kind === 'binding-disabled')) return 'already-held';
    store.putHold(
      'binding-disabled',
      JSON.stringify({ cause: target.cause }),
      (options.now ?? Date.now)(),
    );
    store.writeGeneration(stored.generation + 1);
    return 'held';
  } finally {
    custody.close();
  }
}
