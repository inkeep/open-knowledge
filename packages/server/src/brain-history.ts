import type { Document, Hocuspocus } from '@hocuspocus/server';
import { formatDocumentVersion, isUrlPathSafeVersionId } from '@inkeep/openknowledge-core';
import { type BrainActionAccess, recordBrainActionAuthority } from './brain-action-authority.ts';
import { admissionRefusalOf } from './brain-admission.ts';
import { admittedName } from './brain-document-name.ts';
import type { BrainResidentCapacity } from './brain-editing.ts';
import { operationProblem } from './brain-operation-error.ts';
import { replaceRawBody } from './bridge-intake.ts';
import { isTextOnlyDoc } from './cc1-broadcast.ts';
import type { DocExtensions } from './doc-extensions.ts';
import type { AdmissionOwner } from './document-admission.ts';
import type { precomputeParse } from './parse-pool.ts';
import { ResidentLimitError } from './resident-limit.ts';
import type { PairedWriteOrigin } from './server-observers.ts';
import { StageDocument } from './stage-document.ts';
import type { DocId } from './storage/doc-id.ts';
import type {
  AgentWriteAttribution,
  AgentWriteAuthorization,
  CollaborationPersistence,
  HistoryStore,
} from './storage/providers.ts';
import { writeTextOnlyContent } from './text-only-write.ts';

export const ROLLBACK_ORIGIN = {
  source: 'local',
  skipStoreHooks: false,
  context: { origin: 'rollback-apply', paired: true },
} as const satisfies PairedWriteOrigin;

export interface BrainRollbackRequest {
  actionAccess?: BrainActionAccess;
  docName: string;
  docId?: DocId;
  version: string;
  attribution: AgentWriteAttribution;
  prepareParse?: typeof precomputeParse;
  embedResolver?: Parameters<typeof replaceRawBody>[2];
}

export async function rollbackBrainDocument(
  deps: {
    docExtensions: DocExtensions;
    hocuspocus: Hocuspocus;
    persistence: Pick<CollaborationPersistence, 'captureAgentWrite'>;
    historyStore: HistoryStore;
    residentCapacity:
      | Pick<BrainResidentCapacity, 'loadingCharge' | 'reserve' | 'refuseVersionRestore'>
      | undefined;
    admitDocument?: (name: string, document: Document) => Promise<AdmissionOwner>;
  },
  input: BrainRollbackRequest,
) {
  const recorded = recordBrainActionAuthority(await input.actionAccess?.require());
  const { authority } = recorded;
  input = { ...input, docName: admittedName(deps.docExtensions, input.docName) };
  if (!isUrlPathSafeVersionId(input.version))
    throw operationProblem(400, 'invalid-request', 'Invalid version identifier.');
  let content: Awaited<ReturnType<HistoryStore['readVersionContent']>>;
  try {
    content = await deps.historyStore.readVersionContent(
      input.docId === undefined
        ? { doc: input.docName, version: input.version }
        : { docId: input.docId, version: input.version },
    );
  } catch (cause) {
    return { ok: false, reason: 'history-read-failed', cause } as const;
  }
  if (!content.ok) {
    if (content.reason !== 'not-found') return content;
    return input.docId !== undefined && content.document === 'absent'
      ? ({ ok: false, reason: 'document-not-found' } as const)
      : ({ ok: false, reason: 'version-not-found' } as const);
  }
  const capture = deps.persistence.captureAgentWrite;
  if (!capture) return { ok: false, reason: 'not-configured' } as const;
  const open = deps.hocuspocus.documents.get(input.docName);
  const capacity = open ? undefined : deps.residentCapacity;
  const loadingBytes = capacity && (await capacity.loadingCharge(input.docName));
  const releaseResident = capacity?.reserve(input.docName, loadingBytes);
  if (capacity && !releaseResident) {
    capacity.refuseVersionRestore(input.docName, loadingBytes);
    throw new ResidentLimitError();
  }
  let transient: Awaited<ReturnType<Hocuspocus['openDirectConnection']>> | undefined;
  let owner: AdmissionOwner | undefined;
  try {
    transient = open
      ? undefined
      : await deps.hocuspocus.openDirectConnection(input.docName).catch((error: unknown) => {
          throw admissionRefusalOf(error) ?? error;
        });
    const document = open ?? transient?.document;
    if (!document) return { ok: false, reason: 'document-not-available' } as const;
    owner = await deps.admitDocument?.(input.docName, document);
    const textOnly = isTextOnlyDoc(deps.docExtensions, input.docName);
    const precomputed = textOnly
      ? undefined
      : await input.prepareParse?.(content.content, input.embedResolver || undefined);
    const authorization: AgentWriteAuthorization = authority
      ? { authority, createStage: () => new StageDocument(input.docName) }
      : { authority: undefined, createStage: () => new StageDocument(input.docName) };
    const committed: { version: string | null } = { version: null };
    const append = capture({
      onCommitted: (receipt) => {
        if (receipt !== undefined)
          committed.version = formatDocumentVersion(receipt.epoch, receipt.seq);
      },
      document,
      ...authorization,
      origin: ROLLBACK_ORIGIN,
      documentName: input.docName,
      ...(input.docId === undefined ? {} : { expectedDocumentId: input.docId }),
      attribution: input.attribution,
      mutate: (doc) =>
        textOnly
          ? writeTextOnlyContent(doc, content.content)
          : replaceRawBody(doc, content.content, input.embedResolver, precomputed),
    });
    try {
      await append;
    } catch (cause) {
      if (recorded.isRefusal(cause)) throw cause;
      const refusal = admissionRefusalOf(cause);
      if (refusal) throw refusal;
      return {
        ok: false,
        reason: 'append-failed',
        cause,
        staged: authority !== undefined,
      } as const;
    }
    return {
      ok: true,
      version: committed.version,
      restoredAt: new Date().toISOString(),
      source: document.getText('source').toString(),
    } as const;
  } finally {
    try {
      await owner?.finish();
      await transient?.disconnect();
    } finally {
      releaseResident?.();
    }
  }
}
