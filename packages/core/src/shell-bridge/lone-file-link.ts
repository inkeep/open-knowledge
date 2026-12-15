import * as z from 'zod';
import { classifyWikiLinkTarget, wikiAssetTargetPath } from '../utils/link-targets.ts';

const LoneFileLinkKindSchema = z.enum(['wiki', 'markdown']);
export type LoneFileLinkKind = z.output<typeof LoneFileLinkKindSchema>;

export const LoneFileLinkRequestSchema = z.object({
  text: z.string(),
  kind: LoneFileLinkKindSchema,
});
export type LoneFileLinkRequest = z.output<typeof LoneFileLinkRequestSchema>;
export type LoneFileLinkRequestInput = z.input<typeof LoneFileLinkRequestSchema>;

export const LoneFileLinkOutcomeSchema = z.enum([
  'opened',
  'ambiguous',
  'not-found',
  'blocked',
  'failed',
]);
export type LoneFileLinkOutcome = z.output<typeof LoneFileLinkOutcomeSchema>;

const PATH_SEGMENT_RE = /[^/\\]+/g;
const MARKDOWN_ANCHOR_OR_QUERY_RE = /[#?]/;
const WIKI_ANCHOR_RE = /#/;

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function wikiTargetAsWritten(target: string): string {
  return classifyWikiLinkTarget(target, null)?.kind === 'asset'
    ? wikiAssetTargetPath(target)
    : target;
}

export function loneFileLinkPathAsWritten(link: LoneFileLinkRequest): string {
  const trimmed = link.text.trim();
  const wiki = link.kind === 'wiki';
  const cut = trimmed.search(wiki ? WIKI_ANCHOR_RE : MARKDOWN_ANCHOR_OR_QUERY_RE);
  const linked = cut >= 0 ? trimmed.slice(0, cut) : trimmed;
  return wiki ? wikiTargetAsWritten(linked) : linked.replace(PATH_SEGMENT_RE, decodeSegment);
}
