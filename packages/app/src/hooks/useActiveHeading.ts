import type { HeadingEntry } from '@inkeep/openknowledge-core/utils/slug';
import { useEffectEvent, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { getEditorForDoc, subscribeEditorRegistry } from '@/editor/active-editor';
import { editorScrollContainerOf } from '@/editor/editor-cache';
import {
  getMarkdownSourceViewForDoc,
  subscribeFullPageCmViewRegistry,
} from '@/editor/full-page-cm-views';
import {
  alignOutlineRows,
  editorOutline,
  headingElement,
  sameHeadings,
} from '@/editor/outline-heading-target';
import { sourceHeadingLines } from '@/editor/source-heading-lines';
import { getEditorView } from '@/editor/utils/get-editor-view';

export interface HeldHeading {
  readonly documentPath: string;
  readonly slug: string;
}

interface Hold {
  readonly heading: HeldHeading;
  top: number | null;
  shown: boolean;
  userScrolled: boolean;
  released: boolean;
}

interface Measured {
  readonly headings: readonly HeadingEntry[];
  readonly tops: (number | null)[];
  readonly readingSurface: Element;
}

interface Reading {
  readonly documentPath: string | undefined;
  readonly slug: string;
  readonly published: readonly HeadingEntry[];
  readonly live: readonly HeadingEntry[];
}

function readingRow(tops: readonly (number | null)[]): number {
  const midY = window.innerHeight / 2;
  let scrolledPast = 0;
  for (const [index, top] of tops.entries()) {
    if (top === null) continue;
    if (top < 0) scrolledPast = index;
    else if (top < midY) return index;
  }
  return scrolledPast;
}

function isOnScreen(top: number): boolean {
  return top >= 0 && top < window.innerHeight;
}

export function useActiveHeading(
  headings: readonly HeadingEntry[],
  options: {
    isSourceMode?: boolean;
    documentPath?: string;
    held?: HeldHeading | null;
    onReveal?: (slug: string) => void;
  } = {},
): string | undefined {
  const { isSourceMode = false, documentPath, held = null } = options;
  const [activeSlug, setActiveSlug] = useState<string | undefined>();
  const lastReading = useRef<Reading | null>(null);
  const reveal = useEffectEvent((slug: string) => options.onReveal?.(slug));
  const rafRef = useRef<number | null>(null);
  const holdRef = useRef<Hold | null>(null);

  const sourceView = useSyncExternalStore(
    subscribeFullPageCmViewRegistry,
    () => (documentPath ? getMarkdownSourceViewForDoc(documentPath) : null),
    () => null,
  );
  const editor = useSyncExternalStore(
    subscribeEditorRegistry,
    () => (documentPath ? getEditorForDoc(documentPath) : null),
    () => null,
  );

  useLayoutEffect(() => {
    if (holdRef.current?.heading !== held) {
      holdRef.current =
        held === null
          ? null
          : { heading: held, top: null, shown: false, userScrolled: false, released: false };
    }
    if (headings.length === 0 || (isSourceMode ? !sourceView : !editor)) {
      lastReading.current = null;
      setActiveSlug(undefined);
      return;
    }
    const slugs = headings.map((heading) => heading.slug);
    let readingSurface: Element | null = null;
    let scrollTopAtInput: number | null = null;

    function measure(): Measured | null {
      if (isSourceMode) {
        if (!sourceView) return null;
        const lines = sourceHeadingLines(sourceView.state.doc);
        const documentTop = sourceView.documentTop;
        return {
          headings: lines,
          tops: lines.map(({ from }) => documentTop + sourceView.lineBlockAt(from).top),
          readingSurface: editorScrollContainerOf(sourceView.dom) ?? sourceView.dom,
        };
      }
      const view = editor ? getEditorView(editor) : undefined;
      if (!view) return null;
      const { rows } = editorOutline(view.state.doc);
      return {
        headings: rows,
        tops: rows.map((row) => {
          const element = headingElement(view, row);
          return element && element.getClientRects().length > 0
            ? element.getBoundingClientRect().top
            : null;
        }),
        readingSurface: editorScrollContainerOf(view.dom) ?? view.dom,
      };
    }

    function heldSlug(tops: readonly (number | null)[]): string | undefined {
      const hold = holdRef.current;
      if (!hold || hold.released) return undefined;
      const row =
        hold.heading.documentPath === documentPath ? slugs.indexOf(hold.heading.slug) : -1;
      const top = row === -1 ? null : (tops[row] ?? null);
      const movedByUser =
        hold.userScrolled && hold.top !== null && top !== null && Math.abs(top - hold.top) > 1;
      if (top === null || movedByUser || (hold.shown && !isOnScreen(top))) {
        hold.released = true;
        return undefined;
      }
      if (isOnScreen(top)) hold.shown = true;
      hold.top = top;
      return hold.heading.slug;
    }

    function compute() {
      const measured = measure();
      if (!measured) {
        setActiveSlug(undefined);
        return;
      }
      readingSurface = measured.readingSurface;
      const previous = lastReading.current;
      const movedByReader =
        scrollTopAtInput !== null && readingSurface.scrollTop !== scrollTopAtInput;
      scrollTopAtInput = null;
      let tops = measured.tops;
      if (!sameHeadings(headings, measured.headings)) {
        const hold = holdRef.current;
        const clicked =
          hold && !hold.released && hold.heading.documentPath === documentPath
            ? slugs.indexOf(hold.heading.slug)
            : -1;
        const anchor =
          clicked < 0
            ? readingRow(tops)
            : isSourceMode
              ? clicked
              : measured.headings.findIndex((row) => row.slug === slugs[clicked]);
        const alignment = alignOutlineRows(headings, measured.headings, {
          published: clicked >= 0 ? clicked : previous ? slugs.indexOf(previous.slug) : -1,
          live: anchor,
        });
        tops = alignment.map((index) => (index < 0 ? null : measured.tops[index]));
      }
      const slug = heldSlug(tops) ?? slugs[readingRow(tops)];
      lastReading.current = { documentPath, slug, published: headings, live: measured.headings };
      setActiveSlug(slug);
      if (
        !previous ||
        previous.documentPath !== documentPath ||
        (previous.slug !== slug &&
          (movedByReader ||
            (sameHeadings(previous.published, headings) &&
              sameHeadings(previous.live, measured.headings))))
      ) {
        reveal(slug);
      }
    }

    function handleScroll() {
      if (rafRef.current !== null) return;
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        compute();
      });
    }

    function noteUserScroll(event: Event) {
      const hold = holdRef.current;
      if (readingSurface !== null && event.composedPath().includes(readingSurface)) {
        scrollTopAtInput = readingSurface.scrollTop;
        if (hold) hold.userScrolled = true;
      }
    }

    document.addEventListener('scroll', handleScroll, { capture: true, passive: true });
    document.addEventListener('wheel', noteUserScroll, { capture: true, passive: true });
    document.addEventListener('touchstart', noteUserScroll, { capture: true, passive: true });
    document.addEventListener('keydown', noteUserScroll, { capture: true });
    document.addEventListener('pointerdown', noteUserScroll, { capture: true, passive: true });
    editor?.on('create', compute);
    compute();

    return () => {
      document.removeEventListener('scroll', handleScroll, { capture: true });
      document.removeEventListener('wheel', noteUserScroll, { capture: true });
      document.removeEventListener('touchstart', noteUserScroll, { capture: true });
      document.removeEventListener('keydown', noteUserScroll, { capture: true });
      document.removeEventListener('pointerdown', noteUserScroll, { capture: true });
      editor?.off('create', compute);
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [headings, isSourceMode, sourceView, editor, documentPath, held]);

  return activeSlug;
}
