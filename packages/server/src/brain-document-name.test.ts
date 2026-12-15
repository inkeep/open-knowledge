import { describe, expect, test } from 'vitest';
import {
  admittedCreateName,
  admittedName,
  admittedNewDocName,
  createSuffix,
  TEMPLATE_NAME_DETAIL,
} from './brain-document-name.ts';
import { createDocExtensions } from './doc-extensions.ts';

describe('admittedCreateName', () => {
  test('strips exactly one markdown suffix, so a dotted name keeps its inner suffix', () => {
    expect(admittedCreateName('notes/beta.md.md')).toBe('notes/beta.md');
    expect(admittedCreateName('notes/beta.mdx.md')).toBe('notes/beta.mdx');
    expect(admittedCreateName('notes/beta.md')).toBe('notes/beta');
    expect(admittedCreateName('notes/beta.mdx')).toBe('notes/beta');
  });

  test('a name without a markdown suffix is its own name', () => {
    expect(admittedCreateName('notes/beta')).toBe('notes/beta');
    expect(admittedCreateName('diagram.mmd')).toBe('diagram.mmd');
  });

  test('a reserved name is refused', () => {
    expect(() => admittedCreateName('__system__.md')).toThrow();
  });
});

describe('createSuffix', () => {
  test('a markdown path keeps the md fallback', () => {
    expect(createSuffix('notes/a.md', 'notes/a')).toBe('.md');
  });

  test('an mdx path keeps the mdx suffix', () => {
    expect(createSuffix('notes/a.mdx', 'notes/a')).toBe('.mdx');
  });

  test('an imported text-only path is its own name', () => {
    expect(createSuffix('diagram.mmd', 'diagram.mmd')).toBe('');
    expect(createSuffix('board.excalidraw', 'board.excalidraw')).toBe('');
    expect(createSuffix('queries/run.sql', 'run.sql')).toBe('');
  });

  test('a svg path stays an editable text document like the exec path', () => {
    expect(createSuffix('logo.svg', 'logo.svg')).toBe('');
  });

  test('an allowlisted extensionless name creates a page, as before', () => {
    expect(createSuffix('Makefile', 'Makefile')).toBe('.md');
    expect(createSuffix('docs/README', 'docs/README')).toBe('.md');
    expect(createSuffix('README.md', 'README')).toBe('.md');
  });

  test('a path that is no text-only class shadows to markdown', () => {
    expect(createSuffix('logo.png', 'logo.png')).toBe('.md');
  });
});

describe('a __template__/ name', () => {
  const admissions = [
    ['an edit', (raw: string) => admittedName(createDocExtensions(), raw)],
    ['a create', admittedCreateName],
    ['a new page', admittedNewDocName],
  ] as const;

  test.each(admissions)(
    'is refused for %s as reserved, with the reserved-name detail',
    (_, admit) => {
      expect(() => admit('__template__/notes/daily')).toThrow(
        expect.objectContaining({
          problem: {
            status: 400,
            type: 'urn:openknowledge:error:reserved-doc-name',
            title: "'__template__/notes/daily' is a reserved document name.",
            options: { detail: TEMPLATE_NAME_DETAIL },
          },
        }),
      );
    },
  );

  test.each(admissions)(
    'that is not a valid name is refused for %s as invalid first',
    (_, admit) => {
      expect(() => admit('__template__/notes/../daily')).toThrow(
        expect.objectContaining({
          problem: {
            status: 400,
            type: 'urn:openknowledge:error:invalid-request',
            title: 'Invalid document name.',
          },
        }),
      );
    },
  );

  test('a reserved name of another kind carries no template guidance', () => {
    expect(() => admittedName(createDocExtensions(), '__system__')).toThrow(
      expect.objectContaining({
        problem: {
          status: 400,
          type: 'urn:openknowledge:error:reserved-doc-name',
          title: "'__system__' is a reserved document name.",
        },
      }),
    );
  });
});
