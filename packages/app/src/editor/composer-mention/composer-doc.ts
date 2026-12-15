import type { JSONContent } from '@tiptap/core';

export function composerDocHasContent(doc: JSONContent | null | undefined): boolean {
  const blocks = doc?.content;
  if (!Array.isArray(blocks)) return false;
  return blocks.some((block) => Array.isArray(block.content) && block.content.length > 0);
}
