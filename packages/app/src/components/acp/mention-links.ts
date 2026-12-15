import type { AttachmentPart } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { hashFromAssetPath, hashFromFolderPath } from '@/lib/doc-hash';
import { isPagePath } from '@/lib/listed-entry';

export interface MentionLink {
  readonly text: string;
  readonly href: string;
}

interface MdastNode {
  type: string;
  value?: string;
  url?: string;
  title?: string | null;
  children?: MdastNode[];
}

const PATH_CONTINUES = /[\p{L}\p{M}\p{N}_/-]/u;

export function fileMentionLinks(attachments: readonly AttachmentPart[]): MentionLink[] {
  const links: MentionLink[] = [];
  for (const attachment of attachments) {
    if (attachment.kind === 'folder') {
      links.push({ text: `@${attachment.path}`, href: hashFromFolderPath(attachment.path) });
    } else if (
      attachment.kind === 'project-file' &&
      attachment.open !== true &&
      !isPagePath(attachment.path)
    ) {
      links.push({ text: `@${attachment.path}`, href: hashFromAssetPath(attachment.path) });
    }
  }
  return links.sort((a, b) => b.text.length - a.text.length);
}

export function remarkMentionLinks(links: readonly MentionLink[]) {
  return () =>
    (tree: MdastNode): void => {
      if (links.length > 0) linkMentions(tree, links);
    };
}

function linkMentions(node: MdastNode, links: readonly MentionLink[]): void {
  if (node.children === undefined) return;
  const next: MdastNode[] = [];
  for (const child of node.children) {
    if (child.type === 'text' && typeof child.value === 'string') {
      next.push(...splitAtMentions(child.value, links));
      continue;
    }
    if (child.type !== 'link' && child.type !== 'linkReference') linkMentions(child, links);
    next.push(child);
  }
  node.children = next;
}

function splitAtMentions(value: string, links: readonly MentionLink[]): MdastNode[] {
  const nodes: MdastNode[] = [];
  let start = 0;
  let cursor = 0;
  while (cursor < value.length) {
    const at = value.indexOf('@', cursor);
    if (at === -1) break;
    const link = links.find(
      (candidate) =>
        value.startsWith(candidate.text, at) &&
        !PATH_CONTINUES.test(value.charAt(at + candidate.text.length)),
    );
    if (link === undefined) {
      cursor = at + 1;
      continue;
    }
    if (at > start) nodes.push({ type: 'text', value: value.slice(start, at) });
    nodes.push({
      type: 'link',
      url: link.href,
      title: null,
      children: [{ type: 'text', value: link.text }],
    });
    start = at + link.text.length;
    cursor = start;
  }
  if (start < value.length) nodes.push({ type: 'text', value: value.slice(start) });
  return nodes;
}
