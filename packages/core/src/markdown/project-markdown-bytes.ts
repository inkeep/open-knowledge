import type { Nodes, Root } from 'mdast';

const encoder = new TextEncoder();

function literalBytes(value: string, indent: number) {
  let bytes = encoder.encode(value).byteLength;
  if (indent) {
    for (const char of value) {
      if (char === '\r' || char === '\n') bytes += indent;
    }
  }
  return bytes;
}

function escapedBytes(value: string, indent: number) {
  let bytes = 2 * literalBytes(value, indent);
  for (const char of value) {
    if (char === '\r' || char === '\n') bytes += 12;
  }
  return bytes;
}

function project(node: Nodes, indent: number): number {
  let bytes = 32 + 3 * indent;
  if (node.type === 'table') {
    const widths: number[] = [];
    for (const row of node.children) {
      for (const [index, cell] of row.children.entries()) {
        const size = project(cell, 0);
        widths[index] = Math.max(widths[index] ?? 0, size);
        bytes += size;
      }
    }
    const line = widths.reduce((sum, width) => sum + width + 3, indent + 2);
    return bytes + (node.children.length + 1) * line;
  }

  if (node.type === 'blockquote') indent += 2;
  if (node.type === 'list') indent += node.ordered ? 28 : 4;
  if ('children' in node) {
    for (const child of node.children) bytes += project(child, indent);
  }
  if (node.type === 'heading' && node.depth <= 2) return 2 * bytes;
  if (node.type === 'html') return bytes + literalBytes(node.value, indent);
  if ('value' in node) bytes += escapedBytes(node.value, indent);
  if (node.type === 'link' || node.type === 'image') {
    bytes += escapedBytes(node.url, indent);
    if (node.title) bytes += escapedBytes(node.title, indent);
    if (node.type === 'image' && node.alt) bytes += escapedBytes(node.alt, indent);
  }
  if (node.type === 'code' || node.type === 'inlineCode') {
    for (const char of node.value) {
      if (char === '`') bytes += 2;
    }
    if (node.type === 'code' && node.lang) bytes += 6 * literalBytes(node.lang, indent);
  }
  return bytes;
}

export function projectMarkdownBytes(tree: Root): number {
  return project(tree, 0);
}
