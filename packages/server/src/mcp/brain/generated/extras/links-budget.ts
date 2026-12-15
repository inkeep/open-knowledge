import { LINK_READ_PATHS_MAX } from '@inkeep/openknowledge-core';
import { isPublicApiAnswerObject } from '@inkeep/openknowledge-core/public-api';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { fitToByteBudget, RESPONSE_BYTE_BUDGET } from '../../shared/budget.ts';
import { toolResult } from '../../shared/tool-result.ts';

const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');

const TOO_LARGE = toolResult({
  error: {
    code: 'output-too-large',
    message:
      'This link answer does not fit in one reply even with every link and asset left out, because the fields it always carries are over the reply size limit. Read the page itself with `exec` to see its links, or search page text with `exec` and `grep` to find pages that link to it.',
    retryable: false,
  },
});

type Answer = Readonly<Record<string, unknown>>;

function count(value: unknown): number {
  return typeof value === 'number' ? value : 0;
}

function reply(
  answer: Answer,
  items: readonly unknown[],
  omittedEntries: number,
  targets: readonly unknown[] | undefined,
  omittedTargets: number,
): Record<string, unknown> {
  const { omittedEntryCount: _entries, omittedAssetCount: _targets, ...rest } = answer;
  return {
    ...rest,
    items,
    ...(omittedEntries === 0 ? {} : { omittedEntryCount: omittedEntries }),
    ...(targets === undefined ? {} : { assets: targets }),
    ...(omittedTargets === 0 ? {} : { omittedAssetCount: omittedTargets }),
  };
}

function countFieldBytes(name: string, before: number, after: number): number {
  if (after === before) return 0;
  if (before === 0) return jsonBytes({ [name]: after }) - 1;
  return String(after).length - String(before).length;
}

export const FIRST_ENTRY_TOO_LARGE = toolResult({
  error: {
    code: 'output-too-large',
    message: `The next entry of this list does not fit in one reply. For \`list_dead\`, call again with \`sourcePaths\` naming at most ${LINK_READ_PATHS_MAX} pages at a time, taken from a listing of the brain's pages with \`exec\`. For \`list_forward\`, read the page with \`exec\` to see its links; for \`list_backlinks\`, search page text with \`exec\` and \`grep\` for links to it.`,
    retryable: false,
  },
});

export function entriesKeptAfterCut(
  before: CallToolResult,
  after: CallToolResult,
): number | undefined {
  const was = before.structuredContent;
  const now = after.structuredContent;
  if (!isPublicApiAnswerObject(was) || !isPublicApiAnswerObject(now)) return undefined;
  if (count(now.omittedEntryCount) <= count(was.omittedEntryCount)) return undefined;
  return Array.isArray(now.items) ? now.items.length : undefined;
}

export function withinLinksBudget(result: CallToolResult): CallToolResult {
  const answer = result.structuredContent;
  if (!isPublicApiAnswerObject(answer)) return result;
  const total = jsonBytes(answer);
  if (total <= RESPONSE_BYTE_BUDGET) return result;
  const entries = answer.items;
  if (!Array.isArray(entries)) return result;
  const targets = Array.isArray(answer.assets) ? answer.assets : undefined;
  const priorEntries = count(answer.omittedEntryCount);
  const priorTargets = count(answer.omittedAssetCount);
  const allTargetsOut = priorTargets + (targets?.length ?? 0);
  if (targets !== undefined) {
    const withoutTargets =
      total -
      (jsonBytes(targets) - 2) +
      countFieldBytes('omittedAssetCount', priorTargets, allTargetsOut);
    if (withoutTargets <= RESPONSE_BYTE_BUDGET) {
      const local = fitToByteBudget(targets, RESPONSE_BYTE_BUDGET - withoutTargets);
      return toolResult(
        reply(answer, entries, priorEntries, local.kept, priorTargets + local.omitted),
      );
    }
  }
  const smallest = jsonBytes(
    reply(answer, [], priorEntries + entries.length, targets && [], allTargetsOut),
  );
  if (smallest > RESPONSE_BYTE_BUDGET) return TOO_LARGE;
  const items = fitToByteBudget(entries, RESPONSE_BYTE_BUDGET - smallest);
  const omittedEntries = priorEntries + items.omitted;
  if (targets === undefined)
    return toolResult(reply(answer, items.kept, omittedEntries, undefined, priorTargets));
  const frame = jsonBytes(reply(answer, items.kept, omittedEntries, [], allTargetsOut));
  const local = fitToByteBudget(targets, RESPONSE_BYTE_BUDGET - frame);
  return toolResult(
    reply(answer, items.kept, omittedEntries, local.kept, priorTargets + local.omitted),
  );
}
