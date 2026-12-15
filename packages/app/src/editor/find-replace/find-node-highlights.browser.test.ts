import { Schema } from '@tiptap/pm/model';
import { EditorState } from '@tiptap/pm/state';
import { EditorView } from '@tiptap/pm/view';
import { afterEach, describe, expect, test } from 'vitest';
import { paintNodeMatchHighlights } from './find-node-highlights';
import type { FindMatchRange, FindReplacePluginState } from './find-types';

const schema = new Schema({
  nodes: {
    doc: { content: 'paragraph+' },
    paragraph: { content: 'inline*', group: 'block', toDOM: () => ['p', 0] },
    text: { group: 'inline' },
    chip: {
      group: 'inline',
      inline: true,
      atom: true,
      attrs: { label: { default: '' } },
      toDOM: (node) => ['span', { 'data-chip': '' }, String(node.attrs.label)],
    },
  },
});

const LABELS = ['Quokka plan', 'Quokka notes', 'Quokka retro'];

function mountChips(): { view: EditorView; positions: number[] } {
  const host = document.createElement('div');
  document.body.append(host);
  const chips = LABELS.map((label) => schema.nodes.chip.create({ label }));
  const doc = schema.node('doc', null, [schema.node('paragraph', null, chips)]);
  const view = new EditorView(host, { state: EditorState.create({ doc }) });
  const positions = LABELS.map((_label, index) => 1 + index);
  return { view, positions };
}

function findState(positions: readonly number[], activeIndex: number): FindReplacePluginState {
  const matches: FindMatchRange[] = positions.map((from) => ({
    target: 'atom',
    text: 'Quokka',
    from,
    to: from + 1,
    start: 0,
    end: 'Quokka'.length,
  }));
  return {
    query: 'quokka',
    options: { caseSensitive: false, wholeWord: false },
    activeIndex,
    matches,
    comments: [],
    ownedSelection: null,
  };
}

function highlighted(name: string): AbstractRange[] {
  return [...(CSS.highlights.get(name) ?? [])];
}

function textOf(range: AbstractRange): string {
  const { startContainer, startOffset, endOffset } = range;
  return startContainer instanceof Text ? startContainer.data.slice(startOffset, endOffset) : '';
}

afterEach(() => {
  CSS.highlights.clear();
  document.body.replaceChildren();
});

describe('find highlights for matches inside rendered nodes', () => {
  test('marks each rendered match, the active one apart, and clears them', () => {
    const { view, positions } = mountChips();

    const clear = paintNodeMatchHighlights(view, findState(positions, 1));

    expect(highlighted('ok-find-node-match').map(textOf)).toEqual(['Quokka', 'Quokka']);
    expect(highlighted('ok-find-node-match-active').map(textOf)).toEqual(['Quokka']);
    expect(highlighted('ok-find-node-match-active')[0]?.startContainer.parentElement).toBe(
      view.nodeDOM(positions[1] ?? 0),
    );
    clear();
    expect(CSS.highlights.has('ok-find-node-match')).toBe(false);
    expect(CSS.highlights.has('ok-find-node-match-active')).toBe(false);
    view.destroy();
  });

  test('repainting creates no live Range, so DOM edits never pay for past repaints', () => {
    const { view, positions } = mountChips();

    for (let round = 0; round < 3; round += 1) {
      const clear = paintNodeMatchHighlights(view, findState(positions, round % LABELS.length));
      const painted = [
        ...highlighted('ok-find-node-match'),
        ...highlighted('ok-find-node-match-active'),
      ];
      expect(painted).toHaveLength(LABELS.length);
      for (const range of painted) {
        expect(range instanceof StaticRange).toBe(true);
        expect(range instanceof Range).toBe(false);
      }
      clear();
    }
    view.destroy();
  });
});
