import { render } from '@testing-library/react';
import { createRef } from 'react';
import { expect, test } from 'vitest';
import { type LandingOutcome, startLanding } from '@/editor/landing-controller';
import {
  BODY_ANCHOR_ATTR,
  forgetDocScrollState,
  getDocScrollState,
} from '@/editor/scroll-restore-coordination';
import type { EditorModeValue } from '@/editor/use-editor-mode';
import { ScrollPreservingContainer } from './EditorActivityPool';

test('keeps the document at the top when a split pane is revealed', async ({ signal }) => {
  const documentPath = `reading-position-${crypto.randomUUID()}.md`;
  const bodyAnchorRef = createRef<HTMLDivElement>();
  const pane = (presented: boolean, mode: EditorModeValue = 'wysiwyg', titlePadding = 0) => (
    <div hidden={!presented} style={{ height: 200 }}>
      <ScrollPreservingContainer
        key={mode}
        isActive={presented}
        documentPath={documentPath}
        mode={mode}
        bodyAnchorRef={bodyAnchorRef}
      >
        <h1 style={{ paddingBottom: titlePadding }}>Document title</h1>
        <div ref={bodyAnchorRef} aria-hidden {...{ [BODY_ANCHOR_ATTR]: '' }} />
        <p style={{ minHeight: 800 }}>Document body</p>
      </ScrollPreservingContainer>
    </div>
  );

  const { getByRole, getByTestId, rerender } = render(pane(true));
  const scroller = getByTestId('editor-scroll-container');
  const title = getByRole('heading', { name: 'Document title' });
  const initialTitleHeight = title.getBoundingClientRect().height;
  expect(scroller.clientHeight).toBeGreaterThan(0);
  const readingPosition = Math.floor((scroller.scrollHeight - scroller.clientHeight) / 2);
  expect(readingPosition).toBeGreaterThan(0);

  const scrollTo = (top: number) => {
    const scrolled = new Promise<number>((resolve) => {
      scroller.addEventListener('scroll', () => resolve(scroller.scrollTop), {
        once: true,
        signal,
      });
    });
    scroller.scrollTo({ top, behavior: 'instant' });
    expect(scroller.scrollTop).toBe(top);
    return scrolled;
  };

  expect(await scrollTo(readingPosition)).toBe(readingPosition);
  expect(getDocScrollState(documentPath)?.fraction).toBeGreaterThan(0);
  expect(await scrollTo(0)).toBe(0);

  rerender(pane(false, 'wysiwyg', 80));
  expect(scroller.clientHeight).toBe(0);
  expect(scroller.scrollTop).toBe(0);

  rerender(pane(true, 'wysiwyg', 80));
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  signal.throwIfAborted();
  expect(getByTestId('editor-scroll-container')).toBe(scroller);
  expect(scroller.clientHeight).toBeGreaterThan(0);
  expect(title.getBoundingClientRect().height).toBeGreaterThan(initialTitleHeight);
  expect.soft(scroller.scrollTop, 'revealed pane').toBe(0);

  rerender(pane(true, 'source'));
  const sourceScroller = getByTestId('editor-scroll-container');
  expect(sourceScroller.scrollHeight).toBeGreaterThan(sourceScroller.clientHeight);
  expect(sourceScroller.scrollTop, 'same document reopened in source mode').toBe(0);
});

function nextScroll(scroller: HTMLElement, signal: AbortSignal) {
  return new Promise<{ top: number; trusted: boolean }>((resolve) => {
    scroller.addEventListener(
      'scroll',
      (event) => resolve({ top: scroller.scrollTop, trusted: event.isTrusted }),
      { once: true, signal },
    );
  });
}

test('restores the landed reading position after a landing at the top and header growth', async ({
  onTestFinished,
  signal,
}) => {
  const documentPath = `landing-position-${crypto.randomUUID()}.md`;
  onTestFinished(() => forgetDocScrollState(documentPath));
  const bodyAnchorRef = createRef<HTMLDivElement>();
  const viewportHeight = 200;
  const initialHeaderHeight = 300;
  const compactHeaderHeight = 24;
  const grownHeaderHeight = 144;
  const headingHeight = 24;
  const pane = (presented: boolean, headerHeight: number) => (
    <div hidden={!presented} style={{ height: viewportHeight }}>
      <ScrollPreservingContainer
        isActive={presented}
        documentPath={documentPath}
        mode="wysiwyg"
        bodyAnchorRef={bodyAnchorRef}
      >
        <div style={{ height: headerHeight }}>Document title</div>
        <div ref={bodyAnchorRef} aria-hidden {...{ [BODY_ANCHOR_ATTR]: '' }} />
        <div style={{ height: 800 }}>
          <div style={{ height: headingHeight }}>Jump target</div>
        </div>
      </ScrollPreservingContainer>
    </div>
  );

  const { getByTestId, getByText, rerender } = render(pane(true, initialHeaderHeight));
  const scroller = getByTestId('editor-scroll-container');
  const title = getByText('Document title');
  const heading = getByText('Jump target');
  const centeredPosition = initialHeaderHeight + (headingHeight - viewportHeight) / 2;
  const initialScroll = nextScroll(scroller, signal);
  scroller.scrollTo({ top: centeredPosition, behavior: 'instant' });
  expect(await initialScroll).toEqual({ top: centeredPosition, trusted: true });

  const landingScroll = nextScroll(scroller, signal);
  const outcome = Promise.withResolvers<LandingOutcome>();
  const landing = startLanding({
    documentPath,
    container: scroller,
    placement: 'center',
    intent: 'toggle',
    grade: 'exact',
    landedMode: 'wysiwyg',
    measureTarget: () => {
      const rect = heading.getBoundingClientRect();
      return {
        top: rect.top - scroller.getBoundingClientRect().top + scroller.scrollTop,
        height: rect.height,
      };
    },
    readyToSettle: () => {
      title.style.height = `${compactHeaderHeight}px`;
      return true;
    },
    onOutcome: outcome.resolve,
  });
  onTestFinished(() => landing.cancel('superseded'));
  expect(await outcome.promise).toEqual({ status: 'landed', delta: 0 });
  expect(await landingScroll).toEqual({ top: 0, trusted: true });

  rerender(pane(false, grownHeaderHeight));
  rerender(pane(true, grownHeaderHeight));
  expect(scroller.scrollTop, 'revealed pane after landing and header growth').toBe(
    grownHeaderHeight - compactHeaderHeight,
  );
});

test('restores the rich-text reading position after a source-mode reveal lands at the top', async ({
  onTestFinished,
  signal,
}) => {
  const documentPath = `cross-mode-position-${crypto.randomUUID()}.md`;
  onTestFinished(() => forgetDocScrollState(documentPath));
  const bodyAnchorRef = createRef<HTMLDivElement>();
  const viewportHeight = 200;
  const initialHeaderHeight = 40;
  const grownHeaderHeight = 120;
  const richTextHeight = 800;
  const sourceRunway = 2;
  const sourceHeight = viewportHeight - initialHeaderHeight + sourceRunway;
  const readingOffset = 60;
  const readingPosition = initialHeaderHeight + readingOffset;
  const pane = (
    presented: boolean,
    mode: EditorModeValue,
    headerHeight: number,
    height: number,
  ) => (
    <div style={{ height: viewportHeight, visibility: presented ? 'visible' : 'hidden' }}>
      <ScrollPreservingContainer
        isActive={presented}
        documentPath={documentPath}
        mode={mode}
        bodyAnchorRef={bodyAnchorRef}
      >
        <div style={{ height: headerHeight }}>Document title</div>
        <div ref={bodyAnchorRef} aria-hidden {...{ [BODY_ANCHOR_ATTR]: '' }} />
        <div style={{ height }}>Document body</div>
      </ScrollPreservingContainer>
    </div>
  );

  const { getByTestId, rerender } = render(
    pane(true, 'wysiwyg', initialHeaderHeight, richTextHeight),
  );
  const scroller = getByTestId('editor-scroll-container');
  const readingScroll = nextScroll(scroller, signal);
  scroller.scrollTo({ top: readingPosition, behavior: 'instant' });
  expect(await readingScroll).toEqual({ top: readingPosition, trusted: true });

  const clampedScroll = nextScroll(scroller, signal);
  rerender(pane(false, 'source', initialHeaderHeight, sourceHeight));
  expect(scroller.scrollHeight - scroller.clientHeight).toBe(sourceRunway);
  expect(await clampedScroll).toEqual({ top: sourceRunway, trusted: true });
  expect(getDocScrollState(documentPath)).toMatchObject({ mode: 'wysiwyg' });

  const revealScroll = nextScroll(scroller, signal);
  rerender(pane(true, 'source', initialHeaderHeight, sourceHeight));
  expect(await revealScroll).toEqual({ top: 0, trusted: true });

  rerender(pane(false, 'wysiwyg', grownHeaderHeight, richTextHeight));
  rerender(pane(true, 'wysiwyg', grownHeaderHeight, richTextHeight));
  expect(scroller.scrollTop, 'rich-text pane after returning from source mode').toBe(
    grownHeaderHeight + readingOffset,
  );
});
