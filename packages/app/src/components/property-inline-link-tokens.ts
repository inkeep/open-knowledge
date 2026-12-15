import { parseWikiLink } from '@inkeep/openknowledge-core/extensions/wiki-link';
import { markdownDestinationScanner } from '@inkeep/openknowledge-core/markdown/inline-link';

export type PropertyInlineSegment =
  | { type: 'text'; value: string }
  | {
      type: 'wikilink';
      raw: string;
      target: string;
      alias: string | null;
      anchor: string | null;
    }
  | { type: 'link'; raw: string; text: string; url: string }
  | { type: 'autolink'; raw: string; url: string };

function firstParenthesisReader(
  text: string,
): (start: number) => { url: string; end: number } | null {
  let noCloseFrom = text.length;
  return (start) => {
    let close = start;
    while (close < noCloseFrom && text[close] !== ')') close++;
    if (close >= noCloseFrom) {
      noCloseFrom = Math.min(noCloseFrom, start);
      return null;
    }
    return { url: text.slice(start, close).trim(), end: close + 1 };
  };
}

function markdownLinkReader(
  text: string,
): (start: number) => { raw: string; text: string; url: string } | null {
  const readDestination = markdownDestinationScanner(text);
  const readUntilFirstParenthesis = firstParenthesisReader(text);
  return (start) => {
    let textEnd = start + 1;
    while (textEnd < text.length && text[textEnd] !== ']') {
      if (text[textEnd] === '[') return null;
      textEnd++;
    }
    if (text[textEnd + 1] !== '(') return null;
    const urlStart = textEnd + 2;
    const link = readDestination(start, urlStart);
    const destination = link
      ? { url: link.href.trim(), end: link.end }
      : readUntilFirstParenthesis(urlStart);
    if (!destination?.url) return null;
    return {
      raw: text.slice(start, destination.end),
      text: text.slice(start + 1, textEnd),
      url: destination.url,
    };
  };
}

const AUTOLINK_RE = /^https?:\/\/[^\s<>"'`]+/i;
const TRAILING_PUNCT_RE = /[.,;:!?]+$/;

function parseAutolink(src: string): { raw: string; url: string } | null {
  const match = AUTOLINK_RE.exec(src);
  if (!match) return null;
  let url = match[0];
  if (url.endsWith(')') && !url.slice(0, -1).includes('(')) {
    url = url.slice(0, -1);
  }
  url = url.replace(TRAILING_PUNCT_RE, '');
  if (!url) return null;
  return { raw: url, url };
}

export function tokenizePropertyInlineLinks(text: string): PropertyInlineSegment[] {
  const out: PropertyInlineSegment[] = [];
  const markdownLinkAt = markdownLinkReader(text);
  let i = 0;
  let plainStart = 0;

  function flushPlain(end: number): void {
    if (end > plainStart) out.push({ type: 'text', value: text.slice(plainStart, end) });
  }

  while (i < text.length) {
    if (text[i] === '[' && text[i + 1] === '[') {
      const wiki = parseWikiLink(text.slice(i));
      if (wiki) {
        flushPlain(i);
        out.push({
          type: 'wikilink',
          raw: wiki.raw,
          target: wiki.target,
          alias: wiki.alias,
          anchor: wiki.anchor,
        });
        i += wiki.raw.length;
        plainStart = i;
        continue;
      }
    }
    if (text[i] === '[') {
      const md = markdownLinkAt(i);
      if (md) {
        flushPlain(i);
        out.push({ type: 'link', raw: md.raw, text: md.text, url: md.url });
        i += md.raw.length;
        plainStart = i;
        continue;
      }
    }
    if ((text[i] === 'h' || text[i] === 'H') && /^https?:\/\//i.test(text.slice(i, i + 8))) {
      const auto = parseAutolink(text.slice(i));
      if (auto) {
        flushPlain(i);
        out.push({ type: 'autolink', raw: auto.raw, url: auto.url });
        i += auto.raw.length;
        plainStart = i;
        continue;
      }
    }
    i++;
  }
  flushPlain(text.length);
  return out;
}

export function hasInlineLinks(text: string): boolean {
  if (!text) return false;
  if (!text.includes('[[') && !text.includes('](') && !/https?:\/\//i.test(text)) return false;
  return tokenizePropertyInlineLinks(text).some((seg) => seg.type !== 'text');
}
