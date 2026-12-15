import { cleanup, render } from '@testing-library/react';
import type { Editor } from '@tiptap/react';
import { afterEach, describe, expect, test } from 'vitest';
import { publishAskComposerHeight } from '../ask-composer-inset';
import { setChunkRenderingSkipped } from '../frozen-header-geometry';
import {
  deriveEditorClipOptions,
  deriveEditorShiftOptions,
  deriveEditorSizeOptions,
  editorVisibleBand,
} from './editor-visible-region';

const NO_ANCHOR = (): Node | null => null;

function renderEditorInScroller(): { editor: Editor; scroller: HTMLElement } {
  const { container } = render(
    <div className="editor-doc-scroll">
      <div data-testid="pm-mount" />
    </div>,
  );
  const scroller = container.querySelector('.editor-doc-scroll') as HTMLElement;
  const dom = container.querySelector('[data-testid="pm-mount"]') as HTMLElement;
  return { editor: { editorView: { dom } } as unknown as Editor, scroller };
}

function preMountEditor(): Editor {
  return {} as unknown as Editor;
}

afterEach(() => {
  cleanup();
  publishAskComposerHeight(null);
  document.documentElement.style.removeProperty('--conflict-footer-height');
});

describe('deriveEditorClipOptions', () => {
  test('bounds to the editor scroll container at its visible top edge', () => {
    const { editor, scroller } = renderEditorInScroller();
    const options = deriveEditorClipOptions(editor, NO_ANCHOR)();
    expect(options.boundary).toBe(scroller);
    expect(options.padding).toEqual({ top: 0, bottom: 0 });
  });

  test('bottom inset tracks the published composer height', () => {
    const { editor } = renderEditorInScroller();
    publishAskComposerHeight(236);
    expect(deriveEditorClipOptions(editor, NO_ANCHOR)().padding.bottom).toBe(236);
  });

  test('conflict-footer overlay alone sets the bottom inset', () => {
    const { editor } = renderEditorInScroller();
    document.documentElement.style.setProperty('--conflict-footer-height', '48px');
    expect(deriveEditorClipOptions(editor, NO_ANCHOR)().padding.bottom).toBe(48);
  });

  test('composer and conflict-footer overlays stack into one bottom inset', () => {
    const { editor } = renderEditorInScroller();
    publishAskComposerHeight(236);
    document.documentElement.style.setProperty('--conflict-footer-height', '48px');
    expect(deriveEditorClipOptions(editor, NO_ANCHOR)().padding.bottom).toBe(284);
  });

  test('re-reads overlay heights on every invocation', () => {
    const { editor } = renderEditorInScroller();
    const derive = deriveEditorClipOptions(editor, NO_ANCHOR);
    expect(derive().padding.bottom).toBe(0);
    publishAskComposerHeight(180);
    expect(derive().padding.bottom).toBe(180);
    publishAskComposerHeight(null);
    expect(derive().padding.bottom).toBe(0);
  });

  test('malformed overlay value reads as no inset', () => {
    const { editor } = renderEditorInScroller();
    document.documentElement.style.setProperty('--conflict-footer-height', 'auto');
    expect(deriveEditorClipOptions(editor, NO_ANCHOR)().padding.bottom).toBe(0);
  });

  test('omits the boundary when no scroll container is resolvable', () => {
    const { container } = render(<div data-testid="pm-mount" />);
    const dom = container.querySelector('[data-testid="pm-mount"]') as HTMLElement;
    const editor = { editorView: { dom } } as unknown as Editor;
    const options = deriveEditorClipOptions(editor, NO_ANCHOR)();
    expect('boundary' in options).toBe(false);
    expect(options.padding.top).toBe(0);
  });

  test('pre-mount editor (no ProseMirror view yet) falls back to the default boundary', () => {
    const options = deriveEditorClipOptions(preMountEditor(), NO_ANCHOR)();
    expect('boundary' in options).toBe(false);
    expect(options.padding.top).toBe(0);
  });
});

const PENDING_OFFSET_PX = 12;

const EXPECTED_PANE_GUTTER_PX = 8;

const COMPOSER_HEIGHT_PX = 236;
const CONFLICT_FOOTER_HEIGHT_PX = 48;

describe('deriveEditorShiftOptions', () => {
  test('clamps both axes against the region deriveEditorClipOptions describes', () => {
    const { editor, scroller } = renderEditorInScroller();
    const options = deriveEditorShiftOptions(editor, NO_ANCHOR)({ placement: 'top' });
    expect(options.mainAxis).toBe(true);
    expect(options.crossAxis).toBe(true);
    expect(options.boundary).toBe(scroller);
  });

  test('uncompensated insets match the clip region exactly', () => {
    const { editor } = renderEditorInScroller();
    publishAskComposerHeight(COMPOSER_HEIGHT_PX);
    document.documentElement.style.setProperty(
      '--conflict-footer-height',
      `${CONFLICT_FOOTER_HEIGHT_PX}px`,
    );
    const clip = deriveEditorClipOptions(editor, NO_ANCHOR)();
    const options = deriveEditorShiftOptions(editor, NO_ANCHOR)({ placement: 'top' });
    expect(options.padding.top).toBe(clip.padding.top);
    expect(options.padding.top).toBe(0);
    expect(options.padding.bottom).toBe(clip.padding.bottom);
    expect(options.padding.bottom).toBe(COMPOSER_HEIGHT_PX + CONFLICT_FOOTER_HEIGHT_PX);
  });

  test.each(['top', 'top-start'] as const)(
    'a %s placement absorbs a pending anchor gap by tightening the top inset',
    (placement) => {
      const { editor } = renderEditorInScroller();
      publishAskComposerHeight(COMPOSER_HEIGHT_PX);
      const options = deriveEditorShiftOptions(editor, NO_ANCHOR, {
        pendingOffsetPx: PENDING_OFFSET_PX,
      })({ placement });
      expect(options.padding.top).toBe(PENDING_OFFSET_PX);
      expect(options.padding.bottom).toBe(COMPOSER_HEIGHT_PX - PENDING_OFFSET_PX);
    },
  );

  test.each(['bottom', 'bottom-start'] as const)(
    'a %s placement mirrors the compensation',
    (placement) => {
      const { editor } = renderEditorInScroller();
      publishAskComposerHeight(COMPOSER_HEIGHT_PX);
      const options = deriveEditorShiftOptions(editor, NO_ANCHOR, {
        pendingOffsetPx: PENDING_OFFSET_PX,
      })({ placement });
      expect(options.padding.top).toBe(-PENDING_OFFSET_PX);
      expect(options.padding.bottom).toBe(COMPOSER_HEIGHT_PX + PENDING_OFFSET_PX);
    },
  );

  test.each(['left', 'right'] as const)(
    'a %s placement needs no compensation — the pending gap is horizontal there',
    (placement) => {
      const { editor } = renderEditorInScroller();
      publishAskComposerHeight(COMPOSER_HEIGHT_PX);
      const options = deriveEditorShiftOptions(editor, NO_ANCHOR, {
        pendingOffsetPx: PENDING_OFFSET_PX,
      })({ placement });
      expect(options.padding.top).toBe(0);
      expect(options.padding.bottom).toBe(COMPOSER_HEIGHT_PX);
    },
  );

  test('a top placement with no composer up drives the bottom inset negative', () => {
    const { editor } = renderEditorInScroller();
    const options = deriveEditorShiftOptions(editor, NO_ANCHOR, {
      pendingOffsetPx: PENDING_OFFSET_PX,
    })({ placement: 'top' });
    expect(options.padding.bottom).toBe(-PENDING_OFFSET_PX);
  });

  test('keeps a symmetric horizontal gutter that no placement moves', () => {
    const { editor } = renderEditorInScroller();
    const derive = deriveEditorShiftOptions(editor, NO_ANCHOR, {
      pendingOffsetPx: PENDING_OFFSET_PX,
    });
    const top = derive({ placement: 'top' }).padding;
    const bottom = derive({ placement: 'bottom' }).padding;
    expect(top.left).toBe(top.right);
    expect(top.left).toBe(EXPECTED_PANE_GUTTER_PX);
    expect(bottom.left).toBe(top.left);
    expect(bottom.right).toBe(top.right);
  });

  test('falls back to insets alone when no scroll container is resolvable', () => {
    const { container } = render(<div data-testid="pm-mount" />);
    const dom = container.querySelector('[data-testid="pm-mount"]') as HTMLElement;
    const editor = { editorView: { dom } } as unknown as Editor;
    const options = deriveEditorShiftOptions(editor, NO_ANCHOR)({ placement: 'top' });
    expect('boundary' in options).toBe(false);
    expect(options.mainAxis).toBe(true);
    expect(options.crossAxis).toBe(true);
    expect(options.padding.top).toBe(0);
  });

  test('pre-mount editor still clamps, against the default boundary', () => {
    const options = deriveEditorShiftOptions(preMountEditor(), NO_ANCHOR)({ placement: 'top' });
    expect('boundary' in options).toBe(false);
    expect(options.mainAxis).toBe(true);
    expect(options.crossAxis).toBe(true);
    expect(options.padding.top).toBe(0);
  });
});

describe('deriveEditorSizeOptions', () => {
  const PANE_WIDTH_PX = 300;

  function renderEditorInPaneOfWidth(widthPx: number): {
    editor: Editor;
    floating: HTMLElement;
  } {
    const { editor, scroller } = renderEditorInScroller();
    scroller.getBoundingClientRect = () => new DOMRect(0, 0, widthPx, 800);
    return { editor, floating: document.createElement('div') };
  }

  test('caps the surface at the pane less both gutters', () => {
    const { editor, floating } = renderEditorInPaneOfWidth(PANE_WIDTH_PX);
    deriveEditorSizeOptions(editor)().apply({ elements: { floating } });
    expect(floating.style.maxWidth).toBe(`${PANE_WIDTH_PX - EXPECTED_PANE_GUTTER_PX * 2}px`);
  });

  test('folds an author cap in with min() rather than replacing it', () => {
    const { editor, floating } = renderEditorInPaneOfWidth(PANE_WIDTH_PX);
    deriveEditorSizeOptions(editor, { authorMaxWidth: '22rem' })().apply({
      elements: { floating },
    });
    expect(floating.style.maxWidth).toBe(
      `min(22rem, ${PANE_WIDTH_PX - EXPECTED_PANE_GUTTER_PX * 2}px)`,
    );
  });

  test('re-reads the region on every invocation', () => {
    const { editor, scroller } = renderEditorInScroller();
    const floating = document.createElement('div');
    const derive = deriveEditorSizeOptions(editor);
    scroller.getBoundingClientRect = () => new DOMRect(0, 0, 500, 800);
    derive().apply({ elements: { floating } });
    expect(floating.style.maxWidth).toBe(`${500 - EXPECTED_PANE_GUTTER_PX * 2}px`);
    scroller.getBoundingClientRect = () => new DOMRect(0, 0, 200, 800);
    derive().apply({ elements: { floating } });
    expect(floating.style.maxWidth).toBe(`${200 - EXPECTED_PANE_GUTTER_PX * 2}px`);
  });

  test('never emits a negative cap for a pane narrower than its gutters', () => {
    const { editor, floating } = renderEditorInPaneOfWidth(4);
    deriveEditorSizeOptions(editor)().apply({ elements: { floating } });
    expect(floating.style.maxWidth).toBe('0px');
  });

  test('clears the cap when no scroll container is resolvable', () => {
    const { container } = render(<div data-testid="pm-mount" />);
    const dom = container.querySelector('[data-testid="pm-mount"]') as HTMLElement;
    const editor = { editorView: { dom } } as unknown as Editor;
    const floating = document.createElement('div');
    floating.style.maxWidth = '123px';
    deriveEditorSizeOptions(editor)().apply({ elements: { floating } });
    expect(floating.style.maxWidth).toBe('');
  });

  test('pre-mount editor clears the cap rather than throwing', () => {
    const floating = document.createElement('div');
    floating.style.maxWidth = '123px';
    deriveEditorSizeOptions(preMountEditor())().apply({ elements: { floating } });
    expect(floating.style.maxWidth).toBe('');
  });
});

function stubRect(el: HTMLElement, top: number, bottom: number): void {
  el.getBoundingClientRect = () => new DOMRect(0, top, 0, bottom - top);
}

describe('editorVisibleBand', () => {
  test('keeps both insets for a pre-mount editor', () => {
    publishAskComposerHeight(COMPOSER_HEIGHT_PX);
    const band = editorVisibleBand(preMountEditor(), 0);
    expect(band.top).toBe(0);
    expect(band.bottom).toBe(window.innerHeight - COMPOSER_HEIGHT_PX);
  });

  test('insets the container box by the composer band', () => {
    const { editor, scroller } = renderEditorInScroller();
    stubRect(scroller, 0, 800);
    publishAskComposerHeight(COMPOSER_HEIGHT_PX);
    const band = editorVisibleBand(editor, 0);
    expect(band.top).toBe(0);
    expect(band.bottom).toBe(800 - COMPOSER_HEIGHT_PX);
  });

  test('collapses rather than inverting when the insets exceed the pane', () => {
    const { editor, scroller } = renderEditorInScroller();
    stubRect(scroller, 0, 200);
    publishAskComposerHeight(COMPOSER_HEIGHT_PX);
    document.documentElement.style.setProperty(
      '--conflict-footer-height',
      `${CONFLICT_FOOTER_HEIGHT_PX}px`,
    );
    const band = editorVisibleBand(editor, 0);
    expect(band.bottom).toBeGreaterThanOrEqual(band.top);
    expect(band.bottom).toBe(band.top);
  });
});

const HEADER_HEIGHT_PX = 40;
const HEADER_TEXT_POS = 3;
const BODY_TEXT_POS = 11;

function renderEditorWithTable({ headerCell = 'th' }: { headerCell?: 'th' | 'td' } = {}): {
  editor: Editor;
  table: HTMLElement;
  headerText: Node;
  bodyText: Node;
} {
  const HeaderCell = headerCell;
  const { container } = render(
    <div className="editor-doc-scroll">
      <div data-testid="pm-mount">
        <div className="tableWrapper">
          <table>
            <tbody>
              <tr data-testid="header-row">
                <HeaderCell data-testid="header-cell">Name</HeaderCell>
              </tr>
              <tr>
                <td data-testid="body-cell">Alpha</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>,
  );
  const scroller = container.querySelector('.editor-doc-scroll') as HTMLElement;
  const dom = container.querySelector('[data-testid="pm-mount"]') as HTMLElement;
  const table = container.querySelector('table') as HTMLElement;
  stubRect(scroller, 0, 800);
  stubRect(
    container.querySelector('[data-testid="header-row"]') as HTMLElement,
    0,
    HEADER_HEIGHT_PX,
  );
  const headerText = (container.querySelector('[data-testid="header-cell"]') as HTMLElement)
    .firstChild as Node;
  const bodyText = (container.querySelector('[data-testid="body-cell"]') as HTMLElement)
    .firstChild as Node;
  const domAtPos = (pos: number) => ({
    node: pos === HEADER_TEXT_POS ? headerText : bodyText,
    offset: 0,
  });
  return {
    editor: { editorView: { dom, domAtPos } } as unknown as Editor,
    table,
    headerText,
    bodyText,
  };
}

describe('deriveEditorClipOptions with a frozen table header', () => {
  test('extends the top inset by the header pinned at the top of the scrollport', () => {
    const { editor, table, bodyText } = renderEditorWithTable();
    stubRect(table, -300, 500);
    expect(deriveEditorClipOptions(editor, () => bodyText)().padding.top).toBe(HEADER_HEIGHT_PX);
  });

  test('extends only by what is left of a header the table bottom is pushing out', () => {
    const { editor, table } = renderEditorWithTable();
    stubRect(table, -500, 15);
    expect(deriveEditorClipOptions(editor, NO_ANCHOR)().padding.top).toBe(15);
  });

  test('leaves the inset alone while the table has not reached the scrollport top', () => {
    const { editor, table } = renderEditorWithTable();
    stubRect(table, 0, 800);
    expect(deriveEditorClipOptions(editor, NO_ANCHOR)().padding.top).toBe(0);
  });

  test('leaves the inset alone once the table has scrolled past', () => {
    const { editor, table } = renderEditorWithTable();
    stubRect(table, -800, 0);
    expect(deriveEditorClipOptions(editor, NO_ANCHOR)().padding.top).toBe(0);
  });

  test('ignores a first row with no header cell, which never freezes', () => {
    const { editor, table } = renderEditorWithTable({ headerCell: 'td' });
    stubRect(table, -300, 500);
    expect(deriveEditorClipOptions(editor, NO_ANCHOR)().padding.top).toBe(0);
  });

  test('ignores a table inside a chunk whose rendering is skipped', () => {
    const { editor, table } = renderEditorWithTable();
    stubRect(table, -300, 500);
    const chunk = table.parentElement as HTMLElement;
    setChunkRenderingSkipped(chunk, true);
    try {
      expect(deriveEditorClipOptions(editor, NO_ANCHOR)().padding.top).toBe(0);
    } finally {
      setChunkRenderingSkipped(chunk, false);
    }
  });

  test('keeps a pinned header in the region for a surface anchored inside it', () => {
    const { editor, table, headerText } = renderEditorWithTable();
    stubRect(table, -300, 500);
    expect(deriveEditorClipOptions(editor, () => headerText)().padding.top).toBe(0);
  });

  test('the shift clamp uses the same anchor-aware region', () => {
    const { editor, table, headerText, bodyText } = renderEditorWithTable();
    stubRect(table, -300, 500);
    expect(
      deriveEditorShiftOptions(editor, () => bodyText)({ placement: 'bottom' }).padding.top,
    ).toBe(HEADER_HEIGHT_PX);
    expect(
      deriveEditorShiftOptions(editor, () => headerText)({ placement: 'bottom' }).padding.top,
    ).toBe(0);
  });
});

describe('editorVisibleBand with a frozen table header', () => {
  test('starts below the pinned header for a position outside it', () => {
    const { editor, table } = renderEditorWithTable();
    stubRect(table, -300, 500);
    expect(editorVisibleBand(editor, BODY_TEXT_POS).top).toBe(HEADER_HEIGHT_PX);
  });

  test('counts a position inside the pinned header as visible', () => {
    const { editor, table } = renderEditorWithTable();
    stubRect(table, -300, 500);
    expect(editorVisibleBand(editor, HEADER_TEXT_POS).top).toBe(0);
  });
});
