import { describe, expect, test } from 'vitest';
import {
  admittedCreatePath,
  admittedNewPath,
  admittedPath,
  TEMPLATE_NAME_DETAIL,
} from './brain-document-name.ts';

describe('admittedCreatePath', () => {
  test('a markdown path is its own path, so a dotted name keeps every suffix', () => {
    expect(admittedCreatePath('notes/beta.md.md')).toBe('notes/beta.md.md');
    expect(admittedCreatePath('notes/beta.mdx.md')).toBe('notes/beta.mdx.md');
    expect(admittedCreatePath('notes/beta.md')).toBe('notes/beta.md');
    expect(admittedCreatePath('notes/beta.mdx')).toBe('notes/beta.mdx');
  });

  test('a name without an extension creates a markdown page', () => {
    expect(admittedCreatePath('notes/beta')).toBe('notes/beta.md');
  });

  test('an imported text-only path is its own path', () => {
    expect(admittedCreatePath('diagram.mmd')).toBe('diagram.mmd');
    expect(admittedCreatePath('board.excalidraw')).toBe('board.excalidraw');
    expect(admittedCreatePath('queries/run.sql')).toBe('queries/run.sql');
  });

  test('a svg path stays an editable text document like the exec path', () => {
    expect(admittedCreatePath('logo.svg')).toBe('logo.svg');
  });

  test('an allowlisted extensionless name creates a page, as before', () => {
    expect(admittedCreatePath('Makefile')).toBe('Makefile.md');
    expect(admittedCreatePath('docs/README')).toBe('docs/README.md');
    expect(admittedCreatePath('README.md')).toBe('README.md');
  });

  test('a path that is no text-only class creates a markdown page', () => {
    expect(admittedCreatePath('logo.png')).toBe('logo.png.md');
  });

  test('a page named like the system room is an ordinary page', () => {
    expect(admittedCreatePath('__system__.md')).toBe('__system__.md');
  });

  test('a reserved name is refused', () => {
    expect(() => admittedCreatePath('__template__/note.md')).toThrow();
  });
});

describe('a __template__/ name', () => {
  const traversal = 'Invalid path component "..". Replace "." or ".." with a name.';
  const admissions = [
    ['an edit', admittedPath, 'Invalid document name.'],
    ['a create', admittedCreatePath, traversal],
    ['a new page', admittedNewPath, traversal],
  ] as const;

  test.each(admissions)(
    'is refused for %s as reserved, with the reserved-name detail',
    (_, admit) => {
      expect(() => admit('__template__/notes/daily')).toThrow(
        expect.objectContaining({
          problem: {
            status: 400,
            type: 'urn:openknowledge:error:reserved-document-name',
            title: "'__template__/notes/daily' is a reserved document name.",
            options: { detail: TEMPLATE_NAME_DETAIL },
          },
        }),
      );
    },
  );

  test.each(admissions)(
    'that is not a valid name is refused for %s as invalid first',
    (_, admit, title) => {
      expect(() => admit('__template__/notes/../daily')).toThrow(
        expect.objectContaining({
          problem: {
            status: 400,
            type: 'urn:openknowledge:error:invalid-request',
            title,
          },
        }),
      );
    },
  );

  test('a reserved name of another kind carries no template guidance', () => {
    expect(() => admittedPath('__system__')).toThrow(
      expect.objectContaining({
        problem: {
          status: 400,
          type: 'urn:openknowledge:error:reserved-document-name',
          title: "'__system__' is a reserved document name.",
        },
      }),
    );
  });
});
