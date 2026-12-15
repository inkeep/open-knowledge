import {
  commentQuoteText,
  createAnchorResolver,
  stripFrontmatter,
} from '@inkeep/openknowledge-core';
import type { CommentTarget } from '@inkeep/openknowledge-core/comments-api';
import { mdManager, schema } from '../md-manager.ts';
import { parseDocId } from '../storage/doc-id.ts';
import type { DocumentReadService } from '../storage/document-read-service.ts';
import { type DocRegistry, QuarantinedDocumentError } from '../storage/providers.ts';

export function hasUniqueCommentPassage(
  markdown: string,
  quote: string,
  context: { prefix?: string; suffix?: string },
): boolean {
  const parsed = schema.nodeFromJSON(mdManager.parseWithFallback(stripFrontmatter(markdown).body));
  const range = createAnchorResolver(parsed, { onAmbiguous: 'reject', evidence: 'full' })(
    quote,
    context,
  );
  return (
    range !== null &&
    (commentQuoteText(parsed, range.from, range.to) === quote ||
      commentQuoteText(parsed, range.from, range.to, '\n', { media: 'markup' }) === quote)
  );
}

export type CommentPassageReader = (docId: string) => Promise<string | undefined>;

export function commentPassageReader(
  registry: Pick<DocRegistry, 'nameForId'>,
  documents: Pick<DocumentReadService, 'readDoc'>,
): CommentPassageReader {
  return async (docId) => {
    const name = registry.nameForId(parseDocId(docId));
    if (name === undefined) return undefined;
    const read = await documents.readDoc(name);
    return read.ok ? read.content : undefined;
  };
}

export type AgentCommentTargetCheck =
  | 'ok'
  | 'quote-required'
  | 'passage-not-found'
  | 'quarantined'
  | 'unavailable';

export async function checkAgentCommentTarget(
  docId: string,
  target: CommentTarget,
  read: CommentPassageReader,
): Promise<AgentCommentTargetCheck> {
  if (target.kind !== 'text') return 'ok';
  if (!target.quote) return 'quote-required';
  let markdown: string | undefined;
  try {
    markdown = await read(docId);
  } catch (error) {
    return error instanceof QuarantinedDocumentError ? 'quarantined' : 'unavailable';
  }
  return markdown !== undefined && hasUniqueCommentPassage(markdown, target.quote, target)
    ? 'ok'
    : 'passage-not-found';
}
