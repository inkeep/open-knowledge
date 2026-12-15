import { beforeEach, describe, expect, test } from 'vitest';
import {
  createDocExtensions,
  type DocExtensions,
  isSupportedDocFile,
  linkNamesDocumentFile,
  SUPPORTED_DOC_EXTENSIONS,
  splitDocFilename,
  stripDocExtension,
} from './doc-extensions.ts';

let docExtensions: DocExtensions;

beforeEach(() => {
  docExtensions = createDocExtensions();
});

describe('SUPPORTED_DOC_EXTENSIONS', () => {
  test('is ordered by precedence — .mdx before .md', () => {
    expect(SUPPORTED_DOC_EXTENSIONS).toEqual(['.mdx', '.md']);
  });
});

describe('splitDocFilename', () => {
  test.each([
    ['notes/plan.md', 'notes/plan', '.md'],
    ['page.mdx', 'page', '.mdx'],
    ['README.MD', 'README', '.md'],
    ['src/a.ts', 'src/a.ts', ''],
    ['Makefile', 'Makefile', ''],
    ['LICENSE', 'LICENSE', ''],
    ['.md', '.md', ''],
    ['notes/.mdx', 'notes/.mdx', ''],
    ['archive.md.bak', 'archive.md.bak', ''],
  ])('%s is stored as name %s with suffix %j', (filename, name, suffix) => {
    expect(splitDocFilename(filename)).toEqual({ name, suffix });
  });
});

describe('isSupportedDocFile', () => {
  test('matches .md and .mdx', () => {
    expect(isSupportedDocFile('foo.md')).toBe(true);
    expect(isSupportedDocFile('foo.mdx')).toBe(true);
    expect(isSupportedDocFile('nested/path/foo.mdx')).toBe(true);
  });

  test('is case-insensitive', () => {
    expect(isSupportedDocFile('foo.MD')).toBe(true);
    expect(isSupportedDocFile('foo.MDX')).toBe(true);
  });

  test('rejects other extensions', () => {
    expect(isSupportedDocFile('foo.txt')).toBe(false);
    expect(isSupportedDocFile('foo.markdown')).toBe(false);
    expect(isSupportedDocFile('foo')).toBe(false);
    expect(isSupportedDocFile('foo.mdown')).toBe(false);
  });
});

describe('linkNamesDocumentFile', () => {
  test('judges the resolved brain path, so a fragment or query does not hide the extension', () => {
    expect(linkNamesDocumentFile('./Guide.md', 'notes/a')).toBe(true);
    expect(linkNamesDocumentFile('./Guide.md#intro', 'notes/a')).toBe(true);
    expect(linkNamesDocumentFile('./Help.mdx?v=1', 'notes/a')).toBe(true);
    expect(linkNamesDocumentFile('../Makefile', 'notes/a')).toBe(false);
    expect(linkNamesDocumentFile('./guide', 'notes/a')).toBe(false);
  });
});

describe('stripDocExtension', () => {
  test('strips .md', () => {
    expect(stripDocExtension('foo.md')).toBe('foo');
    expect(stripDocExtension('nested/foo.md')).toBe('nested/foo');
  });

  test('strips .mdx', () => {
    expect(stripDocExtension('foo.mdx')).toBe('foo');
    expect(stripDocExtension('nested/foo.mdx')).toBe('nested/foo');
  });

  test('is case-insensitive', () => {
    expect(stripDocExtension('foo.MD')).toBe('foo');
    expect(stripDocExtension('foo.MDX')).toBe('foo');
    expect(stripDocExtension('nested/foo.Md')).toBe('nested/foo');
  });

  test('passes through non-supported extensions untouched', () => {
    expect(stripDocExtension('foo.txt')).toBe('foo.txt');
    expect(stripDocExtension('releases/v1.0')).toBe('releases/v1.0');
    expect(stripDocExtension('foo')).toBe('foo');
  });
});

describe('docNameToRelativePath', () => {
  test('passes through extension-qualified docNames unchanged', () => {
    docExtensions.registerDocExtension('docs/guide', '.MDX');
    expect(docExtensions.docNameToRelativePath('docs/guide.mdx')).toBe('docs/guide.mdx');
    expect(docExtensions.docNameToRelativePath('docs/guide.md')).toBe('docs/guide.md');
  });

  test('appends the registered extension for extension-less docNames', () => {
    docExtensions.registerDocExtension('docs/guide', '.MDX');
    expect(docExtensions.docNameToRelativePath('docs/guide')).toBe('docs/guide.MDX');
  });

  test('defaults extension-less docNames to .md', () => {
    expect(docExtensions.docNameToRelativePath('docs/new')).toBe('docs/new.md');
  });

  test('returns editable text docNames verbatim (extension retained, no .md appended)', () => {
    expect(docExtensions.docNameToRelativePath('src/util.ts')).toBe('src/util.ts');
    expect(docExtensions.docNameToRelativePath('config.json')).toBe('config.json');
  });

  test('a docName recorded as markdown wins over the text-doc string shape', () => {
    docExtensions.registerDocExtension('notes.ts', '.md');
    expect(docExtensions.docNameToRelativePath('notes.ts')).toBe('notes.ts.md');
  });

  test.each(['.md', '.mdx', '.MD', '.MDX'])(
    'appends the observed %s extension to an exact dotted identity',
    (extension) => {
      docExtensions.registerDocExtension('notes.md', extension);
      expect(docExtensions.docNameToRelativePath('notes.md')).toBe(`notes.md${extension}`);
    },
  );

  test('returns Mermaid docNames verbatim (extension retained, no .md appended)', () => {
    expect(docExtensions.docNameToRelativePath('assets/flow.mmd')).toBe('assets/flow.mmd');
    expect(docExtensions.docNameToRelativePath('diagrams/seq.mermaid')).toBe(
      'diagrams/seq.mermaid',
    );
  });
});

test('one document extension source cannot observe two brain catalogs', () => {
  const first = { catalogSnapshot: () => [] };
  const stop = docExtensions.trackCatalogTextDocumentNames(first);
  expect(() => docExtensions.trackCatalogTextDocumentNames({ catalogSnapshot: () => [] })).toThrow(
    'Document extension catalogs are project-scoped',
  );
  stop();
});

describe('registerDocExtension / getDocExtension', () => {
  test('defaults to .md when no file observed', () => {
    expect(docExtensions.getDocExtension('foo')).toBe('.md');
  });

  test('records observed extension', () => {
    const result = docExtensions.registerDocExtension('foo', '.mdx');
    expect(result).toEqual({ effective: '.mdx', changed: true, shadowed: null });
    expect(docExtensions.getDocExtension('foo')).toBe('.mdx');
  });

  test('.mdx wins over .md when both seen', () => {
    docExtensions.registerDocExtension('foo', '.md');
    const second = docExtensions.registerDocExtension('foo', '.mdx');
    expect(second).toEqual({ effective: '.mdx', changed: true, shadowed: '.md' });
    expect(docExtensions.getDocExtension('foo')).toBe('.mdx');
  });

  test('.mdx keeps precedence when .md arrives after', () => {
    docExtensions.registerDocExtension('foo', '.mdx');
    const second = docExtensions.registerDocExtension('foo', '.md');
    expect(second).toEqual({ effective: '.mdx', changed: false, shadowed: '.md' });
    expect(docExtensions.getDocExtension('foo')).toBe('.mdx');
  });

  test('re-registering the same extension is a no-op', () => {
    docExtensions.registerDocExtension('foo', '.md');
    const second = docExtensions.registerDocExtension('foo', '.md');
    expect(second).toEqual({ effective: '.md', changed: false, shadowed: null });
  });

  test('forgetDocExtension removes the mapping', () => {
    docExtensions.registerDocExtension('foo', '.mdx');
    docExtensions.forgetDocExtension('foo');
    expect(docExtensions.getDocExtension('foo')).toBe('.md');
  });

  test('forgetDocExtension after collision returns to default (no shadow restore)', () => {
    docExtensions.registerDocExtension('foo', '.md');
    docExtensions.registerDocExtension('foo', '.mdx');
    expect(docExtensions.getDocExtension('foo')).toBe('.mdx');

    docExtensions.forgetDocExtension('foo');
    expect(docExtensions.getDocExtension('foo')).toBe('.md');
  });

  test('preserves uppercase .MD casing observed on disk', () => {
    const result = docExtensions.registerDocExtension('foo', '.MD');
    expect(result).toEqual({ effective: '.MD', changed: true, shadowed: null });
    expect(docExtensions.getDocExtension('foo')).toBe('.MD');
  });

  test('preserves uppercase .MDX casing observed on disk', () => {
    const result = docExtensions.registerDocExtension('foo', '.MDX');
    expect(result).toEqual({ effective: '.MDX', changed: true, shadowed: null });
    expect(docExtensions.getDocExtension('foo')).toBe('.MDX');
  });

  test('precedence applies case-insensitively: .MDX wins over .MD', () => {
    docExtensions.registerDocExtension('foo', '.MD');
    const second = docExtensions.registerDocExtension('foo', '.MDX');
    expect(second).toEqual({ effective: '.MDX', changed: true, shadowed: '.MD' });
    expect(docExtensions.getDocExtension('foo')).toBe('.MDX');
  });

  test('precedence applies case-insensitively: .MDX wins over later .md', () => {
    docExtensions.registerDocExtension('foo', '.MDX');
    const second = docExtensions.registerDocExtension('foo', '.md');
    expect(second).toEqual({ effective: '.MDX', changed: false, shadowed: '.md' });
    expect(docExtensions.getDocExtension('foo')).toBe('.MDX');
  });

  test('same canonical extension is a no-op regardless of case', () => {
    docExtensions.registerDocExtension('foo', '.MD');
    const second = docExtensions.registerDocExtension('foo', '.md');
    expect(second).toEqual({ effective: '.MD', changed: false, shadowed: null });
    expect(docExtensions.getDocExtension('foo')).toBe('.MD');
  });

  test('rejects unsupported extensions', () => {
    expect(() => docExtensions.registerDocExtension('foo', '.txt')).toThrow();
    expect(() => docExtensions.registerDocExtension('foo', '.markdown')).toThrow();
    expect(() => docExtensions.registerDocExtension('foo', '')).toThrow();
  });
});

describe('canonicalDocName', () => {
  test('collapses a stray extension onto its extension-less twin', () => {
    expect(docExtensions.canonicalDocName('specs/demo/SPEC.md')).toBe('specs/demo/SPEC');
    expect(docExtensions.canonicalDocName('notes.mdx')).toBe('notes');
  });

  test('collapses repeated extensions rather than leaving a qualified name', () => {
    expect(docExtensions.canonicalDocName('foo.md.md')).toBe('foo');
    expect(docExtensions.canonicalDocName('foo.mdx.md')).toBe('foo');
  });

  test('leaves an extension-less docName untouched', () => {
    expect(docExtensions.canonicalDocName('specs/demo/SPEC')).toBe('specs/demo/SPEC');
  });

  test('preserves the shadowed half of a real same-stem pair', () => {
    docExtensions.registerDocExtension('foo', '.md');
    docExtensions.registerDocExtension('foo', '.mdx');
    expect(docExtensions.canonicalDocName('foo.md')).toBe('foo.md');
  });

  test('collapses the winning half, which the bare stem already reaches', () => {
    docExtensions.registerDocExtension('foo', '.md');
    docExtensions.registerDocExtension('foo', '.mdx');
    expect(docExtensions.canonicalDocName('foo.mdx')).toBe('foo');
  });

  test('collapses when only one file exists under the stem', () => {
    docExtensions.registerDocExtension('solo', '.md');
    expect(docExtensions.canonicalDocName('solo.md')).toBe('solo');
  });

  test('collapses once the shadowing file is gone', () => {
    docExtensions.registerDocExtension('foo', '.md');
    docExtensions.registerDocExtension('foo', '.mdx');
    expect(docExtensions.canonicalDocName('foo.md')).toBe('foo.md');
    docExtensions.forgetDocExtension('foo');
    expect(docExtensions.canonicalDocName('foo.md')).toBe('foo');
  });

  test('preserves an exact registered dotted identity before removing a suffix', () => {
    docExtensions.registerDocExtension('notes', '.md');
    docExtensions.registerDocExtension('notes.md', '.md');
    expect(docExtensions.canonicalDocName('notes.md')).toBe('notes.md');
    expect(docExtensions.canonicalDocName('notes.md.md')).toBe('notes.md');
    expect(docExtensions.canonicalDocName(docExtensions.canonicalDocName('notes.md.md'))).toBe(
      'notes.md',
    );
  });

  test('stops at a registered identity after removing one suffix', () => {
    docExtensions.registerDocExtension('nested/topic.md.md', '.MDX');
    expect(docExtensions.canonicalDocName('nested/topic.md.md')).toBe('nested/topic.md.md');
    expect(docExtensions.canonicalDocName('nested/topic.md.md.MDX')).toBe('nested/topic.md.md');
  });

  test('an exact dotted identity wins over a same-stem shadowed sibling', () => {
    docExtensions.registerDocExtension('notes', '.md');
    docExtensions.registerDocExtension('notes', '.mdx');
    docExtensions.registerDocExtension('notes.md', '.md');
    expect(docExtensions.canonicalDocName('notes.md')).toBe('notes.md');
    expect(docExtensions.docNameToRelativePath(docExtensions.canonicalDocName('notes.md'))).toBe(
      'notes.md.md',
    );
  });

  test('leaves non-markdown docNames that own their extension alone', () => {
    expect(docExtensions.canonicalDocName('diagram.mermaid')).toBe('diagram.mermaid');
    expect(docExtensions.canonicalDocName('board.excalidraw')).toBe('board.excalidraw');
    expect(docExtensions.canonicalDocName('script.ts')).toBe('script.ts');
  });

  test('is idempotent', () => {
    const once = docExtensions.canonicalDocName('specs/demo/SPEC.md');
    expect(docExtensions.canonicalDocName(once)).toBe(once);
  });

  test('resolves to the same file path as the name it collapses', () => {
    expect(
      docExtensions.docNameToRelativePath(docExtensions.canonicalDocName('specs/demo/SPEC.md')),
    ).toBe(docExtensions.docNameToRelativePath('specs/demo/SPEC.md'));
  });
});
