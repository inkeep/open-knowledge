import { findQuoteRange } from '@inkeep/openknowledge-core/comments/anchor-search';
import { Editor } from '@tiptap/core';
import type { Node as PMNode } from '@tiptap/pm/model';
import StarterKit from '@tiptap/starter-kit';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { startLanding } from '@/editor/landing-controller';
import {
  __resetScrollRestoreCoordination,
  getDocScrollState,
  isScrollRestoreSuppressed,
  registerLandingScrollOwner,
  scrollSuppressionHolder,
} from '@/editor/scroll-restore-coordination';
import { switchBrainScope } from '@/lib/brain-scope';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { scrollAnchorIntoView } from './scroll-to-anchor';

withAppStylesheet();

const DOC = 'recipes/stir-fry';
const ANCHOR = () => ({ from: 1, to: 5 });

function mountScrollingEditor(height: number, content: string) {
  const scroller = document.createElement('div');
  scroller.style.height = `${height}px`;
  scroller.style.overflowY = 'auto';
  const host = document.createElement('div');
  scroller.append(host);
  document.body.append(scroller);
  onTestFinished(() => scroller.remove());
  const editor = new Editor({ element: host, content, extensions: [StarterKit] });
  onTestFinished(() => editor.destroy());
  return { editor, host, scroller };
}

function editorWithAnchorAbove() {
  const { editor, host, scroller } = mountScrollingEditor(200, '<p>Anchor text</p>');
  host.style.minHeight = '1200px';
  scroller.scrollTop = 800;
  expect(scroller.scrollTop).toBe(800);
  expect(editor.view.coordsAtPos(ANCHOR().from).bottom).toBeLessThan(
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

const SCROLLER_HEIGHT = 600;

function longPage() {
  const { editor, host, scroller } = mountScrollingEditor(
    SCROLLER_HEIGHT,
    Array.from({ length: 200 }, (_, index) => `<p>Passage ${index + 1}.</p>`).join(''),
  );
  onTestFinished(__resetScrollRestoreCoordination);
  const topOf = (passage: string) => {
    const paragraph = [...host.querySelectorAll('p')].find((node) => node.textContent === passage);
    if (paragraph === undefined) throw new Error(`no paragraph reads ${passage}`);
    return paragraph.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  };
  return { editor, host, scroller, topOf };
}

const passageNamed = (text: string) => (doc: PMNode) => findQuoteRange(doc, text);

async function landingEnds() {
  await vi.waitFor(() => expect(scrollSuppressionHolder(DOC)).not.toBe('landing'), {
    timeout: 3_000,
  });
}

describe('a jump to a passage more than one screen away', () => {
  test('ends when the reader picks a passage that is already in view', () => {
    const { editor } = longPage();
    scrollAnchorIntoView(editor, passageNamed('Passage 150.'), DOC);
    expect(scrollSuppressionHolder(DOC)).toBe('landing');

    expect(scrollAnchorIntoView(editor, passageNamed('Passage 153.'), DOC)).toBe(true);

    expect(scrollSuppressionHolder(DOC)).toBe('navigation');
  });

  test('keeps to its passage while someone else writes above it', async () => {
    const { editor, topOf } = longPage();
    scrollAnchorIntoView(editor, passageNamed('Passage 150.'), DOC);
    const restingTop = topOf('Passage 150.');
    expect(restingTop).toBeGreaterThanOrEqual(0);
    expect(restingTop).toBeLessThan(SCROLLER_HEIGHT);

    editor.commands.insertContentAt(0, '<p>Written meanwhile.</p>'.repeat(20));
    await landingEnds();

    expect(Math.abs(topOf('Passage 150.') - restingTop)).toBeLessThanOrEqual(2);
  });

  test('saves no scroll position after a switch to another brain', () => {
    const { editor } = longPage();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => void vi.useRealTimers());
    scrollAnchorIntoView(editor, passageNamed('Passage 150.'), DOC);

    switchBrainScope({ brainPath: null });
    vi.runAllTimers();

    expect(getDocScrollState(DOC)).toBeUndefined();
  });

  test('leaves the scroller alone once the page switches to its source', async () => {
    const { editor, host, scroller } = longPage();
    scrollAnchorIntoView(editor, passageNamed('Passage 150.'), DOC);

    host.classList.add('ok-mode-hidden');
    expect(getComputedStyle(host).visibility).toBe('hidden');
    const source = document.createElement('div');
    source.style.height = '9000px';
    scroller.append(source);
    scroller.scrollTop = 40;
    await landingEnds();

    expect(scroller.scrollTop).toBe(40);
    expect(getDocScrollState(DOC)).toBeUndefined();
  });

  test('hands the scroller to the landing of a mode switch', async () => {
    const { editor, scroller } = longPage();
    scrollAnchorIntoView(editor, passageNamed('Passage 150.'), DOC);

    startLanding({
      documentPath: DOC,
      container: scroller,
      measureTarget: () => ({ top: 80, height: 0 }),
      placement: 'top',
      intent: 'toggle',
      grade: 'exact',
      landedMode: 'source',
    });
    await landingEnds();

    expect(scroller.scrollTop).toBe(80);
    expect(getDocScrollState(DOC)?.mode).toBe('source');
    expect(scroller.style.overflowAnchor).toBe('');
  });
});
