import type * as Y from 'yjs';
import { observeAppliedDeriveLoss } from './bridge-intake.ts';
import {
  type BridgeDeriveLossReporter,
  DERIVE_LOSS_SITE_FILE_WATCHER_INTAKE,
  type DeriveLossObservation,
} from './bridge-loss-detector.ts';
import { shouldRunPairedIntakeDetection } from './bridge-loss-suppression.ts';
import { COMMITTED_PUBLICATION_ORIGIN } from './committed-publication.ts';
import { FILE_SYSTEM_WRITER } from './writer-identity.ts';

export interface FileIntakeDeriveLossObserver {
  observe<T>(apply: () => T): T;
  settle(): void;
}

export function createFileIntakeDeriveLossObserver(
  report: BridgeDeriveLossReporter,
  documentPath: string,
  document: Y.Doc,
  embeds:
    | {
        readonly resolveEmbed: (basename: string, sourcePath: string) => string | null;
        readonly resolveSize?: (basename: string, sourcePath: string) => number | null;
      }
    | undefined,
): FileIntakeDeriveLossObserver | undefined {
  if (!shouldRunPairedIntakeDetection(COMMITTED_PUBLICATION_ORIGIN.context.origin))
    return undefined;
  let observed: DeriveLossObservation | undefined;
  return {
    observe<T>(apply: () => T): T {
      return observeAppliedDeriveLoss(
        documentPath,
        document,
        (observation) => {
          observed = observation;
        },
        embeds && { ...embeds, sourcePath: documentPath },
        apply,
      );
    },
    settle() {
      if (observed !== undefined)
        report(documentPath, observed, FILE_SYSTEM_WRITER.id, DERIVE_LOSS_SITE_FILE_WATCHER_INTAKE);
    },
  };
}
