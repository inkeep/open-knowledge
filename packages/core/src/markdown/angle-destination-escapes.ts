const ASCII_PUNCTUATION_RE = /^[!-/:-@[-`{-~]$/;

export function isAsciiPunctuation(ch: string | undefined): boolean {
  return ch !== undefined && ASCII_PUNCTUATION_RE.test(ch);
}

export function unescapeLinkDestination(destination: string): string {
  return destination.replace(/\\([!-/:-@[-`{-~])/g, '$1');
}

function angleDestinationEscapesBracket(ch: string | undefined): boolean {
  return ch === '<' || ch === '>';
}

export function angleDestinationEscapesBackslashBefore(next: string | undefined): boolean {
  return next === undefined || isAsciiPunctuation(next);
}

export function angleDestinationReproducesEscapeOf(ch: string | undefined): boolean {
  return angleDestinationEscapesBracket(ch) || ch === '\\';
}

export function formatAngleDestination(url: string, escapePipes = false): string {
  let out = '<';
  for (let i = 0; i < url.length; i++) {
    const ch = url[i];
    if (angleDestinationEscapesBracket(ch) || (escapePipes && ch === '|')) {
      out += `\\${ch}`;
    } else if (ch === '\n') {
      out += '&#xA;';
    } else if (ch === '\r') {
      out += '&#xD;';
    } else if (ch === '\\') {
      out += angleDestinationEscapesBackslashBefore(url[i + 1]) ? '\\\\' : '\\';
    } else {
      out += ch;
    }
  }
  return `${out}>`;
}

function rawDestinationParensBalanced(url: string): boolean {
  let depth = 0;
  for (const ch of url) {
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

export function formatLinkUrl(url: string): string {
  if (!url) return '';
  if (rawDestinationParensBalanced(url)) return url;
  return url.replace(/[\\()]/g, '\\$&');
}

function escapeRawDestinationBackslashes(url: string): string {
  let out = '';
  for (let i = 0; i < url.length; i++) {
    const ch = url[i];
    out += ch === '\\' && angleDestinationEscapesBackslashBefore(url[i + 1]) ? '\\\\' : ch;
  }
  return out;
}

export function formatRawDestination(url: string): string {
  return rawDestinationParensBalanced(url)
    ? escapeRawDestinationBackslashes(url)
    : formatLinkUrl(url);
}
