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

export const LoneFileLinkOutcomeSchema = z.enum(['opened', 'not-found', 'blocked', 'failed']);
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

function lastSegment(path: string): string {
  return path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);
}

function namesFolder(segment: string): boolean {
  return segment === '' || segment === '.' || segment === '..';
}

function hasExtension(segment: string): boolean {
  return segment.indexOf('.', 1) !== -1;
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

export function loneFileLinkRelativePath(link: LoneFileLinkRequest): string {
  const asWritten = loneFileLinkPathAsWritten(link);
  const leaf = lastSegment(asWritten);
  if (namesFolder(leaf) || hasExtension(leaf)) return asWritten;
  return `${asWritten}.md`;
}
