import { basename, dirname, extname, join } from 'node:path';
import {
  DOCUMENT_OPEN_BYTE_LIMIT,
  encodeHrefPath,
  stripFrontmatter,
} from '@inkeep/openknowledge-core';
import { markdownSourcePositions } from '@inkeep/openknowledge-core/markdown';
import { pathKey } from './paths.ts';
import type { Plan } from './plan.ts';

function blocks(markdown: string) {
  const { frontmatter, body } = stripFrontmatter(markdown);
  if (
    /^\s*\[[^\]]+\]:/m.test(body) ||
    /^---\r?\n/.test(body) ||
    /<(?:pre|table|details|script|style)\b|<!--/i.test(body)
  )
    return [];
  const { starts } = markdownSourcePositions(body);
  const offsets = [0, ...starts.slice(1).map((offset) => frontmatter.length + offset)];
  return offsets.map((offset, index) => markdown.slice(offset, offsets[index + 1]));
}

export function splitPage(path: string, content: string, reserved: Set<string>) {
  const limit = DOCUMENT_OPEN_BYTE_LIMIT;
  const parts: string[] = [];
  let size = 0;
  for (const block of blocks(content)) {
    const bytes = Buffer.byteLength(block);
    if (bytes > limit) return null;
    if (size + bytes > limit || parts.length === 0) {
      parts.push('');
      size = 0;
    }
    parts[parts.length - 1] += block;
    size += bytes;
  }
  if (parts.length < 2) return null;
  const ext = extname(path);
  const additions: Plan['changes'] = [];
  const links: string[] = [];
  for (const [index, part] of parts.slice(1).entries()) {
    const name = `${basename(path, ext)} - part ${index + 2}${ext}`;
    const dest = join(dirname(path), name);
    if (Buffer.byteLength(name) > 255 || reserved.has(pathKey(dest))) return null;
    additions.push({ path: dest, content: part, create: true });
    links.push(`[Part ${index + 2}](${encodeHrefPath(name)})`);
  }
  const first = `${parts[0]}\n\n${links.join(' · ')}\n`;
  if (Buffer.byteLength(first) > limit) return null;
  for (const change of additions) reserved.add(pathKey(change.path));
  return { first, additions };
}
