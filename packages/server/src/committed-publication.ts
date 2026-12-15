import * as Y from 'yjs';
import { deriveFragmentFromYtext } from './bridge-intake.ts';
import type { DocumentKindFacts } from './cc1-broadcast.ts';
import { holdsPendingFragmentContent } from './pending-fragment-content.ts';
import { isObserverBridgedDoc } from './server-observer-extension.ts';
import {
  getConvergedFragmentWitness,
  isFragmentSettledForPublication,
  type PairedWriteOrigin,
} from './server-observers.ts';
import { flashAgentWrite } from './storage/agent-write-flash.ts';
import type { StagedWriteFlash, StagedWriterPublication } from './storage/providers.ts';

export const COMMITTED_PUBLICATION_ORIGIN = {
  source: 'local',
  skipStoreHooks: true,
  context: { origin: 'committed-publication', paired: true },
} as const satisfies PairedWriteOrigin;

export interface CommittedPublicationEmbeds {
  readonly resolveEmbed: (basename: string, sourcePath: string) => string | null;
  readonly resolveSize?: (basename: string, sourcePath: string) => number | null;
}

export function applyCommittedPublication(
  document: Y.Doc,
  docName: string,
  update: Uint8Array,
  docExtensions: DocumentKindFacts,
  embeds: CommittedPublicationEmbeds | undefined,
  flash?: StagedWriteFlash,
): Uint8Array | null {
  return applyPublication(document, docName, update, docExtensions, embeds, flash);
}

function applyPublication(
  document: Y.Doc,
  docName: string,
  update: Uint8Array,
  docExtensions: DocumentKindFacts,
  embeds: CommittedPublicationEmbeds | undefined,
  flash: StagedWriteFlash | undefined,
  writer?: StagedWriterPublication,
): Uint8Array | null {
  const session = writer ?? { origin: COMMITTED_PUBLICATION_ORIGIN };
  const appended: Uint8Array[] = [];
  let published: Uint8Array | undefined;
  let derived = false;
  let flashed = false;
  const onUpdate = (bytes: Uint8Array, origin: unknown): void => {
    if (origin === session.origin) published = bytes;
    else appended.push(bytes);
  };
  document.on('update', onUpdate);
  try {
    document.transact(() => {
      const sourceBefore = flash && document.getText('source').toString();
      Y.applyUpdate(document, update);
      flashed = flashAgentWrite(document, sourceBefore, flash);
      if (!isObserverBridgedDoc(docExtensions, docName)) return;
      const before = Y.snapshot(document);
      deriveFragmentFromYtext(document, embeds && { ...embeds, sourcePath: docName });
      derived = !Y.equalSnapshots(before, Y.snapshot(document));
    }, session.origin);
  } finally {
    document.off('update', onUpdate);
  }
  if ((derived || flashed) && published !== undefined)
    appended.unshift(Y.diffUpdate(published, Y.encodeStateVectorFromUpdate(update)));
  return appended.length === 0 ? null : Y.mergeUpdates(appended);
}

export type StagedWritePublish = (
  update: Uint8Array,
  flash?: StagedWriteFlash,
) => Uint8Array | null;

export function pairedStagedWritePublisher(
  docExtensions: DocumentKindFacts,
  embeds: CommittedPublicationEmbeds | undefined,
): (
  document: Y.Doc,
  docName: string,
  writer?: StagedWriterPublication,
) => StagedWritePublish | undefined {
  return (document, docName, writer) => {
    if (!isObserverBridgedDoc(docExtensions, docName)) return undefined;
    const witness = getConvergedFragmentWitness(document);
    if (
      witness === undefined ||
      (writer === undefined
        ? holdsPendingFragmentContent(document, witness)
        : !isFragmentSettledForPublication(document))
    )
      return undefined;
    return (update, flash) =>
      applyPublication(document, docName, update, docExtensions, embeds, flash, writer);
  };
}
