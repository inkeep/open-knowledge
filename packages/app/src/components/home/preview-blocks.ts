import { stripFrontmatter } from '@inkeep/openknowledge-core/extensions/frontmatter';
import { markdownToPlainText } from '@inkeep/openknowledge-core/markdown/plain-text';
import { createCodeFenceTracker } from '@inkeep/openknowledge-core/utils/code-fence-tracker';
import { resolveHeadingMentions } from '@inkeep/openknowledge-core/utils/heading-scan';
import { stripLineMarkup } from '@/editor/link-preview/doc-excerpt';

export type PreviewBlock =
  | { readonly kind: 'h1' | 'h2' | 'p' | 'li'; readonly text: string }
  | { readonly kind: 'task'; readonly text: string; readonly done: boolean };

const HEADING = /^(#{1,6})\s+/;
const TASK = /^\s*[-*+]\s+\[([ xX])\]\s+/;
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+/;
const TABLE_ROW = /^\s*\|/;
const MAX_SCAN_LINES = 200;

export function previewBlocks(
  markdown: string,
  limit = 14,
  resolveMentionName?: (userId: string) => string,
): PreviewBlock[] {
  const isInCodeFence = createCodeFenceTracker();
  const blocks: PreviewBlock[] = [];
  let paragraph: string[] = [];
  const endParagraph = () => {
    if (paragraph.length > 0) blocks.push({ kind: 'p', text: paragraph.join(' ') });
    paragraph = [];
  };

  const lines = stripFrontmatter(markdown).body.split('\n').slice(0, MAX_SCAN_LINES);
  for (const raw of lines) {
    if (blocks.length >= limit) break;
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (isInCodeFence(line) || TABLE_ROW.test(line)) {
      endParagraph();
      continue;
    }
    const heading = HEADING.exec(line);
    const task = TASK.exec(line);
    const content = (task ? line.slice(task[0].length) : line).trimStart();
    const text =
      resolveMentionName !== undefined && resolveHeadingMentions(content, () => '') !== content
        ? markdownToPlainText(content, resolveMentionName)
        : stripLineMarkup(content);
    if (!text) {
      endParagraph();
      continue;
    }
    if (heading) {
      endParagraph();
      blocks.push({ kind: heading[1] === '#' ? 'h1' : 'h2', text });
    } else if (task) {
      endParagraph();
      blocks.push({ kind: 'task', text, done: task[1] !== ' ' });
    } else if (LIST_ITEM.test(line)) {
      endParagraph();
      blocks.push({ kind: 'li', text });
    } else {
      paragraph.push(text);
    }
  }
  endParagraph();
  return blocks.slice(0, limit);
}
