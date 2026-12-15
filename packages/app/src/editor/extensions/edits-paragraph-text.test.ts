import { sharedExtensions } from '@inkeep/openknowledge-core';
import { getSchema } from '@tiptap/core';
import { EditorState } from '@tiptap/pm/state';
import { expect, test } from 'vitest';
import { editsParagraphText } from './edits-paragraph-text';

const schema = getSchema(sharedExtensions);
const paragraph = schema.node('paragraph', null, schema.text('notes'));

test('accepts text edits confined to one top-level paragraph', () => {
  const doc = schema.node('doc', null, paragraph);
  const state = EditorState.create({ doc });
  expect(editsParagraphText(state.tr.insertText('new ', 1))).toBe(true);
  expect(editsParagraphText(state.tr.insertText('page', 1, 6))).toBe(true);
  expect(editsParagraphText(state.tr.delete(2, 4))).toBe(true);
  expect(editsParagraphText(state.tr.split(3))).toBe(false);
  expect(editsParagraphText(state.tr.insertText('a', 1).insertText('b', 2))).toBe(false);
});

test('rejects typing in code blocks and nested paragraphs', () => {
  const code = schema.node('codeBlock', null, schema.text('code'));
  const quote = schema.node('blockquote', null, paragraph);
  const doc = schema.node('doc', null, [code, quote]);
  const state = EditorState.create({ doc });
  expect(editsParagraphText(state.tr.insertText('x', 1))).toBe(false);
  expect(editsParagraphText(state.tr.insertText('x', code.nodeSize + 2))).toBe(false);
});
