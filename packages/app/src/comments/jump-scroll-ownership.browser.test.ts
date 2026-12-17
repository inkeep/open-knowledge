import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import {
  __resetScrollRestoreCoordination,
  isScrollRestoreSuppressed,
  registerLandingScrollOwner,
} from '@/editor/scroll-restore-coordination';
import { scrollAnchorIntoView } from './scroll-to-anchor';

const DOC = 'recipes/stir-fry';
const ANCHOR = { from: 1, to: 5 };

function editorWithAnchorAbove() {
  const scroller = document.createElement('div');
  scroller.style.height = '200px';
  scroller.style.overflowY = 'auto';
  const host = document.createElement('div');
  host.style.minHeight = '1200px';
  scroller.append(host);
  document.body.append(scroller);
  onTestFinished(() => scroller.remove());
  const editor = new Editor({
    element: host,
    content: '<p>Anchor text</p>',
    extensions: [StarterKit],
  });
  onTestFinished(() => editor.destroy());
  scroller.scrollTop = 800;
  expect(scroller.scrollTop).toBe(800);
  expect(editor.view.coordsAtPos(ANCHOR.from).bottom).toBeLessThan(
    scroller.getBoundingClientRect().top,
  );

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    __resetScrollRestoreCoordination();
    vi.useRealTimers();
  });
  return { editor, scroller };
}

describe('a comment jump', () => {
  test('owns the scroller across the write, then lets go', () => {
    const { editor, scroller } = editorWithAnchorAbove();
    const scrollTo = scroller.scrollTo.bind(scroller);
    const suppressionDuringScroll: boolean[] = [];
    scroller.scrollTo = (...coordinates: [options?: ScrollToOptions] | [x: number, y: number]) => {
      suppressionDuringScroll.push(isScrollRestoreSuppressed(DOC));
      if (coordinates.length === 2) scrollTo(coordinates[0], coordinates[1]);
      else scrollTo(coordinates[0]);
    };

    expect(scrollAnchorIntoView(editor, ANCHOR, DOC, { instant: true })).toBe(true);
    expect(suppressionDuringScroll).toEqual([true]);
    expect(scroller.scrollTop).toBeLessThan(800);
    expect(isScrollRestoreSuppressed(DOC)).toBe(true);

    vi.advanceTimersByTime(1_000);
    expect(isScrollRestoreSuppressed(DOC)).toBe(false);
  });

  test('declines rather than fighting a landing that does not yield', () => {
    const { editor, scroller } = editorWithAnchorAbove();
    registerLandingScrollOwner(DOC, {
      yieldsToNavigation: false,
      supersede: () => {},
    });

    expect(scrollAnchorIntoView(editor, ANCHOR, DOC, { instant: true })).toBe(false);
    expect(scroller.scrollTop).toBe(800);
    expect(isScrollRestoreSuppressed(DOC)).toBe(false);
  });
});
