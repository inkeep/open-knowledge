const RGI_SUBDIVISION_FLAG =
  '\u{1F3F4}\u{E0067}\u{E0062}(?:\u{E0065}\u{E006E}\u{E0067}|\u{E0073}\u{E0063}\u{E0074}|\u{E0077}\u{E006C}\u{E0073})\u{E007F}';

const UNSAFE_NAME_CHARACTER = new RegExp(
  `(${RGI_SUBDIVISION_FLAG})|[\\p{Cc}\\p{Zl}\\p{Zp}\\p{Bidi_Control}\\u200B\\uFEFF\\u{E0000}-\\u{E007F}]`,
  'gu',
);

const STRAY_TAG_CHARACTER = new RegExp(`(${RGI_SUBDIVISION_FLAG})|[\\u{E0000}-\\u{E007F}]`, 'gu');

function visibleCodePoint(character: string): string {
  const codePoint = character.codePointAt(0) ?? 0;
  return codePoint > 0xffff
    ? `\\u{${codePoint.toString(16)}}`
    : `\\u${codePoint.toString(16).padStart(4, '0')}`;
}

function neutralise(text: string, pattern: RegExp, replace: (character: string) => string): string {
  return text.replace(pattern, (character: string, flag: string | undefined) =>
    flag === undefined ? replace(character) : flag,
  );
}

export function escapeNameForDisplay(name: string): string {
  return neutralise(name, UNSAFE_NAME_CHARACTER, visibleCodePoint);
}

const INVISIBLE_CHARACTER = /[\p{Default_Ignorable_Code_Point}\u1806]/gu;

export function escapeNameForPrompt(name: string): string {
  return escapeNameForDisplay(name).replace(INVISIBLE_CHARACTER, visibleCodePoint);
}

export function spellNameByCodePoint(name: string): string {
  return name.replace(/[^\x20-\x7e]/gu, visibleCodePoint);
}

export function escapeStrayTagCharacters(text: string): string {
  return neutralise(text, STRAY_TAG_CHARACTER, visibleCodePoint);
}

export function holdsStrayTagCharacter(text: string): boolean {
  for (const match of text.matchAll(STRAY_TAG_CHARACTER)) if (match[1] === undefined) return true;
  return false;
}

export function holdsUnsafeNameCharacter(name: string): boolean {
  return stripNameForDownload(name) !== name;
}

export function escapeStrayTagCharactersInNames(text: string, names: Iterable<string>): string {
  const tagged = [...new Set(names)]
    .filter(holdsStrayTagCharacter)
    .sort((a, b) => b.length - a.length);
  return tagged.reduce(
    (shown, name) => shown.replaceAll(name, escapeStrayTagCharacters(name)),
    text,
  );
}

export function stripNameForDownload(name: string): string {
  return neutralise(name, UNSAFE_NAME_CHARACTER, () => '');
}

export function encodeNameForLink(name: string): string {
  return neutralise(name, UNSAFE_NAME_CHARACTER, (character) => encodeURIComponent(character));
}

const RFC_8187_ATTR_CHAR = /[A-Za-z0-9!#$&+\-.^_`|~]/;

export function encodeRfc8187(value: string): string {
  let encoded = '';
  for (const byte of new TextEncoder().encode(value)) {
    const char = String.fromCharCode(byte);
    encoded +=
      byte < 0x80 && RFC_8187_ATTR_CHAR.test(char)
        ? char
        : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return encoded;
}

const QUOTED_FILENAME_CHAR = /[A-Za-z0-9 !#$&'()+,\-.=@[\]^_`{}~]/;

function quotedFilename(filename: string): string {
  return [...filename].map((char) => (QUOTED_FILENAME_CHAR.test(char) ? char : '_')).join('');
}

const NAMELESS_DOWNLOAD = 'file';

export function namedContentDisposition(
  disposition: 'inline' | 'attachment',
  filename: string,
): string {
  const saved = stripNameForDownload(filename) || NAMELESS_DOWNLOAD;
  return `${disposition}; filename="${quotedFilename(saved)}"; filename*=UTF-8''${encodeRfc8187(saved)}`;
}
