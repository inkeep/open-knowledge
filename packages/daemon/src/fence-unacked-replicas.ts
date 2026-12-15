import * as Y from 'yjs';
import type { BindingSafetyGate } from './binding-safety/binding-safety-gate.ts';
import type { UnackedPushStore } from './binding-safety/unacked-push-store.ts';
import type { CustodyStore } from './custody-store.ts';
import type { DaemonLogger } from './logger.ts';

const REPAIR = { cause: 'unacked-replica-fencing' } as const;

function replicaText(update: Uint8Array, docId: string, log: DaemonLogger): string | null {
  const document = new Y.Doc();
  try {
    Y.applyUpdate(document, update);
    return document.getText('source').toString();
  } catch (err) {
    log.error(
      { docId, err },
      'an unacknowledged edit could not be decoded and could not be retained before fencing',
    );
    return null;
  } finally {
    document.destroy();
  }
}

export function fenceUnackedReplicas(
  workspaceId: string,
  custody: Pick<CustodyStore, 'readMapping' | 'readReplica' | 'captureFile'>,
  unacked: UnackedPushStore,
  gate: BindingSafetyGate,
  log: DaemonLogger,
): boolean {
  let failed = false;
  const report = (error: unknown): void => {
    failed = true;
    log.error(
      { err: error },
      'unsent edits could not be set aside; folder sync stays paused until recovery succeeds',
    );
  };
  try {
    for (const docId of unacked.unfenced()) {
      try {
        const key = { workspaceId, docId };
        const mapping = custody.readMapping(key);
        const replica = custody.readReplica(key);
        if (mapping !== null && replica !== null) {
          const text = replicaText(replica.updateBytes, docId, log);
          if (text !== null)
            custody.captureFile(
              key,
              mapping.relPath,
              new TextEncoder().encode(text),
              'unsent-before-hold',
            );
        }
        unacked.fence(docId);
      } catch (error) {
        report(error);
      }
    }
  } catch (error) {
    report(error);
  }
  if (failed) gate.raise('state-repair-needed', REPAIR);
  else gate.clearCause('state-repair-needed', REPAIR);
  return !failed;
}
