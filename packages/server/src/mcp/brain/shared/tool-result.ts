import { traceOperationSync } from '../../../operation-tracing.ts';
import type { ToolError } from './schemas.ts';

export const SERVER_OUTDATED_ADVICE =
  'The running OpenKnowledge server does not serve this request, which usually means it is older than these MCP tools: restart it on the current OpenKnowledge version. Retrying against the same server fails the same way.';

export const OUTPUT_TEXT_SEPARATOR = '\n\nstdout:\n';

export function toolResultText(result: object): string {
  if (!('stdout' in result) || typeof result.stdout !== 'string' || result.stdout === '')
    return JSON.stringify(result);
  const { stdout, ...rest } = result;
  return `${JSON.stringify(rest)}${OUTPUT_TEXT_SEPARATOR}${stdout}`;
}

export function mapAnswerTextHead(
  text: string,
  map: (head: unknown) => unknown,
  unparsed: (text: string) => string = (unchanged) => unchanged,
): string {
  const outputAt = text.indexOf(OUTPUT_TEXT_SEPARATOR);
  const head = outputAt === -1 ? text : text.slice(0, outputAt);
  let parsed: unknown;
  try {
    parsed = JSON.parse(head);
  } catch {
    return unparsed(text);
  }
  const mapped = map(parsed);
  return mapped === parsed ? text : `${JSON.stringify(mapped)}${text.slice(head.length)}`;
}

export interface ToolResultPayload {
  readonly error?: ToolError | undefined;
}

export function toolResult<T extends object & ToolResultPayload>(result: T) {
  return {
    content: [
      {
        type: 'text' as const,
        text: traceOperationSync('mcp.response.serialize', () => toolResultText(result)),
      },
    ],
    structuredContent: result,
    ...('error' in result && result.error ? { isError: true } : {}),
  };
}

export function forwardedToolFailure(
  tool: string,
  error: Pick<ToolError, 'code' | 'message' | 'retryable' | 'data'>,
  appliedNothing: boolean,
) {
  return toolResult({
    error: tool === 'exec' ? { ...error, data: { ...error.data, appliedNothing } } : error,
  });
}

export function asSentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

export const NOTHING_RAN_CODES: ReadonlySet<string> = new Set([
  'invalid-arguments',
  'unknown-tool',
  'legacy-arguments',
  'client-outdated',
]);

type MayHaveRunSubject = 'change' | 'tool';

const MAY_HAVE_RUN: Readonly<Record<MayHaveRunSubject, string>> = {
  change: 'The change may already have been applied',
  tool: 'The tool may already have run',
};

export function statesMayHaveRun(text: string): boolean {
  return Object.values(MAY_HAVE_RUN).some((sentence) => text.includes(sentence));
}

export function mayHaveRunFailure(
  subject: MayHaveRunSubject,
  what: string,
  advice?: string,
): { readonly message: string; readonly retryable: false } {
  const readFirst =
    advice === undefined
      ? `${MAY_HAVE_RUN[subject]}, so read the current state before trying again.`
      : `${asSentence(advice)} ${MAY_HAVE_RUN[subject]}, so read the current state first.`;
  return { message: `${asSentence(what)} ${readFirst}`, retryable: false };
}

export function mayHaveRunUnreadable(
  subject: MayHaveRunSubject,
  what: string,
  advice: string,
): { readonly message: string; readonly retryable: false } {
  return {
    message: `${asSentence(what)} ${MAY_HAVE_RUN[subject]}, and there is no state to read that shows whether it was. ${asSentence(advice)}`,
    retryable: false,
  };
}

export function mayHaveRunReadFirst(
  subject: MayHaveRunSubject,
  what: string,
  then: string,
): { readonly message: string; readonly retryable: false } {
  return {
    message: `${asSentence(what)} ${MAY_HAVE_RUN[subject]}, so read the current state before trying again. ${asSentence(then)}`,
    retryable: false,
  };
}

export function failureMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
