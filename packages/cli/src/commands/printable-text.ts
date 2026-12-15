import { stripVTControlCharacters } from 'node:util';

export function printableText(text: string): string {
  return Array.from(stripVTControlCharacters(text), (char) => {
    const code = char.codePointAt(0) ?? 0;
    return code < 0x20 || code === 0x7f ? ' ' : char;
  }).join('');
}
