interface MdastNode {
  type: string;
  value?: string;
  url?: string;
  title?: string | null;
  children?: MdastNode[];
}

const GITHUB_REFERENCE =
  /(?<![\w./-])([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100})#(\d{1,10})\b/g;

const LEAVE_ALONE: ReadonlySet<string> = new Set(['link', 'linkReference', 'definition']);

export function remarkReferenceLinks() {
  return (tree: MdastNode): void => {
    try {
      rewriteNode(tree);
    } catch (err) {
      console.warn('[remarkReferenceLinks] rewrite failed, partial rewrites may remain', err);
    }
  };
}

function rewriteNode(node: MdastNode): void {
  const children = node.children;
  if (children === undefined) return;
  const next: MdastNode[] = [];
  for (const child of children) {
    if (child === undefined || child === null) continue;
    if (LEAVE_ALONE.has(child.type)) {
      next.push(child);
      continue;
    }
    if (child.type === 'text' && typeof child.value === 'string') {
      next.push(...splitText(child.value));
      continue;
    }
    rewriteNode(child);
    next.push(child);
  }
  node.children = next;
}

function splitText(value: string): MdastNode[] {
  const out: MdastNode[] = [];
  let cursor = 0;
  for (const match of value.matchAll(GITHUB_REFERENCE)) {
    if (match.index > cursor) out.push({ type: 'text', value: value.slice(cursor, match.index) });
    out.push({
      type: 'link',
      url: `https://github.com/${match[1]}/${match[2]}/issues/${match[3]}`,
      title: null,
      children: [{ type: 'text', value: match[0] }],
    });
    cursor = match.index + match[0].length;
  }
  if (cursor === 0) return [{ type: 'text', value }];
  if (cursor < value.length) out.push({ type: 'text', value: value.slice(cursor) });
  return out;
}
