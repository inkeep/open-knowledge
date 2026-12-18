import { Editor } from '@tiptap/core';
import { DragHandlePlugin } from '@tiptap/extension-drag-handle';
import { type Node as PmNode, Schema } from '@tiptap/pm/model';
import { EditorState } from '@tiptap/pm/state';
import StarterKit from '@tiptap/starter-kit';
import { beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { BlockDragHandle, blockDragHoverKey } from './drag-handle.ts';

vi.mock('@tiptap/extension-drag-handle', { spy: true });

function mountControls() {
  const host = document.createElement('div');
  document.body.append(host);
  const editor = new Editor({ element: host, extensions: [StarterKit, BlockDragHandle] });
  onTestFinished(() => {
    editor.destroy();
    host.remove();
    vi.restoreAllMocks();
  });
  const hover = blockDragHoverKey.get(editor.state);
  if (!hover) throw new Error('Block hover plugin was never constructed');
  const options = vi.mocked(DragHandlePlugin).mock.lastCall?.[0];
  if (!options) throw new Error('DragHandlePlugin was never constructed');
  const { element, onNodeChange, getReferencedVirtualElement, onElementDragEnd } = options;
  if (!onNodeChange || !onElementDragEnd) throw new Error('missing block controls handlers');
  const addBtn = element.querySelector('.ok-add-block-btn');
  const grip = element.querySelector('.ok-drag-grip');
  if (!(addBtn instanceof HTMLElement) || !(grip instanceof HTMLElement)) {
    throw new Error('block controls are missing a button');
  }
  return {
    addBtn,
    grip,
    view: editor.view,
    fire: (target: { node: PmNode | null; pos: number }) => onNodeChange({ ...target, editor }),
    reference: () => getReferencedVirtualElement?.() ?? null,
    endDrag: () => onElementDragEnd(new DragEvent('dragend')),
    element,
    hover,
  };
}

describe('block controls label refresh', () => {
  let controls: ReturnType<typeof mountControls>;

  beforeEach(() => {
    controls = mountControls();
  });

  test('both buttons are labelled at construction', () => {
    expect(controls.addBtn.getAttribute('aria-label')).toBe('Add block below');
    expect(controls.grip.getAttribute('aria-label')).toBe('Select block');
  });

  test('a node change rewrites the + button label rather than leaving it as found', () => {
    controls.addBtn.setAttribute('aria-label', 'stale');
    controls.fire({ node: null, pos: 0 });
    expect(controls.addBtn.getAttribute('aria-label')).toBe('Add block below');
  });

  test('a node change rewrites the grip label too', () => {
    controls.grip.setAttribute('aria-label', 'stale');
    controls.fire({ node: null, pos: 0 });
    expect(controls.grip.getAttribute('aria-label')).toBe('Select block');
  });

  test('list items have a human-readable accessible name', () => {
    controls.fire({ node: listItem(), pos: 1 });
    expect(controls.grip.getAttribute('aria-label')).toBe('Select list item');
  });
});

const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { group: 'block', content: 'text*', toDOM: () => ['p', 0] },
    list: { group: 'block', content: 'listItem+' },
    listItem: { content: 'paragraph' },
    text: {},
  },
});

describe('list item handle reachability', () => {
  test('keeps the nested target while crossing its first-line gutter, then releases other rows', () => {
    const controls = mountControls();
    const { view } = controls;
    const upstream = vi.mocked(DragHandlePlugin).mock.results.at(-1)?.value.plugin
      .props.handleDOMEvents;
    if (!upstream?.mousemove) throw new Error('the drag handle has no mousemove handler');
    const upstreamMove = vi.spyOn(upstream, 'mousemove');
    const item = document.createElement('li');
    vi.spyOn(view, 'nodeDOM').mockReturnValue(item);
    vi.spyOn(item, 'getBoundingClientRect').mockReturnValue(new DOMRect(180, 100, 400, 100));
    controls.fire({ node: listItem(), pos: 1 });
    controls.element.style.visibility = '';
    vi.spyOn(controls.element, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(100, 104, 42, 20),
    );
    const events = controls.hover.props.handleDOMEvents;
    const move = (x: number, y: number) =>
      events?.mousemove?.call(
        controls.hover,
        view,
        new MouseEvent('mousemove', { clientX: x, clientY: y, shiftKey: true }),
      );
    upstreamMove.mockClear();
    expect(move(150, 114)).toBe(true);
    expect(upstreamMove).toHaveBeenCalledWith(
      view,
      expect.objectContaining({ clientX: 182, clientY: 114, shiftKey: true }),
    );
    expect(move(150, 145)).toBe(false);
    expect(move(90, 114)).toBe(false);
    expect(move(200, 114)).toBe(false);
    expect(upstreamMove).toHaveBeenCalledTimes(1);
    expect(
      events?.mouseleave?.call(
        controls.hover,
        view,
        new MouseEvent('mouseleave', { clientX: 150, clientY: 114 }),
      ),
    ).toBe(true);
    controls.element.style.visibility = 'hidden';
    expect(move(150, 114)).toBe(false);
  });

  test('clears the remembered upstream target when a native drag finishes', () => {
    const controls = mountControls();
    const dispatch = vi.spyOn(controls.view, 'dispatch');
    controls.endDrag();
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0][0].getMeta('hideDragHandle')).toBe(true);
  });

  test('invalidates a hovered target on document edits but keeps selection-only changes', () => {
    const controls = mountControls();
    controls.fire({ node: listItem(), pos: 1 });
    const state = EditorState.create({ schema, plugins: [controls.hover] });
    expect(state.applyTransaction(state.tr).transactions).toHaveLength(1);
    const edited = state.applyTransaction(state.tr.insertText('Edited', 1));
    expect(edited.transactions).toHaveLength(2);
    expect(edited.transactions[1].getMeta('hideDragHandle')).toBe(true);
    expect(edited.state.doc.textContent).toBe('Edited');
    controls.fire({ node: null, pos: -1 });
    expect(state.applyTransaction(state.tr.insertText('Next', 1)).transactions).toHaveLength(1);
  });
});

function listItem() {
  return schema.nodes.listItem.create(
    null,
    schema.nodes.paragraph.create(null, schema.text('Item')),
  );
}

describe('list item gutter positioning', () => {
  test.each([
    ['ul', 24],
    ['ol', 40],
    ['ul', 0],
  ] as const)('anchors %s with %s pixels of marker padding to the list gutter', (tag, padding) => {
    const list = document.createElement(tag);
    const item = document.createElement('li');
    list.appendChild(item);
    list.style.cssText =
      'position:fixed;left:100px;top:100px;width:400px;box-sizing:border-box;margin:0;padding:28px 0 0';
    list.style.paddingLeft = `${padding}px`;
    item.style.height = '28px';
    document.body.append(list);
    onTestFinished(() => list.remove());
    const controls = mountControls();
    vi.spyOn(controls.view, 'nodeDOM').mockReturnValue(item);
    controls.fire({ node: listItem(), pos: 1 });
    const bounds = controls.reference()?.getBoundingClientRect();
    expect(bounds).toMatchObject({ left: 100, right: 500, top: 128, height: 28 });
  });

  test('uses the immediate nested list gutter and retains the hovered item height', () => {
    const outer = document.createElement('ol');
    const parent = document.createElement('li');
    const nested = document.createElement('ul');
    const item = document.createElement('li');
    outer.appendChild(parent);
    parent.appendChild(nested);
    nested.appendChild(item);
    outer.style.cssText =
      'position:fixed;left:100px;top:100px;width:400px;box-sizing:border-box;margin:0;padding:28px 0 0 40px';
    nested.style.cssText = 'margin:0;padding:28px 0 0 24px';
    item.style.height = '84px';
    document.body.append(outer);
    onTestFinished(() => outer.remove());
    const controls = mountControls();
    vi.spyOn(controls.view, 'nodeDOM').mockReturnValue(item);
    controls.fire({ node: listItem(), pos: 5 });
    expect(controls.reference()?.getBoundingClientRect()).toMatchObject({
      left: 140,
      top: 156,
      height: 84,
    });
  });

  test('keeps the existing native anchor for paragraphs', () => {
    const controls = mountControls();
    const nodeDOM = vi.spyOn(controls.view, 'nodeDOM');
    controls.fire({ node: schema.nodes.paragraph.create(), pos: 0 });
    expect(controls.reference()).toBeNull();
    expect(nodeDOM).not.toHaveBeenCalled();
  });
});
