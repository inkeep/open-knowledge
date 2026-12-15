import { EditorSelection, EditorState } from '@codemirror/state';
import { describe, expect, it } from 'vitest';
import { viewerTextChanges } from './viewer-text-changes';

function readerSelecting(current: string, passage: string): EditorState {
  const from = current.indexOf(passage);
  expect(from).toBeGreaterThan(-1);
  return EditorState.create({
    doc: current,
    selection: EditorSelection.single(from, from + passage.length),
  });
}

function readerWithCaretIn(current: string, lineText: string, column: number): EditorState {
  const start = current.indexOf(`\n${lineText}\n`) + 1;
  expect(start).toBeGreaterThan(0);
  return EditorState.create({ doc: current, selection: EditorSelection.cursor(start + column) });
}

function followDisk(state: EditorState, next: string): EditorState {
  return state.update({ changes: viewerTextChanges(state.doc.toString(), next) }).state;
}

function selectedText(state: EditorState): string {
  const { from, to } = state.selection.main;
  return state.sliceDoc(from, to);
}

describe('viewerTextChanges', () => {
  it('keeps a selection on its text when the file grows at the end', () => {
    const current = 'line one\nline two\nline three\n';
    const next = `${current}line four\n`;
    const reader = readerSelecting(current, 'two');

    const updated = followDisk(reader, next);

    expect(updated.doc.toString()).toBe(next);
    expect(selectedText(updated)).toBe('two');
  });

  it('keeps a selection on its unchanged text when the header changes and a line is appended', () => {
    const current = '# Title\nalpha line\nbeta line\ngamma line\n';
    const next = '# New title\nalpha line\nbeta line\ngamma line\ndelta line\n';
    const reader = readerSelecting(current, 'beta');

    const updated = followDisk(reader, next);

    expect(updated.doc.toString()).toBe(next);
    expect(selectedText(updated)).toBe('beta');
  });

  it('keeps a caret on its unchanged line and column when the header changes and a line is appended', () => {
    const current = '# Title\nalpha line\nbeta line\ngamma line\n';
    const next = '# New title\nalpha line\nbeta line\ngamma line\ndelta line\n';
    const reader = readerWithCaretIn(current, 'beta line', 3);

    const updated = followDisk(reader, next);

    expect(updated.doc.toString()).toBe(next);
    const head = updated.selection.main.head;
    const line = updated.doc.lineAt(head);
    expect(line.text).toBe('beta line');
    expect(head - line.from).toBe(3);
  });

  it('keeps a caret inside a surviving line on its line and column when the header changes and a line is appended', () => {
    const current = '# Title\nalpha line\nbeta line\ngamma line\n';
    const next = '# New title\nalpha line\nbeta line\ngamma line\ndelta line\n';
    const reader = readerWithCaretIn(current, 'gamma line', 2);

    const updated = followDisk(reader, next);

    expect(updated.doc.toString()).toBe(next);
    const head = updated.selection.main.head;
    const line = updated.doc.lineAt(head);
    expect(line.text).toBe('gamma line');
    expect(head - line.from).toBe(2);
  });

  it('keeps a caret at the end of a rewritten line at the end of its new text', () => {
    const current = 'name: app\nlevel: INFO\nport: 8080\n';
    const next = 'name: app\nlevel: WARN\nport: 8080\n';
    const reader = readerWithCaretIn(current, 'level: INFO', 'level: INFO'.length);

    const updated = followDisk(reader, next);

    expect(updated.doc.toString()).toBe(next);
    const head = updated.selection.main.head;
    const line = updated.doc.lineAt(head);
    expect(line.text).toBe('level: WARN');
    expect(head - line.from).toBe('level: WARN'.length);
  });
});
