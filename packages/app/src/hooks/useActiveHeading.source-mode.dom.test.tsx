import { Text } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { extractHeadings } from '@inkeep/openknowledge-core/utils/heading-scan';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import {
  getMarkdownSourceViewForDoc,
  registerFullPageCmView,
  unregisterFullPageCmView,
} from '../editor/full-page-cm-views';
import { useActiveHeading } from './useActiveHeading';

const DOC_NAME = 'source-mode-guard-doc';
const SOURCE_LINES = ['# Alpha', '', 'Prose.', '', '## Beta', '', '## Gamma'];
const HEADINGS = extractHeadings(SOURCE_LINES.join('\n'));

const MID_Y = window.innerHeight / 2;

function stubView(): EditorView {
  return {
    dom: document.createElement('div'),
    state: { doc: Text.of(SOURCE_LINES) },
    documentTop: window.innerHeight,
    scaleY: 1,
    lineBlockAt: (pos: number) => ({ from: pos, to: pos, top: pos, height: 20, bottom: pos + 20 }),
  } as unknown as EditorView;
}

const HEADING_LINES = [1, 5, 7];
const SCALE_Y = 2;
const BLOCK_HEIGHT = 800;

function geometryStub(documentTop: number, screenTops: readonly number[]): EditorView {
  const doc = Text.of(SOURCE_LINES);
  const topByFrom = new Map<number, number>();
  HEADING_LINES.forEach((lineNo, i) => {
    topByFrom.set(doc.line(lineNo).from, screenTops[i] - documentTop);
  });

  return {
    dom: document.createElement('div'),
    state: { doc },
    documentTop,
    scaleY: SCALE_Y,
    lineBlockAt: (pos: number) => {
      const top = topByFrom.get(pos) ?? 0;
      return { from: pos, to: pos, top, height: BLOCK_HEIGHT, bottom: top + BLOCK_HEIGHT };
    },
  } as unknown as EditorView;
}

afterEach(() => {
  cleanup();
  const registered = getMarkdownSourceViewForDoc(DOC_NAME);
  if (registered) unregisterFullPageCmView(DOC_NAME, registered);
  document.body.replaceChildren();
});

describe('useActiveHeading (source mode)', () => {
  test('reports no active heading while no view is registered for the document', () => {
    const { result } = renderHook(() =>
      useActiveHeading(HEADINGS, { isSourceMode: true, docName: DOC_NAME }),
    );

    expect(result.current).toBeUndefined();
  });

  test('reports no active heading when no document name is supplied', () => {
    const { result } = renderHook(() => useActiveHeading(HEADINGS, { isSourceMode: true }));

    expect(result.current).toBeUndefined();
  });

  test('reports no active heading for a document with no headings', () => {
    registerFullPageCmView(DOC_NAME, stubView(), 'sourceEditor');

    const { result } = renderHook(() =>
      useActiveHeading([], { isSourceMode: true, docName: DOC_NAME }),
    );

    expect(result.current).toBeUndefined();
  });

  test('picks up a view registered after the hook rendered', async () => {
    const { result } = renderHook(() =>
      useActiveHeading(HEADINGS, { isSourceMode: true, docName: DOC_NAME }),
    );
    expect(result.current).toBeUndefined();

    act(() => {
      registerFullPageCmView(DOC_NAME, stubView(), 'sourceEditor');
    });

    await waitFor(() => {
      expect(result.current).toBe('alpha');
    });
  });

  test('measures a view that was already registered at render time', () => {
    registerFullPageCmView(DOC_NAME, stubView(), 'sourceEditor');

    const { result } = renderHook(() =>
      useActiveHeading(HEADINGS, { isSourceMode: true, docName: DOC_NAME }),
    );

    expect(result.current).toBe('alpha');
  });

  test('returns to no answer when the view unregisters', async () => {
    const view = stubView();
    registerFullPageCmView(DOC_NAME, view, 'sourceEditor');
    const { result } = renderHook(() =>
      useActiveHeading(HEADINGS, { isSourceMode: true, docName: DOC_NAME }),
    );
    expect(result.current).toBe('alpha');

    act(() => {
      unregisterFullPageCmView(DOC_NAME, view);
    });

    await waitFor(() => {
      expect(result.current).toBeUndefined();
    });
  });

  test('selects the last heading scrolled above the viewport when none is in the top half', () => {
    registerFullPageCmView(
      DOC_NAME,
      geometryStub(-2 * MID_Y, [-2 * MID_Y, -0.1 * MID_Y, 1.5 * MID_Y]),
      'sourceEditor',
    );

    const { result } = renderHook(() =>
      useActiveHeading(HEADINGS, { isSourceMode: true, docName: DOC_NAME }),
    );

    expect(result.current).toBe('beta');
  });

  test('prefers a heading in the viewport top half over one already scrolled past', () => {
    registerFullPageCmView(
      DOC_NAME,
      geometryStub(-2 * MID_Y, [-2 * MID_Y, -0.1 * MID_Y, 0.5 * MID_Y]),
      'sourceEditor',
    );

    const { result } = renderHook(() =>
      useActiveHeading(HEADINGS, { isSourceMode: true, docName: DOC_NAME }),
    );

    expect(result.current).toBe('gamma');
  });
});
