import type { CallToolResult } from '@modelcontextprotocol/server';
import { BRAIN_PAGE_GUIDANCE } from '../generated/tools/registry.ts';
import { FORWARDED_CALL_META_KEY } from './protocol.ts';

const PAGE_PATH = /\.mdx?$/i;

function isPageWrite(entry: unknown): boolean {
  if (typeof entry !== 'object' || entry === null) return false;
  const { op, path, kind } = entry as { op?: unknown; path?: unknown; kind?: unknown };
  return (
    (op === 'create' || op === 'update') &&
    kind !== 'asset' &&
    typeof path === 'string' &&
    PAGE_PATH.test(path)
  );
}

export function wrotePage(result: CallToolResult): boolean {
  const structured: unknown = result.structuredContent;
  const wrote =
    typeof structured === 'object' && structured !== null
      ? (structured as { wrote?: unknown }).wrote
      : undefined;
  return Array.isArray(wrote) && wrote.some(isPageWrite);
}

export function withPageGuidance(result: CallToolResult): CallToolResult {
  if (result.isError === true) return result;
  return { ...result, content: [...result.content, { type: 'text', text: BRAIN_PAGE_GUIDANCE }] };
}

export function isForwardedCall(meta: Readonly<Record<string, unknown>> | undefined): boolean {
  return meta?.[FORWARDED_CALL_META_KEY] === true;
}
