import { randomUUID } from 'node:crypto';
import { isPublicApiAnswerObject } from '@inkeep/openknowledge-core/public-api';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { traceOperationSync } from '../../../../operation-tracing.ts';
import {
  apiCallFailed,
  cloudApiVoice,
  keyedRetryAdvised,
  unreadableAnswer,
} from '../../federated/relay.ts';
import type { ToolError } from '../../shared/schemas.ts';
import { toolResult } from '../../shared/tool-result.ts';
import { EDIT_RETRY_ADVICE, type KeyedOperation, UNDO_RETRY_ADVICE } from '../tools/input.ts';
import { type FederatedApiOperation, joinedSelectionRefusal } from '../tools/operations.ts';
import type { V1Binding } from './types.ts';

interface KeyedCall {
  readonly key: string;
  readonly kind: KeyedOperation;
  readonly ifMatch: unknown;
}

function keyedRetryAdvice(error: ToolError, { key, kind, ifMatch }: KeyedCall): string {
  const used = `This call used idempotencyKey ${JSON.stringify(key)}`;
  if (kind === 'undo') return `${used}. Reuse it only for the same request. ${UNDO_RETRY_ADVICE}`;
  if (kind === 'create')
    return `${used}. Reuse it with the same request to avoid creating a duplicate.`;
  if (error.retryable === true) return `${used}; pass the same key when you retry it.`;
  const retry =
    typeof ifMatch === 'string'
      ? `${used} and ifMatch ${JSON.stringify(ifMatch)}. Repeat the exact request in the same session to recover the result. After the key expires, ifMatch rejects a change to different text, but the edit can apply again if the text returns to that etag.`
      : `${used}. If the document did not exist before this call, check whether it exists now.`;
  return `${retry} ${EDIT_RETRY_ADVICE} A 412 can mean the edit already applied or someone else changed the text. After a 412 or an uncertain result, read the document again. Retry with a new idempotencyKey and the etag you read as ifMatch only if the document does not show the change.`;
}

function withRetryKey<T extends { structuredContent: { error?: ToolError } }>(
  result: T,
  call: KeyedCall | undefined,
): T {
  const error = result.structuredContent.error;
  if (call === undefined || error === undefined || !keyedRetryAdvised(error)) return result;
  const keyed = {
    ...result.structuredContent,
    error: {
      ...error,
      message: `${error.message} ${keyedRetryAdvice(error, call)}`,
    },
  };
  return {
    ...result,
    content: [{ type: 'text' as const, text: JSON.stringify(keyed) }],
    structuredContent: keyed,
  };
}

export async function callApiOperation(
  op: FederatedApiOperation,
  fields: Record<string, unknown>,
  binding: V1Binding,
  signal: AbortSignal,
  failed: typeof apiCallFailed = (error, read) =>
    apiCallFailed(error, read, cloudApiVoice(op.unknownOutcomeAdvice)),
): Promise<CallToolResult> {
  const refusal = joinedSelectionRefusal(op, fields);
  if (refusal !== undefined)
    return toolResult({ error: { code: 'invalid-request', message: refusal, retryable: false } });
  for (const [, parameter] of op.route.path.matchAll(/\{(\w+)\}/g)) {
    const value = parameter === undefined ? undefined : fields[parameter];
    if (value === '.' || value === '..')
      return toolResult({
        error: {
          code: 'invalid-arguments',
          message: `${parameter} cannot be a URL dot segment.`,
          retryable: false,
        },
      });
  }
  const keyed =
    op.keyedOperation === undefined
      ? undefined
      : {
          key: typeof fields.idempotencyKey === 'string' ? fields.idempotencyKey : randomUUID(),
          kind: op.keyedOperation,
          ifMatch: fields.ifMatch,
        };
  const input = keyed === undefined ? fields : { ...fields, idempotencyKey: keyed.key };
  try {
    const result = await binding.call({ path: op.path, input: op.apiInput(input), signal });
    if (!isPublicApiAnswerObject(result))
      return withRetryKey(unreadableAnswer(op.read, cloudApiVoice(op.unknownOutcomeAdvice)), keyed);
    const answer = op.fitAnswer(result);
    return {
      content: [
        {
          type: 'text' as const,
          text: traceOperationSync('mcp.response.serialize', () => JSON.stringify(answer)),
        },
      ],
      structuredContent: answer,
    };
  } catch (error) {
    return withRetryKey(failed(error, op.read), keyed);
  }
}
