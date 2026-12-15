import { Schema } from '@tiptap/pm/model';
import { EditorState, TextSelection } from '@tiptap/pm/state';
import { DecorationSet, EditorView } from '@tiptap/pm/view';
import { assert, expect, test, vi } from 'vitest';
import {
  chunkWrapperDecorationKey,
  chunkWrapperDecorationPlugin,
} from './chunk-wrapper-decoration';
import { linkResolutionDecorationKey } from './link-resolution-decoration';

const schema = new Schema({
  nodes: {
    doc: { content: 'paragraph+' },
    paragraph: { content: 'text*', toDOM: () => ['p', 0] },
    text: {},
  },
});

test('preserves chunk decorations across updates with unchanged inputs', ({ onTestFinished }) => {
  const builds = vi.spyOn(DecorationSet, 'create');
  onTestFinished(() => {
    builds.mockRestore();
  });

  const host = document.createElement('div');
  document.body.append(host);
  onTestFinished(() => host.remove());

  const first = schema.node('paragraph', null, schema.text('First block'));
  const second = schema.node('paragraph', null, schema.text('Second block'));
  const third = schema.node('paragraph', null, schema.text('Third block'));
  const doc = schema.node('doc', null, [first, second, third]);
  const view = new EditorView(host, {
    state: EditorState.create({ doc, plugins: [chunkWrapperDecorationPlugin()] }),
  });
  onTestFinished(() => view.destroy());

  const renderedBlocks = (attribute: string) =>
    Array.from(view.dom.querySelectorAll(`p[${attribute}]`), (block) => block.textContent);
  const selected = () => renderedBlocks('data-ok-selection-block');
  const fresh = () => renderedBlocks('data-ok-fresh-block');
  const refreshLinks = () => {
    view.dispatch(view.state.tr.setMeta(linkResolutionDecorationKey, { refresh: true }));
  };

  const firstBlock = view.nodeDOM(0);
  assert(firstBlock instanceof HTMLElement);
  expect(getComputedStyle(firstBlock).contentVisibility).toBe('visible');
  const height = getComputedStyle(firstBlock).height;
  expect(Number.parseFloat(height)).toBeGreaterThan(0);
  expect(selected()).toEqual(['First block']);
  expect(firstBlock.style.getPropertyValue('--ok-cv-h')).toBe('');

  const initialBuilds = builds.mock.calls.length;
  expect(initialBuilds).toBeGreaterThan(0);
  refreshLinks();
  refreshLinks();
  const linkRefreshRebuilds = builds.mock.calls.length - initialBuilds;
  expect(selected()).toEqual(['First block']);
  expect(firstBlock.style.getPropertyValue('--ok-cv-h')).toBe(height);

  const beforeSameBlockMove = builds.mock.calls.length;
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 2)));
  const sameBlockMoveRebuilds = builds.mock.calls.length - beforeSameBlockMove;
  const secondTextPos = first.nodeSize + 1;
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 2, secondTextPos)));
  expect(selected()).toEqual(['First block', 'Second block']);
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, secondTextPos)));
  expect(selected()).toEqual(['Second block']);
  const previouslySelectedBlock = view.nodeDOM(0);
  assert(previouslySelectedBlock instanceof HTMLElement);
  expect(previouslySelectedBlock.style.getPropertyValue('--ok-cv-h')).toBe(height);

  const beforeDocEdit = builds.mock.calls.length;
  view.dispatch(view.state.tr.insertText(' revised', view.state.doc.content.size - 1));
  expect(view.dom.lastElementChild?.textContent).toBe('Third block revised');
  expect(fresh()).toEqual([]);
  expect(builds.mock.calls.length).toBeGreaterThan(beforeDocEdit);

  view.dispatch(
    view.state.tr.insert(
      view.state.doc.content.size,
      schema.node('paragraph', null, schema.text('New block')),
    ),
  );
  expect(fresh()).toEqual(['New block']);
  const beforeFreshRefresh = builds.mock.calls.length;
  refreshLinks();
  const freshBlockRefreshRebuilds = builds.mock.calls.length - beforeFreshRefresh;
  expect(fresh()).toEqual(['New block']);
  view.dispatch(view.state.tr.setMeta(chunkWrapperDecorationKey, { releaseFresh: true }));
  expect(fresh()).toEqual([]);

  expect({ linkRefreshRebuilds, sameBlockMoveRebuilds, freshBlockRefreshRebuilds }).toEqual({
    linkRefreshRebuilds: 0,
    sameBlockMoveRebuilds: 0,
    freshBlockRefreshRebuilds: 0,
  });
});
