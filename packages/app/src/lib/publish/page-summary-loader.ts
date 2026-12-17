import type { FrontmatterDocProvider } from '@inkeep/openknowledge-core/bridge';
import { settledMentionNames } from '@/editor/mentions/mention-discovery';
import type { PageSummary, pageSummaryOf } from './page-summary';

export async function summaryOnDemand(
  ...[provider, ...rest]: Parameters<typeof pageSummaryOf>
): Promise<PageSummary> {
  const page: FrontmatterDocProvider = {
    document: provider.document,
    on: (event, listener) => provider.on(event, listener),
    off: (event, listener) => provider.off(event, listener),
  };
  const [editor, documentPath, untitled, nameOf] = rest;
  const summaries = await import('./page-summary');
  const mentioned = new Set<string>();
  const first = summaries.pageSummaryOf(page, editor, documentPath, untitled, (userId) => {
    mentioned.add(userId);
    return nameOf(userId);
  });
  if (mentioned.size === 0) return first;
  const settled = await settledMentionNames(mentioned);
  if (settled.size === 0) return first;
  return summaries.pageSummaryOf(
    page,
    editor,
    documentPath,
    untitled,
    (userId) => settled.get(userId) ?? nameOf(userId),
  );
}
