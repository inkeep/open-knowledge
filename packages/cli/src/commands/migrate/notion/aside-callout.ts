import { visibleMarkdown } from './link-targets.ts';

const ASIDE = /<aside>\s*([\s\S]*?)\s*<\/aside>/g;
const LEADING_EMOJI = /^(?:\p{Extended_Pictographic}️?\s*)+/u;

export function asideToCallout(markdown: string): string {
  if (!markdown.includes('<aside>') && !markdown.includes('[!note]')) return markdown;
  const visible = visibleMarkdown(markdown);
  const result = markdown.replace(ASIDE, (match, rawInner: string, offset: number) => {
    if (!visible.startsWith('<aside>', offset)) return match;
    const prefix = markdown.slice(markdown.lastIndexOf('\n', offset - 1) + 1, offset);
    const indent = prefix.trim() === '' ? prefix : '';
    const lines = rawInner
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((line, index) => (index && line.startsWith(indent) ? line.slice(indent.length) : line));
    lines[0] = lines[0].replace(LEADING_EMOJI, '');
    while (lines.length && !lines[0].trim()) lines.shift();
    const body = lines.map((line) => indent + (line.trim() === '' ? '>' : `> ${line}`)).join('\n');
    return body ? `> [!note]\n${body}` : '> [!note]';
  });
  const mask = visibleMarkdown(result);
  return result.replace(
    /^(([ \t]*)> \[!note\]\r?\n)\2> <img [^>\n]*\bsrc="(?:https?:\/\/(?:www\.notion\.so|app\.notion\.com))?\/icons\/[\w-]+\.svg"[^>\n]*\/>[ \t]*\r?\n(?:\2>[ \t]*\r?\n)?/gm,
    (match, note: string, indent: string, offset: number) =>
      mask.startsWith('> [!note]', offset + indent.length) ? note : match,
  );
}
