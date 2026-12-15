import { isPublicApiAnswerObject } from '@inkeep/openknowledge-core/public-api';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { deviceSettingsEarlierAnswer } from '../device-settings.ts';
import { fillRelayedAssetVersionTimes } from '../generated/extras/asset-version-times.ts';
import { fillRelayedRecordIds, withAnswerMirror } from '../generated/extras/record-ids.ts';
import { apiOperationsOf, chosenApiOperation } from '../generated/tools/operations.ts';
import { advertisesRelayedToolList } from './relayed-tool-lists.ts';
import type { FederatedRelay } from './types.ts';

function fillRelayedEarlierAnswer(
  name: string,
  result: CallToolResult,
  args: Record<string, unknown>,
): CallToolResult {
  const ops = apiOperationsOf(name);
  const operation = ops.length === 1 ? ops[0] : chosenApiOperation({ name, ops }, args);
  const fill =
    operation?.operation.meta.earlierAnswer ??
    (name === 'settings' ? deviceSettingsEarlierAnswer(args) : undefined);
  if (fill === undefined || !isPublicApiAnswerObject(result.structuredContent)) return result;
  const filled = fill(result.structuredContent);
  if (!isPublicApiAnswerObject(filled)) return result;
  return {
    ...result,
    content: withAnswerMirror(result.content, filled),
    structuredContent: filled,
  };
}

export function fillRelayedBrainAnswer(
  name: string,
  result: CallToolResult,
  args: Record<string, unknown>,
  relay?: FederatedRelay,
): CallToolResult {
  if (result.isError) return result;
  const answered =
    relay !== undefined && advertisesRelayedToolList(relay)
      ? result
      : fillRelayedEarlierAnswer(name, result, args);
  return fillRelayedAssetVersionTimes(name, fillRelayedRecordIds(name, answered, args), args);
}
