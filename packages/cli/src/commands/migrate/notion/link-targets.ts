import { maskNonRenderingContexts, stripFrontmatter } from '@inkeep/openknowledge-core';
import { markdownSourcePositions } from '@inkeep/openknowledge-core/markdown';
import {
  formatAngleDestination,
  formatRawDestination,
} from '@inkeep/openknowledge-core/rename-links';

export interface LinkTargetOptions {
  redirectCsv?: boolean;
  resolve?: (
    href: string,
    line: number,
  ) => { href: string; title?: string; database?: ReadonlySet<string> };
}

function maskCodeAndHtml(body: string, codeRanges: { start: number; end: number }[]) {
  let cursor = 0;
  let visible = '';
  for (const { start, end } of codeRanges) {
    visible += body.slice(cursor, start) + body.slice(start, end).replace(/[^\r\n]/g, ' ');
    cursor = end;
  }
  return maskNonRenderingContexts(visible + body.slice(cursor));
}

export function visibleMarkdown(source: string): string {
  const { frontmatter, body } = stripFrontmatter(source);
  const { codeRanges } = markdownSourcePositions(body);
  return frontmatter.replace(/[^\r\n]/g, ' ') + maskCodeAndHtml(body, codeRanges);
}

export function settingsLength(lines: string[], start: number, fields: ReadonlySet<string>) {
  if (lines[start]?.trim() === '' && /^(?:filters|sort):[ \t]+\r?$/.test(lines[start + 1])) {
    let at = start + 1;
    if (lines[at].trimEnd() === 'filters:') {
      at++;
      const first = at;
      while (at < lines.length && fields.has(lines[at].trim())) at++;
      if (at === first) return 0;
    }
    if (lines[at]?.trimEnd() === 'sort:') {
      at++;
      const first = at;
      while (at < lines.length && /^[^\r\n]+: (?:ascending|descending)\r?$/.test(lines[at])) at++;
      if (at === first) return 0;
    }
    return lines[at]?.trim() ? 0 : at - start;
  }
  let end = start;
  while (/^(?:filters|sort):\s*$/.test(lines[end]) && /^ +-[ \t]+property:/.test(lines[end + 1])) {
    end++;
    while (/^ +(?:- +)?(?:property|direction|value|operator|condition|type):/.test(lines[end]))
      end++;
    if (/^\s+\S/.test(lines[end])) return 0;
  }
  return end - start;
}

export function fixLinkTargets(markdown: string, opts: LinkTargetOptions = {}): string {
  if (!markdown.includes('](') && !markdown.includes(']:')) return markdown;
  const { frontmatter, body } = stripFrontmatter(markdown);
  const { destinations, textRanges, codeRanges } = markdownSourcePositions(body);
  const visible = /<(?:code|pre)\b/i.test(body) ? maskCodeAndHtml(body, codeRanges) : body;
  const lines = body.split('\n');
  const lineOffset = frontmatter.split('\n').length - 1;
  const edits: { start: number; end: number; value: string }[] = [];

  function resolve(href: string, line: number) {
    if (opts.resolve) return opts.resolve(href, line + lineOffset);
    return {
      href:
        opts.redirectCsv && !/^[a-z][\w+.-]*:|^#|^\/\//i.test(href)
          ? href.replace(/_all\.csv(?=$|[#?])/i, '.md')
          : href,
    };
  }

  for (const { node, start, end } of destinations) {
    if (visible[start] !== body[start]) continue;
    const pos = node.position;
    if (pos?.start.offset === undefined || pos.end.offset === undefined) continue;
    const { href, title, database } = resolve(node.url, pos.start.line);
    if (href !== node.url) {
      const value =
        body[start] === '<' || /\s/.test(href)
          ? formatAngleDestination(href)
          : formatRawDestination(href);
      edits.push({ start, end, value });
    }
    if (node.type !== 'link') continue;
    const label = pos.start.offset + 1;
    if (title && body.startsWith('[Untitled](', pos.start.offset)) {
      edits.push({
        start: label,
        end: label + 'Untitled'.length,
        value: title.replace(/[\\[\]|]/g, '\\$&'),
      });
    }
    if (
      database &&
      lines[pos.start.line - 1].trim() === body.slice(pos.start.offset, pos.end.offset)
    ) {
      const count = settingsLength(lines, pos.end.line, database);
      if (count) {
        const after = body.indexOf('\n', pos.end.offset) + 1;
        const length = lines.slice(pos.end.line, pos.end.line + count).join('\n').length + 1;
        edits.push({ start: after, end: after + length, value: '' });
      }
    }
  }

  for (const { start, end } of textRanges) {
    const text = visible.slice(start, end);
    for (const match of text.matchAll(
      /(?<!\\)\[[^[\]\n]*\]\(((?:[^()<>[\]\r\n]|\([^()\r\n]*\))+)\)/g,
    )) {
      const raw = match[1];
      if (!/\s/.test(raw) || /^[a-z][\w+.-]*:|^#|^\/\//i.test(raw)) continue;
      const stop = start + match.index + match[0].length - 1;
      const { href } = resolve(raw, body.slice(0, stop).split('\n').length);
      edits.push({ start: stop - raw.length, end: stop, value: formatAngleDestination(href) });
    }
  }
  if (!edits.length) return markdown;
  let result = frontmatter;
  let cursor = 0;
  for (const { start, end, value } of edits.sort((a, b) => a.start - b.start)) {
    if (start < cursor) continue;
    result += body.slice(cursor, start) + value;
    cursor = end;
  }
  return result + body.slice(cursor);
}
