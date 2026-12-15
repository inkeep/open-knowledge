import { indentMore, insertNewlineAndIndent } from '@codemirror/commands';
import { EditorSelection, EditorState, type StateCommand } from '@codemirror/state';
import { describe, expect, it } from 'vitest';
import { indentUnitFromDocument } from './indent-unit-from-document';

function stateWithCaretAtEndOfLine(
  doc: string,
  lineNumber: number,
  fileName = 'notes.txt',
): EditorState {
  const state = EditorState.create({ doc, extensions: [indentUnitFromDocument(fileName)] });
  return state.update({ selection: EditorSelection.cursor(state.doc.line(lineNumber).to) }).state;
}

function run(command: StateCommand, state: EditorState): string {
  let next = state;
  const handled = command({
    state,
    dispatch: (transaction) => {
      next = transaction.state;
    },
  });
  expect(handled).toBe(true);
  return next.doc.toString();
}

function pressEnter(state: EditorState): string {
  return run(insertNewlineAndIndent, state);
}

describe('indentUnitFromDocument', () => {
  it('continues a line of a tab-indented document with a tab', () => {
    expect(pressEnter(stateWithCaretAtEndOfLine('list:\n\titem\n', 2))).toBe('list:\n\titem\n\t\n');
  });

  it('continues a line of a space-indented document with its spaces', () => {
    expect(pressEnter(stateWithCaretAtEndOfLine('list:\n    item\n', 2))).toBe(
      'list:\n    item\n    \n',
    );
  });

  it('keeps spaces in a document whose indented lines mostly use spaces despite one tab-indented line', () => {
    const doc = 'list:\n    one\n    two\n\tthree\n';

    expect(pressEnter(stateWithCaretAtEndOfLine(doc, 2))).toBe(
      'list:\n    one\n    \n    two\n\tthree\n',
    );
  });

  it('keeps spaces when tab-indented and space-indented lines are tied', () => {
    const doc = 'list:\n    one\n\ttwo\n';

    expect(pressEnter(stateWithCaretAtEndOfLine(doc, 2))).toBe('list:\n    one\n    \n\ttwo\n');
  });

  it('does not count lines that hold only whitespace', () => {
    const doc = 'all:\n\techo\n    \n    \n';

    expect(pressEnter(stateWithCaretAtEndOfLine(doc, 2))).toBe('all:\n\techo\n\t\n    \n    \n');
  });

  it('does not count lines indented by a single space', () => {
    const doc = '/**\n * a\n * b\n */\nfunction f() {\n\tx();\n}\n';

    expect(pressEnter(stateWithCaretAtEndOfLine(doc, 6))).toBe(
      '/**\n * a\n * b\n */\nfunction f() {\n\tx();\n\t\n}\n',
    );
  });

  it('switches to tabs once tab-indented lines arrive after the document was created', () => {
    const opened = EditorState.create({
      doc: 'list:\n',
      extensions: [indentUnitFromDocument('notes.txt')],
    });
    const arrived = opened.update({
      changes: { from: opened.doc.length, insert: '\titem\n' },
    }).state;
    const withCaret = arrived.update({
      selection: EditorSelection.cursor(arrived.doc.line(2).to),
    }).state;

    expect(pressEnter(withCaret)).toBe('list:\n\titem\n\t\n');
  });

  it('keeps spaces in a document that opens with a frontmatter block even when most of its lines use tabs', () => {
    const doc =
      '---\nlayout: page\nseo:\n    title: Home\n---\n<main>\n\t<p>a</p>\n\t<p>b</p>\n</main>\n';

    expect(pressEnter(stateWithCaretAtEndOfLine(doc, 4, 'index.html'))).toBe(
      '---\nlayout: page\nseo:\n    title: Home\n    \n---\n<main>\n\t<p>a</p>\n\t<p>b</p>\n</main>\n',
    );
  });

  it('handles a document that is only a frontmatter fence, including one typed into an empty file', () => {
    expect(pressEnter(stateWithCaretAtEndOfLine('---', 1))).toBe('---\n');

    const typing = stateWithCaretAtEndOfLine('--', 1);
    const typed = typing.update({ changes: { from: 2, insert: '-' }, selection: { anchor: 3 } });

    expect(pressEnter(typed.state)).toBe('---\n');
  });

  it('continues a tab-indented Astro component with a tab even though its script sits between --- fences', () => {
    const doc = '---\nconst items = [1, 2];\n---\n<ul>\n\t<li>a</li>\n\t<li>b</li>\n</ul>\n';

    expect(pressEnter(stateWithCaretAtEndOfLine(doc, 5, 'list.astro'))).toBe(
      '---\nconst items = [1, 2];\n---\n<ul>\n\t<li>a</li>\n\t\n\t<li>b</li>\n</ul>\n',
    );
  });

  it('keeps spaces in a YAML code block of a markdown document whose other lines mostly use tabs', () => {
    const doc = '```go\nfunc main() {\n\ta()\n\tb()\n}\n```\n\n```yaml\nci:\n    os: linux\n```\n';

    expect(pressEnter(stateWithCaretAtEndOfLine(doc, 10, 'notes.md'))).toBe(
      '```go\nfunc main() {\n\ta()\n\tb()\n}\n```\n\n```yaml\nci:\n    os: linux\n    \n```\n',
    );
  });

  it('keeps spaces while frontmatter is still being written above a tab-indented body', () => {
    const doc = '---\ntitle: a\nseo:\n    t: b\n<main>\n\t<p>a</p>\n\t<p>b</p>\n</main>\n';

    expect(pressEnter(stateWithCaretAtEndOfLine(doc, 4, 'index.html'))).toBe(
      '---\ntitle: a\nseo:\n    t: b\n    \n<main>\n\t<p>a</p>\n\t<p>b</p>\n</main>\n',
    );
  });

  it.each(['Makefile', 'GNUmakefile', 'build.makefile', 'rules.mk', 'rules.mak'])(
    'indents %s with a tab before any of its lines is indented',
    (fileName) => {
      expect(run(indentMore, stateWithCaretAtEndOfLine('all:\necho done\n', 2, fileName))).toBe(
        'all:\n\techo done\n',
      );
    },
  );

  it('continues a recipe line with a tab in a Makefile whose indented lines mostly use spaces', () => {
    const doc = 'SRC = a \\\n    b \\\n    c\nall:\n\tcc $(SRC)\n';

    expect(pressEnter(stateWithCaretAtEndOfLine(doc, 5, 'Makefile'))).toBe(
      'SRC = a \\\n    b \\\n    c\nall:\n\tcc $(SRC)\n\t\n',
    );
  });
});
