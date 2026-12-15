import { format } from 'jsonc-parser';

export interface JsonWhitespaceEdit {
  readonly from: number;
  readonly to: number;
  readonly insert: string;
}

export function jsonFormattingEdits(text: string, indent: string): JsonWhitespaceEdit[] | null {
  try {
    JSON.parse(text);
  } catch {
    return null;
  }
  return format(text, undefined, {
    insertSpaces: !indent.includes('\t'),
    tabSize: indent.length,
    eol: '\n',
    insertFinalNewline: text.endsWith('\n'),
  }).map((edit) => ({ from: edit.offset, to: edit.offset + edit.length, insert: edit.content }));
}
