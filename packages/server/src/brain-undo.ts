import type { Document } from '@hocuspocus/server';
import type { AgentWriteOutcomeFields } from '@inkeep/openknowledge-core';
import { agentPageSession } from './agent-activity.ts';
import { toBroadcasterKey } from './agent-id.ts';
import {
  type AgentSessionManager,
  type AgentUndoResult,
  type AgentUndoSteps,
  applyAgentUndo,
} from './agent-sessions.ts';
import type { AgentWriteDisk } from './agent-write-disk.ts';
import { outcomeOfSavedWrite } from './agent-write-outcome.ts';
import {
  assertBrainMutationAuthority,
  type BrainActionAccess,
  type BrainActionAuthority,
} from './brain-action-authority.ts';
import { admissionRefusalOf } from './brain-admission.ts';
import { admittedName, storedDocName } from './brain-document-name.ts';
import { settleHostWrite } from './brain-editing.ts';
import { BrainOperationError, operationProblem } from './brain-operation-error.ts';
import { isAgentWriteProblem, logAgentWriteRefusal, undoAppendFailure } from './brain-responses.ts';
import { documentClosingRefusal } from './brain-work-budget.ts';
import type { DocExtensions } from './doc-extensions.ts';
import type { AdmissionOwner } from './document-admission.ts';
import type { DocId } from './storage/doc-id.ts';
import type {
  AgentWriteAttribution,
  CollaborationPersistence,
  DocRegistry,
} from './storage/providers.ts';

export interface BrainUndoRequest {
  readonly docName: string;
  readonly documentId?: DocId;
  readonly sessionId: string;
  readonly steps: AgentUndoSteps;
}

export interface BrainUndoAnswer extends Partial<AgentWriteOutcomeFields> {
  readonly docName: string;
  readonly undone: boolean;
  readonly undoneSteps: number;
  readonly source: string;
  readonly detail: string | null;
}

const refusedBeforeStarting = new WeakSet<object>();

export function undoRefusedBeforeStarting(error: unknown): boolean {
  return typeof error === 'object' && error !== null && refusedBeforeStarting.has(error);
}

function beforeStarting(error: unknown): never {
  if (typeof error === 'object' && error !== null) refusedBeforeStarting.add(error);
  throw error;
}

export async function undoBrainDocument(
  deps: {
    docExtensions: DocExtensions;
    sessionManager: AgentSessionManager;
    persistence: Pick<CollaborationPersistence, 'captureUndoWrite' | 'pageGrowthLimit'>;
    docRegistry?: Pick<DocRegistry, 'resolveDocSpelling' | 'idForName'>;
    resolveEmbed?: ((basename: string, sourcePath: string) => string | null) | undefined;
    admitDocument?: (name: string, document: Document) => Promise<AdmissionOwner>;
    agentWriteDisk?: AgentWriteDisk;
  },
  request: BrainUndoRequest,
  attribution: AgentWriteAttribution,
  actionAccess?: BrainActionAccess,
  refusalHandler = 'agent-undo',
): Promise<BrainUndoAnswer> {
  const authority = await actionAccess?.require().catch(beforeStarting);
  const { sessionManager, persistence } = deps;
  const name =
    request.documentId === undefined
      ? storedDocName(deps.docRegistry, admittedName(deps.docExtensions, request.docName))
      : request.docName;
  const requested = toBroadcasterKey(request.sessionId);
  const connectionId = agentPageSession(sessionManager, requested, name)?.agentId ?? requested;
  return sessionManager.withSessions(async (getSession) => {
    if (!sessionManager.hasSession(name, connectionId))
      beforeStarting(
        operationProblem(
          404,
          'no-active-session',
          'This session has no live edit history on this document.',
        ),
      );
    const session = await getSession(name, connectionId).catch(beforeStarting);
    let started = false;
    let applied = false;
    let result: AgentUndoResult = { undone: false, undoneSteps: 0 };
    const owner = await deps.admitDocument?.(name, session.dc.document).catch(beforeStarting);
    try {
      await captureBrainUndo(
        persistence,
        session.dc.document,
        name,
        attribution,
        () => {
          if (
            request.documentId !== undefined &&
            deps.docRegistry !== undefined &&
            deps.docRegistry.idForName(name) !== request.documentId
          )
            throw documentClosingRefusal();
          started = true;
          result = applyAgentUndo(
            deps.docExtensions,
            session,
            request.steps,
            deps.resolveEmbed && { resolveEmbed: deps.resolveEmbed, sourcePath: name },
            persistence.pageGrowthLimit,
          );
          applied = true;
          return result.undone;
        },
        authority,
      );
    } catch (error) {
      const refusal = admissionRefusalOf(error);
      if (refusal) throw started ? refusal : beforeStarting(refusal);
      logAgentWriteRefusal(error, refusalHandler);
      if (!started) beforeStarting(error);
      if (isAgentWriteProblem(error) || !applied) throw error;
      throw new BrainOperationError(undoAppendFailure(error), { cause: error });
    } finally {
      await owner?.finish();
    }
    const outcome = await undoOutcome(deps.agentWriteDisk, name, result.undone);
    return {
      docName: name,
      undone: result.undone,
      undoneSteps: result.undoneSteps,
      source: session.dc.document.getText('source').toString(),
      detail: null,
      ...outcome,
    };
  });
}

async function undoOutcome(
  disk: AgentWriteDisk | undefined,
  name: string,
  undone: boolean,
): Promise<(AgentWriteOutcomeFields & { readonly detail?: string | null }) | undefined> {
  if (disk === undefined) return undefined;
  if (!undone) return outcomeOfSavedWrite(undefined, null);
  return (await settleHostWrite(disk, name, undefined, true, false, 'undo')).fields;
}

async function captureBrainUndo(
  persistence: Pick<CollaborationPersistence, 'captureUndoWrite'>,
  document: Parameters<NonNullable<CollaborationPersistence['captureUndoWrite']>>[0]['document'],
  documentName: string,
  attribution: AgentWriteAttribution,
  transact: () => boolean,
  authority: BrainActionAuthority | undefined,
): Promise<boolean> {
  if (persistence.captureUndoWrite)
    return persistence.captureUndoWrite({
      document,
      documentName,
      attribution,
      transact,
      authority,
    });
  assertBrainMutationAuthority(authority);
  return transact();
}
