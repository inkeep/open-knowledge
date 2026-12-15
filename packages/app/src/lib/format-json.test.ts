import { describe, expect, test } from 'vitest';
import { jsonFormattingEdits } from './format-json';

function formatted(text: string, indent: string): string | null {
  const edits = jsonFormattingEdits(text, indent);
  if (edits === null) return null;
  return edits.reduceRight(
    (result, edit) => result.slice(0, edit.from) + edit.insert + result.slice(edit.to),
    text,
  );
}

describe('jsonFormattingEdits', () => {
  test('spreads minified JSON over lines indented with the unit it is given', () => {
    expect(formatted('{"a":1,"b":[true,null],"c":{"d":"x"}}', '  ')).toBe(
      '{\n  "a": 1,\n  "b": [\n    true,\n    null\n  ],\n  "c": {\n    "d": "x"\n  }\n}',
    );
    expect(formatted('[1,[2]]', '\t')).toBe('[\n\t1,\n\t[\n\t\t2\n\t]\n]');
  });

  test('changes only whitespace, so every key and value stays as written', () => {
    const text =
      '{"id":12345678901234567890,"rate":1.50e-3,"neg":-0.0,"s":"tab\\t \\"q\\" , : { [","path":"C:\\\\dir\\\\","b":2,"b":5}';
    const edits = jsonFormattingEdits(text, '  ');
    expect(edits?.length).toBeGreaterThan(0);
    for (const edit of edits ?? []) {
      expect(text.slice(edit.from, edit.to)).toMatch(/^\s*$/);
      expect(edit.insert).toMatch(/^\s*$/);
    }
    expect(formatted(text, '  ')).toBe(
      '{\n  "id": 12345678901234567890,\n  "rate": 1.50e-3,\n  "neg": -0.0,\n  "s": "tab\\t \\"q\\" , : { [",\n  "path": "C:\\\\dir\\\\",\n  "b": 2,\n  "b": 5\n}',
    );
  });

  test('keeps a final newline only when the file has one', () => {
    expect(formatted('{"a":1}\n', '  ')).toBe('{\n  "a": 1\n}\n');
    expect(formatted('{"a":1}', '  ')).toBe('{\n  "a": 1\n}');
  });

  test('returns null for text that is not JSON', () => {
    expect(jsonFormattingEdits('{"a":1,}', '  ')).toBeNull();
    expect(jsonFormattingEdits('{"a":1} // note', '  ')).toBeNull();
  });
});
