import { RequestError, type WriteTextFileResponse } from '@agentclientprotocol/sdk';
import {
  type AgentWriteOutcomeFields,
  normalizeAgentWriteOutcome,
} from '@inkeep/openknowledge-core';
import { asRecord } from '@inkeep/openknowledge-core/acp/tool-call-input';
import { CONNECTION_TYPE_HEADER } from '@inkeep/openknowledge-core/client-version';
import { SESSION_ID_HEADER, SESSION_NAME_HEADER } from '@inkeep/openknowledge-core/public-api';
import * as z from 'zod';
import { parseAgentBodyFields, toBroadcasterKey } from '../agent-id.ts';
import { type HeldSave, outcomeOfRefusalType, REFUSAL_OUTCOMES } from '../agent-write-outcome.ts';
import { normalizeSummary } from '../agent-write-summary.ts';
import type { BrainEdit, BrainEditRequest } from '../brain-editing.ts';
import { BrainOperationError } from '../brain-operation-error.ts';
import { BrainOperationRefusal } from '../brain-request-refusal.ts';
import {
  agentWriteProblemOf,
  type DivergenceHandler,
  logAgentWriteRefusal,
} from '../brain-responses.ts';
import {
  CONCURRENT_OVERWRITE_REFUSED_DETAIL,
  CONCURRENT_OVERWRITE_REFUSED_TYPE,
  CONCURRENT_OVERWRITE_RETRY_AFTER_SECONDS,
  ConcurrentOverwriteRefusedError,
} from '../concurrent-overwrite-refused-error.ts';
import {
  DOCUMENT_IN_CONFLICT_TITLE,
  DocumentInConflictError,
  documentInConflictDetail,
} from '../conflict-errors.ts';
import { heldSaveDetail, UNNAMED_HOLD_DETAIL } from '../held-save-detail.ts';
import {
  BOTH_KEPT_DETAIL,
  BOTH_KEPT_TITLE,
  SAVE_HELD_TITLE,
} from '../http/agent-write-response.ts';
import type { LocalApiDispatch } from '../http/local-api-dispatch.ts';
import { validationProblemOptions } from '../http/request-validation.ts';
import { resolveActor, type WriterActor } from '../identity/resolve-actor.ts';

const ACP_DOCUMENT_WRITE_PATH = '/internal/acp/document-write';

const CONCURRENT_OVERWRITE_REFUSED_CODE = -32009;

const WRITE_NOT_PLAIN_SUCCESS_CODE = -32010;

const ACP_DOCUMENT_WRITE_HANDLER = 'acp-document-write' satisfies DivergenceHandler;

const ACP_FS_WRITE_HANDLER = 'acp-fs-write';

export interface AcpDocumentWrite {
  readonly documentPath: string;
  readonly file: string;
  readonly markdown: string;
  readonly agentId: string;
  readonly agentName: string;
  readonly clientName: string;
  readonly threadId: string;
}

export function acpWriter(
  principalId: string,
  connection: { readonly threadId: string; readonly agentId: string },
): WriterActor {
  const resolution = resolveActor({
    principalId,
    client: undefined,
    headers: {
      [CONNECTION_TYPE_HEADER]: 'desktop_acp_mcp',
      [SESSION_ID_HEADER]: connection.threadId,
      [SESSION_NAME_HEADER]: connection.agentId,
    },
  });
  if (resolution.kind === 'refused') throw new Error(resolution.detail);
  return resolution.actor;
}

export type AcpDocumentWriter = (write: AcpDocumentWrite) => Promise<WriteTextFileResponse>;

type AgentMarkdownEdit = (
  request: BrainEditRequest<'agent-write-md'>,
) => Promise<BrainEdit<'agent-write-md'>>;

export async function writeDocumentThroughEdit(
  edit: AgentMarkdownEdit,
  write: AcpDocumentWrite,
  writer?: WriterActor,
): Promise<WriteTextFileResponse> {
  const broadcasterKey = toBroadcasterKey(write.agentId);
  const edited = await edit({
    kind: 'agent-write-md',
    body: {
      documentPath: write.documentPath,
      markdown: write.markdown,
      position: 'replace',
      ...markdownExtensionOf(write.file),
    },
    documentPath: write.documentPath,
    sessionId: write.agentId,
    agent: parseAgentBodyFields({
      agentId: write.agentId,
      agentName: write.agentName,
      clientName: write.clientName,
    }),
    actor: broadcasterKey,
    summary: normalizeSummary(undefined),
    attribution: {
      actor: broadcasterKey,
      session: broadcasterKey,
      summary: undefined,
      ...(writer === undefined ? {} : { writer }),
    },
    refusalHandler: ACP_DOCUMENT_WRITE_HANDLER,
    divergenceHandler: ACP_DOCUMENT_WRITE_HANDLER,
    diskIntake: 'at-save',
    wholeFileWrite: true,
    flash: { agentId: broadcasterKey },
  }).catch((error: unknown) => {
    throw acpRefusalOf(error, write.file) ?? error;
  });
  return acpWriteResultFromOutcome(
    outcomeFieldsOf(edited.answer),
    write.file,
    edited.heldSave === undefined
      ? undefined
      : heldSaveProblem(edited.heldSave, edited.answer.detail),
  );
}

export function acpWriteFailure(error: unknown, file: string): unknown {
  logAgentWriteRefusal(error, ACP_FS_WRITE_HANDLER);
  return acpRefusalOf(error, file) ?? error;
}

function acpRefusalOf(error: unknown, file: string): RequestError | undefined {
  if (error instanceof ConcurrentOverwriteRefusedError) {
    return acpWriteError(
      REFUSAL_OUTCOMES[CONCURRENT_OVERWRITE_REFUSED_TYPE],
      file,
      CONCURRENT_OVERWRITE_REFUSED_TYPE,
      CONCURRENT_OVERWRITE_REFUSED_DETAIL,
    );
  }
  if (error instanceof DocumentInConflictError) {
    const type = 'urn:openknowledge:error:document-in-conflict';
    return acpWriteError(
      REFUSAL_OUTCOMES[type],
      file,
      type,
      `${DOCUMENT_IN_CONFLICT_TITLE} ${documentInConflictDetail(error)}`,
    );
  }
  if (error instanceof BrainOperationRefusal) return operationRefusalError(error, file);
  if (error instanceof z.ZodError) {
    return acpWriteError(
      undefined,
      file,
      'urn:openknowledge:error:invalid-request',
      `Request body is invalid. ${validationProblemOptions(error).detail}`,
    );
  }
  const problem = error instanceof BrainOperationError ? error.problem : agentWriteProblemOf(error);
  if (problem === undefined) return undefined;
  const extensions: Readonly<Record<string, unknown>> = problem.options?.extensions ?? {};
  return acpWriteError(
    outcomeFieldsOf(extensions) ?? outcomeOfRefusalType(problem.type),
    file,
    problem.type,
    problemMessage(problem.status, { title: problem.title, detail: problem.options?.detail }),
  );
}

function operationRefusalError(refusal: BrainOperationRefusal, file: string): RequestError {
  const { status, type } = refusal.failureClass();
  const message = problemMessage(status, { title: refusal.message, detail: refusal.data.detail });
  if (refusal.data.committed === true)
    return acpWriteError(undefined, file, type, message, { committed: true });
  return acpWriteError(outcomeOfRefusalType(type), file, type, message);
}

export async function writeDocumentThroughRoute(
  localApi: LocalApiDispatch,
  write: AcpDocumentWrite,
): Promise<WriteTextFileResponse> {
  const answer = await localApi('POST', ACP_DOCUMENT_WRITE_PATH, {
    body: JSON.stringify({
      documentPath: write.documentPath,
      file: write.file,
      markdown: write.markdown,
      ...markdownExtensionOf(write.file),
      agentId: write.agentId,
      agentName: write.agentName,
      clientName: write.clientName,
    }),
    contentType: 'application/json',
  });
  if (answer === null) {
    throw new Error(`${ACP_DOCUMENT_WRITE_PATH} is not dispatchable in process`);
  }
  return acpWriteResult(answer.status, asRecord(JSON.parse(answer.bodyText)), write.file);
}

function markdownExtensionOf(file: string): { extension?: '.md' | '.mdx' } {
  if (file.endsWith('.mdx')) return { extension: '.mdx' };
  if (file.endsWith('.md')) return { extension: '.md' };
  return {};
}

type AcpWriteOutcomeFields = Pick<AgentWriteOutcomeFields, 'outcome'> &
  Partial<AgentWriteOutcomeFields>;

interface AcpWriteProblem {
  readonly type?: string;
  readonly message: string;
}

const LANDED_OUTCOME_PROBLEMS: Partial<
  Record<AgentWriteOutcomeFields['outcome'], Required<AcpWriteProblem>>
> = {
  'both-kept': {
    type: 'urn:openknowledge:error:both-kept',
    message: `${BOTH_KEPT_TITLE} ${BOTH_KEPT_DETAIL}`,
  },
  'projection-held': {
    type: 'urn:openknowledge:error:save-held',
    message: `${SAVE_HELD_TITLE} ${UNNAMED_HOLD_DETAIL}`,
  },
  refused: heldSaveProblem({ reason: 'pending-conflict' }),
};

function heldSaveProblem(held: HeldSave, detail?: string | null): Required<AcpWriteProblem> {
  return {
    type: 'urn:openknowledge:error:save-held',
    message: `${SAVE_HELD_TITLE} ${detail ?? heldSaveDetail(undefined, held)}`,
  };
}

function outcomeFieldsOf(body: {
  readonly outcome?: unknown;
  readonly saved?: unknown;
  readonly nextStep?: unknown;
}): AcpWriteOutcomeFields | undefined {
  const normalized = normalizeAgentWriteOutcome(body);
  if (normalized === undefined) return undefined;
  return {
    outcome: normalized.outcome,
    ...(normalized.saved === undefined ? {} : { saved: normalized.saved }),
    ...(normalized.nextStep === undefined ? {} : { nextStep: normalized.nextStep }),
  };
}

function problemMessage(status: number, body: Record<string, unknown>): string {
  const title = typeof body.title === 'string' ? body.title : `The write answered ${status}.`;
  return typeof body.detail === 'string' ? `${title} ${body.detail}` : title;
}

function acpWriteResult(
  status: number,
  body: Record<string, unknown>,
  file: string,
): WriteTextFileResponse {
  const succeeded = status >= 200 && status < 300;
  const fields = outcomeFieldsOf(body) ?? (succeeded ? undefined : outcomeOfRefusalType(body.type));
  if (succeeded && (fields === undefined || landedPlainly(fields))) {
    return acpWriteResultFromOutcome(fields, file);
  }
  return acpWriteResultFromOutcome(fields, file, {
    type: typeof body.type === 'string' ? body.type : 'urn:openknowledge:error:internal',
    message: problemMessage(status, body),
  });
}

function landedPlainly(fields: AcpWriteOutcomeFields): boolean {
  return fields.outcome === 'applied' || fields.outcome === 'merged-first';
}

export function acpWriteResultFromOutcome(
  fields: AcpWriteOutcomeFields | undefined,
  file: string,
  problem?: AcpWriteProblem,
): WriteTextFileResponse {
  if (problem === undefined && (fields === undefined || landedPlainly(fields))) {
    return fields === undefined ? {} : { _meta: { openknowledge: { ...fields } } };
  }
  const landed = fields === undefined ? undefined : LANDED_OUTCOME_PROBLEMS[fields.outcome];
  throw acpWriteError(
    fields,
    file,
    problem?.type ?? landed?.type ?? 'urn:openknowledge:error:internal',
    problem?.message ?? landed?.message ?? 'The write was not saved.',
  );
}

function acpWriteError(
  fields: AcpWriteOutcomeFields | undefined,
  file: string,
  type: string,
  message: string,
  extra: Readonly<Record<string, unknown>> = {},
): RequestError {
  if (type === CONCURRENT_OVERWRITE_REFUSED_TYPE) {
    return new RequestError(
      CONCURRENT_OVERWRITE_REFUSED_CODE,
      CONCURRENT_OVERWRITE_REFUSED_DETAIL,
      {
        type: CONCURRENT_OVERWRITE_REFUSED_TYPE,
        file,
        retryable: true,
        retryAfterSeconds: CONCURRENT_OVERWRITE_RETRY_AFTER_SECONDS,
        ...fields,
      },
    );
  }
  return new RequestError(WRITE_NOT_PLAIN_SUCCESS_CODE, message, {
    type,
    file,
    ...fields,
    ...extra,
  });
}
