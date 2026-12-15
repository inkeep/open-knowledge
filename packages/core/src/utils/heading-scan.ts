import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { visit } from 'unist-util-visit';
import { stripFrontmatter } from '../extensions/frontmatter.ts';
import { remarkUserMention } from '../markdown/user-mention-micromark.ts';
import { createCodeFenceTracker } from './code-fence-tracker.ts';
import { getHeadingSlug, type HeadingEntry } from './slug.ts';

const ATX_HEADING_RE = /^(#{1,6})\s+(.+)$/;
const mentionProcessor = unified().use(remarkParse).use(remarkUserMention);

export function resolveHeadingMentions(
  text: string,
  resolveName: (userId: string) => string,
): string {
  if (!text.includes('<@')) return text;
  const mentions: { start: number; end: number; userId: string }[] = [];
  visit(mentionProcessor.parse(text), 'userMention', (node) => {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start !== undefined && end !== undefined)
      mentions.push({ start, end, userId: node.userId });
  });
  let result = text;
  for (const mention of mentions.reverse()) {
    result = `${result.slice(0, mention.start)}${resolveName(mention.userId)}${result.slice(mention.end)}`;
  }
  return result;
}

export function scanHeadingLine(
  line: string,
  slugCounts: Map<string, number>,
): HeadingEntry | null {
  const stripped = line.endsWith('\r') ? line.slice(0, -1) : line;
  const match = stripped.match(ATX_HEADING_RE);
  if (!match) return null;
  const text = match[2].trim();
  const slug = getHeadingSlug(text, slugCounts);
  if (!slug) return null;
  return { level: match[1].length, text, slug };
}

export function extractHeadings(content: string): HeadingEntry[] {
  const { body } = stripFrontmatter(content);
  const headings: HeadingEntry[] = [];
  const slugCounts = new Map<string, number>();
  const isInCodeFence = createCodeFenceTracker();
  for (const line of body.split('\n')) {
    if (isInCodeFence(line)) continue;
    const heading = scanHeadingLine(line, slugCounts);
    if (heading) headings.push(heading);
  }
  return headings;
}
