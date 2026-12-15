import { isPublicApiAnswerObject } from '@inkeep/openknowledge-core/public-api';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { chosenOpKind, timestampNamed } from '../tools/operations.ts';
import { withAnswerMirror } from './record-ids.ts';

type Answer = Record<string, unknown>;

function versionPage(answer: Answer): Answer {
  const items = answer.items;
  if (!Array.isArray(items)) return answer;
  const named = items.map((item: Answer) => timestampNamed('createdAt', item));
  return named.some((item, at) => item !== items[at]) ? { ...answer, items: named } : answer;
}

const ASSET_VERSION_TIMES: Readonly<Partial<Record<string, (answer: Answer) => Answer>>> = {
  list_asset: versionPage,
  get_asset: (answer) => timestampNamed('createdAt', answer),
  restore_asset: (answer) => timestampNamed('restoredAt', answer),
};

export function fillRelayedAssetVersionTimes(
  tool: string,
  result: CallToolResult,
  args: Record<string, unknown>,
): CallToolResult {
  const kind = chosenOpKind(args);
  const fill =
    tool === 'versions' && typeof kind === 'string' ? ASSET_VERSION_TIMES[kind] : undefined;
  if (fill === undefined || !isPublicApiAnswerObject(result.structuredContent)) return result;
  const filled = fill(result.structuredContent);
  if (filled === result.structuredContent) return result;
  return {
    ...result,
    content: withAnswerMirror(result.content, filled),
    structuredContent: filled,
  };
}
