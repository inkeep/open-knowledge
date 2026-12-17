import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import { getSchema } from '@tiptap/core';
import { Schema } from '@tiptap/pm/model';
import { EditorState, Plugin, TextSelection } from '@tiptap/pm/state';
import { DecorationSet, EditorView } from '@tiptap/pm/view';
import { assert, describe, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, userEvent } from 'vitest/browser';
import { browserPoint } from '@/test-utils/chromium-touch.test-helper';
import { OPT_OUT_ATTR } from '../clipboard/index.ts';
import {
  appendTrailingParagraph,
  docNeedsTrailingAffordance,
  OK_TRAILING_AFFORDANCE_CLASS,
  renderHint,
  trailingAffordanceKey,
  trailingAffordancePlugin,
} from './trailing-affordance.ts';

const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { group: 'block', content: 'inline*', toDOM: () => ['p', 0] },
    heading: { group: 'block', content: 'inline*' },
    codeBlock: { group: 'block', content: 'text*' },
    table: { group: 'block', content: 'block*', toDOM: () => ['div', 0] },
    list: { group: 'block', content: 'listItem+' },
    listItem: { content: 'paragraph+' },
    thematicBreak: { group: 'block' },
    text: { group: 'inline' },
  },
  marks: {},
});

function tailNode(lastType: string) {
  if (lastType === 'table') {
    return schema.node('table', null, [schema.node('paragraph', null, [schema.text('cell')])]);
  }
  if (lastType === 'list') {
    return schema.node('list', null, [
      schema.node('listItem', null, [schema.node('paragraph', null, [schema.text('item')])]),
    ]);
  }
  if (lastType === 'thematicBreak') return schema.node('thematicBreak');
  return schema.node(lastType, null, [schema.text('tail')]);
}

function stateEndingIn(lastType: string): EditorState {
  const doc = schema.node('doc', null, [
    schema.node('paragraph', null, [schema.text('body')]),
    tailNode(lastType),
  ]);
  return EditorState.create({ doc, plugins: [trailingAffordancePlugin()] });
}

function hover(state: EditorState, next: boolean): EditorState {
  return state.apply(state.tr.setMeta(trailingAffordanceKey, next));
}

function selecting(state: EditorState): EditorState {
  return state.apply(state.tr.setSelection(TextSelection.create(state.doc, 1, 5)));
}

function decorationsOf(state: EditorState) {
  const plugin = state.plugins.find((p) => p.spec.key === trailingAffordanceKey);
  expect(plugin).toBeDefined();
  return plugin?.props.decorations?.call(plugin, state) ?? null;
}

describe('docNeedsTrailingAffordance', () => {
  test.each(['table', 'heading', 'codeBlock', 'list', 'thematicBreak'])(
    'engages when the last block is a %s — nothing can host a caret below it',
    (type) => {
      expect(docNeedsTrailingAffordance(stateEndingIn(type).doc)).toBe(true);
    },
  );

  test('stands down when the last block is a paragraph', () => {
    expect(docNeedsTrailingAffordance(stateEndingIn('paragraph').doc)).toBe(false);
  });
});

describe('docNeedsTrailingAffordance against the production schema', () => {
  const markdown = new MarkdownManager({ extensions: sharedExtensions });
  const prodSchema = getSchema(sharedExtensions);

  function docFrom(src: string) {
    return prodSchema.nodeFromJSON(markdown.parse(src));
  }

  test.each([
    ['a table', '| a |\n| - |\n| b |', 'table'],
    ['a heading', 'body\n\n## H', 'heading'],
    ['a fenced code block', 'body\n\n```js\nx\n```', 'codeBlock'],
    ['a bullet list', 'body\n\n- item', 'list'],
    ['an ordered list', 'body\n\n1. item', 'list'],
    ['a thematic break', 'body\n\n---', 'thematicBreak'],
    ['a blockquote', 'body\n\n> quoted', 'blockquote'],
    ['an HTML comment', 'body\n\n<!-- note -->', 'commentBlock'],
    ['a footnote definition', 'body[^1]\n\n[^1]: note', 'footnoteDefinition'],
    ['a link reference definition', 'body\n\n[a]: http://example.com', 'linkRefDef'],
  ])('engages when the document ends in %s', (_label, src, expectedType) => {
    const doc = docFrom(src);
    expect(doc.lastChild?.type.name).toBe(expectedType);
    expect(docNeedsTrailingAffordance(doc)).toBe(true);
  });

  test('stands down when real markdown ends in a paragraph', () => {
    const doc = docFrom('body\n\ntail');
    expect(doc.lastChild?.type.name).toBe('paragraph');
    expect(docNeedsTrailingAffordance(doc)).toBe(false);
  });
});

describe('hint decoration', () => {
  test('is absent until the pointer enters the zone', () => {
    expect(decorationsOf(stateEndingIn('table'))).toBeNull();
  });

  test('appears at the end of the document while hovered', () => {
    const state = hover(stateEndingIn('table'), true);
    const set = decorationsOf(state);
    assert.instanceOf(set, DecorationSet);
    const found = set.find();
    expect(found).toHaveLength(1);
    expect(found[0]?.from).toBe(state.doc.content.size);
  });

  test('stays absent while hovered when the last block is a paragraph', () => {
    expect(decorationsOf(hover(stateEndingIn('paragraph'), true))).toBeNull();
  });

  test('disappears again when the pointer leaves', () => {
    const state = hover(hover(stateEndingIn('table'), true), false);
    expect(decorationsOf(state)).toBeNull();
  });

  test('hovering does not change the document', () => {
    const before = stateEndingIn('table');
    const after = hover(before, true);
    expect(after.doc.eq(before.doc)).toBe(true);
  });
});

describe('renderHint', () => {
  test('is inert chrome — non-editable, hidden from AT, omitted from copies', () => {
    const el = renderHint();
    expect(el.classList.contains(OK_TRAILING_AFFORDANCE_CLASS)).toBe(true);
    expect(el.getAttribute('contenteditable')).toBe('false');
    expect(el.getAttribute('aria-hidden')).toBe('true');
    expect(el.getAttribute(OPT_OUT_ATTR)).toBe('true');
  });

  test('renders a single plus glyph', () => {
    const el = renderHint();
    const plus = el.querySelector(`.${OK_TRAILING_AFFORDANCE_CLASS}-plus`);
    expect(plus).not.toBeNull();
    expect(plus?.querySelector('svg')).not.toBeNull();
  });
});

const reachedLaterHandlers = new WeakSet<Event>();

function recordReach(_view: EditorView, event: Event) {
  reachedLaterHandlers.add(event);
  return false;
}

const laterHandlerPlugin = new Plugin({
  props: {
    handleDOMEvents: {
      mousemove: recordReach,
      mouseleave: recordReach,
      pointerdown: recordReach,
      pointerup: recordReach,
      pointercancel: recordReach,
    },
  },
});

function mountEditor(state: EditorState, { editable = true } = {}) {
  const host = document.createElement('div');
  document.body.append(host);
  const view = new EditorView(host, {
    state: state.reconfigure({ plugins: [...state.plugins, laterHandlerPlugin] }),
    editable: () => editable,
  });
  onTestFinished(() => {
    view.destroy();
    host.remove();
  });
  Object.assign(view.dom.style, {
    position: 'fixed',
    top: '0',
    left: '40px',
    width: '760px',
    height: '400px',
    lineHeight: '30px',
    marginInline: '0',
  });
  return view;
}

describe('appendTrailingParagraph', () => {
  test('adds one empty paragraph at the end and puts the caret in it', () => {
    const view = mountEditor(stateEndingIn('table'));
    appendTrailingParagraph(view);

    const last = view.state.doc.lastChild;
    expect(last?.type.name).toBe('paragraph');
    expect(last?.textContent).toBe('');
    expect(view.state.doc.childCount).toBe(3);
    expect(view.state.selection.$head.parent).toBe(last);
    expect(view.hasFocus()).toBe(true);
  });

  test('the inserted paragraph retires the hint', () => {
    const view = mountEditor(hover(stateEndingIn('table'), true));
    expect(view.dom.querySelector(`.${OK_TRAILING_AFFORDANCE_CLASS}`)).not.toBeNull();

    appendTrailingParagraph(view);

    expect(view.dom.querySelector(`.${OK_TRAILING_AFFORDANCE_CLASS}`)).toBeNull();
  });
});

describe('trailing zone interaction', () => {
  const IN_ZONE = { clientX: 400, clientY: 200 };
  const ABOVE_ZONE = { clientX: 400, clientY: 20 };

  type EventName = 'mousemove' | 'mouseleave' | 'pointerdown' | 'pointerup' | 'pointercancel';

  function fire(view: EditorView, type: EventName, init: PointerEventInit, target = view.dom) {
    const event = new PointerEvent(type, {
      pointerId: 1,
      button: 0,
      bubbles: true,
      cancelable: true,
      ...init,
    });
    const cancelled = !target.dispatchEvent(event);
    const claimed = !reachedLaterHandlers.has(event);
    expect(cancelled).toBe(claimed);
    return claimed;
  }

  function click(view: EditorView, at: PointerEventInit, target?: HTMLElement) {
    fire(view, 'pointerdown', at, target);
    return fire(view, 'pointerup', at, target);
  }

  function glyphIn(view: EditorView): HTMLElement {
    const glyph = view.dom.querySelector(`.${OK_TRAILING_AFFORDANCE_CLASS}-plus`);
    assert.instanceOf(glyph, HTMLElement);
    return glyph;
  }

  test('a primary click below the last block authors the paragraph', async () => {
    const view = mountEditor(stateEndingIn('table'));
    const { clientX: x, clientY: y } = IN_ZONE;
    const finalBlock = view.dom.lastElementChild;
    assert.instanceOf(finalBlock, HTMLElement);
    expect(finalBlock.getBoundingClientRect().bottom).toBeLessThan(y);
    expect(document.elementFromPoint(x, y)).toBe(view.dom);

    await userEvent.pointer({ keys: '[MouseLeft]', coords: { x, y } });

    expect(view.state.doc.childCount).toBe(3);
    expect(view.state.doc.lastChild?.type.name).toBe('paragraph');
    expect(view.state.selection.$head.parent).toBe(view.state.doc.lastChild);
    expect(view.hasFocus()).toBe(true);
  });

  test('the press itself claims nothing', () => {
    const view = mountEditor(stateEndingIn('table'));
    expect(fire(view, 'pointerdown', IN_ZONE)).toBe(false);
    expect(view.state.doc.childCount).toBe(2);
  });

  test('a press that travels far enough to be a drag authors nothing', () => {
    const view = mountEditor(stateEndingIn('table'));
    fire(view, 'pointerdown', IN_ZONE);
    const canceled = fire(view, 'pointerup', {
      clientX: IN_ZONE.clientX,
      clientY: IN_ZONE.clientY + 60,
    });

    expect(canceled).toBe(false);
    expect(view.state.doc.childCount).toBe(2);
  });

  test('a press cancelled mid-gesture authors nothing on the next release', () => {
    const view = mountEditor(stateEndingIn('table'));
    fire(view, 'pointerdown', IN_ZONE);
    fire(view, 'pointercancel', IN_ZONE);

    expect(fire(view, 'pointerup', IN_ZONE)).toBe(false);
    expect(view.state.doc.childCount).toBe(2);
  });

  test('a press outside the zone is not redeemed by releasing inside it', () => {
    const view = mountEditor(stateEndingIn('table'));
    const last = view.dom.lastElementChild;
    assert.instanceOf(last, HTMLElement);
    const bottom = last.getBoundingClientRect().bottom;
    const outside = { ...IN_ZONE, clientY: bottom - 1 };
    const inside = { ...IN_ZONE, clientY: bottom + 1 };
    fire(view, 'pointerdown', outside);

    expect(fire(view, 'pointerup', inside)).toBe(false);
    expect(view.state.doc.childCount).toBe(2);
    expect(click(view, inside)).toBe(true);
  });

  test("a second contact in the zone does not drop the first finger's press", () => {
    const view = mountEditor(stateEndingIn('table'));
    fire(view, 'pointerdown', { ...IN_ZONE, pointerId: 1 });
    fire(view, 'pointerdown', { ...IN_ZONE, pointerId: 2 });

    expect(fire(view, 'pointerup', { ...IN_ZONE, pointerId: 1 })).toBe(true);
    expect(view.state.doc.childCount).toBe(3);
  });

  test('a second contact in the zone cannot redeem a tap of its own', () => {
    const view = mountEditor(stateEndingIn('table'));
    const palm = { ...IN_ZONE, pointerId: 2 };
    fire(view, 'pointerdown', { ...IN_ZONE, pointerId: 1 });
    fire(view, 'pointerdown', palm);

    expect(fire(view, 'pointerup', palm)).toBe(false);
    expect(view.state.doc.childCount).toBe(2);
  });

  test('the contact that lands second cannot author, even when it is the real one', () => {
    const view = mountEditor(stateEndingIn('table'));
    const inZonePalm = { ...IN_ZONE, pointerId: 2 };
    fire(view, 'pointerdown', inZonePalm);
    fire(view, 'pointerdown', { ...IN_ZONE, pointerId: 1 });

    expect(fire(view, 'pointerup', { ...IN_ZONE, pointerId: 1 })).toBe(false);
    expect(view.state.doc.childCount).toBe(2);
  });

  test("another pointer's cancel does not end this press", () => {
    const view = mountEditor(stateEndingIn('table'));
    fire(view, 'pointerdown', { ...IN_ZONE, pointerId: 1 });
    fire(view, 'pointercancel', { ...IN_ZONE, pointerId: 2 });

    expect(fire(view, 'pointerup', { ...IN_ZONE, pointerId: 1 })).toBe(true);
    expect(view.state.doc.childCount).toBe(3);
  });

  test('a release from a pointer that never pressed authors nothing', () => {
    const view = mountEditor(stateEndingIn('table'));
    fire(view, 'pointerdown', { ...IN_ZONE, pointerId: 1 });

    expect(fire(view, 'pointerup', { ...IN_ZONE, pointerId: 2 })).toBe(false);
    expect(view.state.doc.childCount).toBe(2);
  });

  test('a click that ends a selection leaves the selection to ProseMirror', () => {
    const view = mountEditor(selecting(stateEndingIn('table')));
    expect(click(view, IN_ZONE)).toBe(false);
    expect(view.state.doc.childCount).toBe(2);
  });

  test('the hint does not raise the zone floor onto itself', () => {
    const view = mountEditor(hover(stateEndingIn('table'), true));
    const hint = glyphIn(view).parentElement;
    assert.instanceOf(hint, HTMLElement);
    const last = hint.previousElementSibling;
    assert.instanceOf(last, HTMLElement);
    hint.style.height = '24px';
    const inside = { ...IN_ZONE, clientY: last.getBoundingClientRect().bottom + 1 };
    expect(hint.getBoundingClientRect().bottom).toBeGreaterThan(inside.clientY);
    expect(click(view, inside)).toBe(true);
    expect(view.state.doc.childCount).toBe(3);
  });

  test.each([
    ['a secondary click', { button: 2 }],
    ['a middle click', { button: 1 }],
    ['a ctrl-click', { button: 0, ctrlKey: true }],
  ])('%s is left alone — the document is not touched and the event survives', (_label, init) => {
    const view = mountEditor(stateEndingIn('table'));
    expect(click(view, { ...IN_ZONE, ...init })).toBe(false);
    expect(view.state.doc.childCount).toBe(2);
  });

  test.each([
    ['above the last block', ABOVE_ZONE],
    ['below the editor', { clientX: 400, clientY: 900 }],
    ['left of the editor', { clientX: 10, clientY: 200 }],
    ['right of the editor', { clientX: 1200, clientY: 200 }],
  ])('a click %s is outside the zone', (_label, at) => {
    const view = mountEditor(stateEndingIn('table'));
    expect(click(view, at)).toBe(false);
    expect(view.state.doc.childCount).toBe(2);
  });

  test('a read-only view never authors anything', () => {
    const view = mountEditor(stateEndingIn('table'), { editable: false });
    expect(click(view, IN_ZONE)).toBe(false);
    expect(view.state.doc.childCount).toBe(2);
  });

  test('a document already ending in a paragraph is left to ProseMirror', () => {
    const view = mountEditor(stateEndingIn('paragraph'));
    expect(click(view, IN_ZONE)).toBe(false);
    expect(view.state.doc.childCount).toBe(2);
  });

  test('moving into and out of the zone toggles the hint without claiming the event', () => {
    const view = mountEditor(stateEndingIn('table'));

    expect(fire(view, 'mousemove', IN_ZONE)).toBe(false);
    expect(trailingAffordanceKey.getState(view.state)).toBe(true);

    expect(fire(view, 'mousemove', ABOVE_ZONE)).toBe(false);
    expect(trailingAffordanceKey.getState(view.state)).toBe(false);
  });

  test('the glyph is in the zone even where the coordinates are not', () => {
    const view = mountEditor(hover(stateEndingIn('table'), true));
    const outsideLeft = { clientX: 28, clientY: 200 };

    expect(fire(view, 'mousemove', outsideLeft, glyphIn(view))).toBe(false);
    expect(trailingAffordanceKey.getState(view.state)).toBe(true);

    expect(click(view, outsideLeft, glyphIn(view))).toBe(true);
    expect(view.state.doc.childCount).toBe(3);
    expect(view.state.doc.lastChild?.type.name).toBe('paragraph');
  });

  test("the composer's reserved band is not part of the zone", () => {
    const view = mountEditor(stateEndingIn('table'));
    view.dom.style.setProperty('--ask-composer-height', '200px');

    const underComposer = { clientX: 400, clientY: 300 };
    expect(click(view, underComposer)).toBe(false);
    expect(view.state.doc.childCount).toBe(2);

    expect(click(view, IN_ZONE)).toBe(true);
  });

  test('the click retires the hint it was rendered for', () => {
    const view = mountEditor(hover(stateEndingIn('table'), true));
    click(view, IN_ZONE);
    expect(trailingAffordanceKey.getState(view.state)).toBe(false);
  });

  describe('on a coarse pointer', () => {
    async function mountCoarseEditor() {
      onTestFinished(async () => {
        await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: false });
      });
      await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 2 });
      expect(window.matchMedia('(pointer: coarse)').matches).toBe(true);
      const view = mountEditor(stateEndingIn('table'));
      await Promise.resolve();
      expect(trailingAffordanceKey.getState(view.state)).toBe(true);
      return view;
    }

    test('a synthesized mousemove outside the zone does not retire the hint', async () => {
      const view = await mountCoarseEditor();
      expect(fire(view, 'mousemove', ABOVE_ZONE)).toBe(false);
      expect(trailingAffordanceKey.getState(view.state)).toBe(true);
    });

    test('mouseleave does not retire the hint', async () => {
      const view = await mountCoarseEditor();
      expect(fire(view, 'mouseleave', {})).toBe(false);
      expect(trailingAffordanceKey.getState(view.state)).toBe(true);
    });

    test('a tap authors the paragraph and leaves the hint pinned', async () => {
      const view = await mountCoarseEditor();
      const point = browserPoint(IN_ZONE.clientX, IN_ZONE.clientY);
      await cdp().send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
      await cdp().send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      expect(view.state.doc.lastChild?.type.name).toBe('paragraph');
      expect(trailingAffordanceKey.getState(view.state)).toBe(true);
    });
  });
});

describe('plugin view lifecycle', () => {
  function stubMedia(matches: boolean) {
    const listeners = new Set<() => void>();
    const mql = {
      matches,
      addEventListener: (_type: string, fn: () => void) => {
        listeners.add(fn);
      },
      removeEventListener: (_type: string, fn: () => void) => {
        listeners.delete(fn);
      },
    };
    return {
      mql,
      listenerCount: () => listeners.size,
      change(next: boolean) {
        mql.matches = next;
        for (const fn of listeners) fn();
      },
    };
  }

  function harness(matches: boolean, { editable = true } = {}) {
    const media = stubMedia(matches);
    const spy = vi
      .spyOn(window, 'matchMedia')
      .mockImplementation(() => media.mql as unknown as MediaQueryList);
    const state = stateEndingIn('table');
    const view = {
      state,
      dom: document.createElement('div'),
      editable,
      dispatch(tr: unknown) {
        view.state = view.state.apply(tr as never);
      },
    };
    const plugin = state.plugins.find((p) => p.spec.key === trailingAffordanceKey);
    expect(plugin?.spec.view).toBeDefined();
    // biome-ignore lint/style/noNonNullAssertion: asserted defined above.
    const handle = plugin!.spec.view!(view as unknown as EditorView);
    return {
      media,
      handle,
      view,
      pinned: () => trailingAffordanceKey.getState(view.state),
      restore: () => spy.mockRestore(),
    };
  }

  test('pins the hint on a coarse pointer once the initial microtask flushes', async () => {
    const h = harness(true);
    try {
      expect(h.pinned()).toBe(false);
      await Promise.resolve();
      expect(h.pinned()).toBe(true);
    } finally {
      h.handle?.destroy?.();
      h.restore();
    }
  });

  test('leaves a read-only coarse view unpinned, and undecorated', async () => {
    const h = harness(true, { editable: false });
    try {
      await Promise.resolve();
      expect(h.pinned()).toBe(false);
      expect(decorationsOf(h.view.state)).toBeNull();
    } finally {
      h.handle?.destroy?.();
      h.restore();
    }
  });

  test('re-asks when the pointer type changes under it', async () => {
    const h = harness(false);
    try {
      await Promise.resolve();
      expect(h.pinned()).toBe(false);
      h.media.change(true);
      expect(h.pinned()).toBe(true);
    } finally {
      h.handle?.destroy?.();
      h.restore();
    }
  });

  test('re-asks when the view flips out of editable', async () => {
    const h = harness(true);
    try {
      await Promise.resolve();
      expect(h.pinned()).toBe(true);
      h.view.editable = false;
      h.handle?.update?.(h.view as unknown as EditorView, h.view.state);
      expect(h.pinned()).toBe(false);
    } finally {
      h.handle?.destroy?.();
      h.restore();
    }
  });

  test('does not re-ask on an update that left editability alone', async () => {
    const h = harness(false);
    try {
      await Promise.resolve();
      h.view.state = hover(h.view.state, true);
      h.handle?.update?.(h.view as unknown as EditorView, h.view.state);
      expect(h.pinned()).toBe(true);
    } finally {
      h.handle?.destroy?.();
      h.restore();
    }
  });

  test('drops the media listener on destroy', async () => {
    const h = harness(false);
    try {
      await Promise.resolve();
      expect(h.media.listenerCount()).toBe(1);
      h.handle?.destroy?.();
      expect(h.media.listenerCount()).toBe(0);
      h.media.change(true);
      expect(h.pinned()).toBe(false);
    } finally {
      h.restore();
    }
  });
});
