import { isExternalSkillDocName, parseExternalSkillDocName } from '@inkeep/openknowledge-core';
import { messageYjsSyncStep2, messageYjsUpdate } from 'y-protocols/sync';
import * as Y from 'yjs';
import { externalSkillAbsPath } from './external-skill-registry.ts';
import type { HostOwnedDocuments } from './host-owned-documents.ts';
import { connectionFromThisMachine, requestOrigin } from './ingress-policy.ts';
import type { PinoLogger } from './logger.ts';
import {
  type ApplyExternalManagedArtifactChangeOutcome,
  applyExternalManagedArtifactChange,
  loadManagedArtifactDoc,
  type ManagedArtifactCtx,
  managedArtifactAbsPath,
  managedArtifactDocumentKinds,
  storeManagedArtifactDoc,
} from './managed-artifact-persistence.ts';

export interface ExternalSkillDocumentsOptions {
  readonly projectDir: string;
  readonly homedirOverride?: string;
  readonly log: PinoLogger;
  readonly notices?: ManagedArtifactCtx['notices'];
}

export interface ExternalSkillDocuments extends HostOwnedDocuments {
  skillFile(documentName: string): string | null;
  takeOutsideChange(
    document: Y.Doc,
    documentName: string,
    raw: string,
  ): Promise<ApplyExternalManagedArtifactChangeOutcome>;
}

export function createExternalSkillDocuments(
  options: ExternalSkillDocumentsOptions,
): ExternalSkillDocuments {
  const reconciledBases = new Map<string, string>();
  const ctx: ManagedArtifactCtx = {
    documentKinds: managedArtifactDocumentKinds,
    projectDir: options.projectDir,
    ...(options.homedirOverride === undefined ? {} : { homedirOverride: options.homedirOverride }),
    lkgCache: new Map(),
    setReconciledBase: (docName, content) => reconciledBases.set(docName, content),
    getReconciledBase: (docName) => reconciledBases.get(docName),
    notices: options.notices ?? null,
  };
  return {
    owns: isExternalSkillDocName,
    skillFile(documentName) {
      const parsed = parseExternalSkillDocName(documentName);
      if (parsed === null || externalSkillAbsPath(parsed.name, parsed.rel) === null) return null;
      return managedArtifactAbsPath(documentName, ctx);
    },
    takeOutsideChange: (document, documentName, raw) =>
      applyExternalManagedArtifactChange(document, documentName, raw, ctx),
    extension: {
      async onLoadDocument({ document, documentName }) {
        loadManagedArtifactDoc(document, documentName, ctx);
      },
      async onStoreDocument({ document, documentName, lastTransactionOrigin }) {
        await storeManagedArtifactDoc(document, documentName, lastTransactionOrigin, ctx);
      },
      async onConnect({ request, connectionConfig }) {
        if (!connectionFromThisMachine(request)) connectionConfig.readOnly = true;
      },
      async beforeSync({ documentName, document, connection, type, payload: update }) {
        if (type !== messageYjsSyncStep2 && type !== messageYjsUpdate) return;
        if (connectionFromThisMachine(connection.request)) return;
        if (Y.snapshotContainsUpdate(Y.snapshot(document), update)) return;
        connection.readOnly = true;
        options.log.warn(
          {
            event: 'external-skill-write-refused',
            documentName,
            origin: requestOrigin(connection.request) ?? null,
          },
          'A client that is not on this machine tried to edit a skill outside the project; only this machine can edit it',
        );
      },
      async afterUnloadDocument({ documentName }) {
        ctx.lkgCache.delete(documentName);
        reconciledBases.delete(documentName);
      },
    },
  };
}
