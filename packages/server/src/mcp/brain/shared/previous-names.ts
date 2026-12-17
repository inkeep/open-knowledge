import { type ErrorName, isErrorName } from '@inkeep/openknowledge-core/public-api';
import { asSentence, mapAnswerTextHead } from './tool-result.ts';

export const BRAIN_SELECTOR = 'brain';
export const BRAINS_TOOL = 'brains';

export function withoutSelectors(args: Record<string, unknown>): Record<string, unknown> {
  const { [BRAIN_SELECTOR]: _current, ...rest } = args;
  return rest;
}

const RETIRED_CODES: ReadonlyMap<string, ErrorName> = new Map([
  ['brain-storage-full', 'storage-full'],
  ['unavailable', 'api-unavailable'],
  ['aborted', 'api-canceled'],
  ['api-cancelled', 'api-canceled'],
  ['timeout', 'api-timeout'],
  ['api-rate-limited', 'rate-limited'],
  ['malformed-response', 'api-unreadable'],
  ['cloud-invalid-response', 'api-unreadable'],
  ['host-outdated', 'server-outdated'],
  ['unsupported', 'not-implemented'],
  ['unauthorized', 'connection-unauthorized'],
  ['api-failed', 'internal'],
  ['internal-server-error', 'internal'],
  ['request-timeout', 'api-timeout'],
  ['gateway-timeout', 'api-timeout'],
]);

export function currentErrorCode(code: string): string {
  return RETIRED_CODES.get(code) ?? code;
}

export function currentErrorName(code: string, otherwise: ErrorName): ErrorName {
  const current = currentErrorCode(code);
  return isErrorName(current) ? current : otherwise;
}

const REPORTABLE_CODE = /^[a-z][a-z0-9_-]{0,63}$/;

export function withUnlistedCodeNote(message: string, code: string | undefined): string {
  if (code === undefined || isErrorName(currentErrorCode(code))) return message;
  return REPORTABLE_CODE.test(code)
    ? `${asSentence(message)} The answer's code \`${code}\` is not one this version of OpenKnowledge knows.`
    : `${asSentence(message)} The answer's code is not one this version of OpenKnowledge knows.`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function currentError(error: unknown): unknown {
  if (!isRecord(error) || typeof error.code !== 'string') return error;
  const named = currentErrorCode(error.code);
  const code = isErrorName(named) ? named : 'brain-error';
  const message =
    typeof error.message === 'string'
      ? withUnlistedCodeNote(error.message, error.code)
      : error.message;
  if (code === error.code && message === error.message) return error;
  return {
    ...error,
    ...(code === error.code ? {} : { code }),
    ...(message === error.message ? {} : { message }),
  };
}

function currentPayload(value: unknown): unknown {
  if (!isRecord(value)) return value;
  const error = currentError(value.error);
  return error === value.error ? value : { ...value, error };
}

function currentText(block: unknown): unknown {
  if (!isRecord(block) || block.type !== 'text' || typeof block.text !== 'string') return block;
  const text = mapAnswerTextHead(block.text, currentPayload);
  return text === block.text ? block : { ...block, text };
}

export function currentNamesAnswer(result: unknown): unknown {
  if (!isRecord(result)) return result;
  const { structuredContent, content } = result;
  const structured =
    structuredContent === undefined ? undefined : currentPayload(structuredContent);
  if (structuredContent !== undefined && structured === structuredContent) return result;
  return {
    ...result,
    ...(structuredContent === undefined ? {} : { structuredContent: structured }),
    ...(Array.isArray(content) ? { content: content.map(currentText) } : {}),
  };
}
