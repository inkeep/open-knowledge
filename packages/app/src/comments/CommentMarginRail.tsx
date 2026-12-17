// oxlint-disable ok/no-physical-direction-utility -- pre-rule backlog — physical margin/padding/inset utilities predate the rule; drain by swapping ml/mr → ms/me, pl/pr → ps/pe, left/right → start/end, then deleting this line. See https://github.com/inkeep/open-knowledge/blob/main/lint-plugins/ok-rules/README.md#no-physical-direction-utility

import { commentThreadStatusOf, isCommentAuthor } from '@inkeep/openknowledge-core/comments-api';
import type { CommentThreadRange } from '@inkeep/openknowledge-core/extensions/comment-thread-mark';
import { plural } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import type { Editor } from '@tiptap/react';
import { ChevronDown, ChevronUp, MessageSquare } from 'lucide-react';
import { type CSSProperties, type PointerEvent, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button } from '@/components/ui/base-button';
import { useOptionalDocumentContext } from '@/editor/DocumentContext';
import { getEditorView } from '@/editor/utils/get-editor-view';
import { useEditorPaneOnScreen } from '@/lib/use-editor-pane-on-screen';
import { cn } from '@/lib/utils';
import { commentAuthorLabel, writtenByViewer } from './comment-author-label';
import { draftFromCommentMessage } from './comment-mention-draft';
import { propertyRowRect, scrollPropertyRowIntoView } from './property-row-rect';
import { useCommentsAvailable } from './provider';
import {
  clipBox,
  clippingAncestors,
  findScrollContainer,
  scrollAnchorIntoView,
  scrollportInsetTop,
} from './scroll-to-anchor';
import {
  emitOpenThread,
  pointAtThread,
  releaseThread,
  toggleThread,
  useOpenThread,
} from './thread-bus';
import { useMentionableAgents } from './use-mentionable-agents';
import { locateCommentThreadRanges } from './v1-lifecycle';
import { useCommentThreads as useV1CommentThreads } from './v1-store';

const RAIL_WIDTH = 34;
const MARKER_COLUMN_WIDTH = 28;
const MIN_SCRUB_ZONE_WIDTH = RAIL_WIDTH - MARKER_COLUMN_WIDTH;
const MAX_SCRUB_ZONE_WIDTH = 16;
const TICK_WIDTH = 6;
const POINTED_TICK_WIDTH = 10;
const PREVIEW_GAP = 8;
const ICON_H = 30;
const MARKER_SIZE = 24;
const OPEN_MARKER_CLASSES =
  'bg-primary/10 text-foreground hover:bg-primary/15 dark:hover:bg-primary/15 hover:text-foreground not-forced-colors:[&_svg]:text-primary outline-current -outline-offset-2 forced-colors:outline-solid forced-colors:outline-2 contrast-more:outline-solid contrast-more:outline-2';
const JUMP_H = 32;
const GAP = 4;
const OVERLAY_SCROLLBAR_ROOM = 16;
const MIN_BAND_HEIGHT = (JUMP_H + GAP) * 2 + ICON_H;

interface RailBox {
  top: number;
  height: number;
  left: number;
  width: number;
}

export interface RailCluster {
  id: string;
  threadIds: readonly string[];
  top: number;
}

export interface RailLayout {
  clusters: readonly RailCluster[];
  above: readonly string[];
  below: readonly string[];
  ordered: readonly { id: string; y: number }[];
}

interface RailTick {
  id: string;
  top: number;
  inView: boolean;
}

const EMPTY_LAYOUT: RailLayout = { clusters: [], above: [], below: [], ordered: [] };

export function railBand(
  rect: { top: number; height: number },
  insetTop: number,
): { top: number; height: number } {
  return { top: rect.top + insetTop, height: Math.max(0, rect.height - insetTop) };
}

export function clipBand(
  band: { top: number; height: number },
  clip: { top: number; bottom: number },
): { top: number; height: number } {
  const top = Math.max(band.top, clip.top);
  const bottom = Math.min(band.top + band.height, clip.bottom);
  return { top, height: Math.max(0, bottom - top) };
}

const MIN_PANE_WIDTH = 260;

export function railLeft(
  rect: { left: number; right: number },
  clipRight: number,
  width: number,
): number | null {
  const right = Math.min(rect.right, clipRight);
  if (right - rect.left < MIN_PANE_WIDTH) return null;
  return right - width;
}

export function railPlacement(
  pane: { left: number; right: number },
  scrollbarRoom: number,
  textRight: number,
  clipRight: number,
): { left: number; width: number; track: boolean } | null {
  const trackRight = Math.min(pane.right - scrollbarRoom, clipRight);
  const zone = Math.min(MAX_SCRUB_ZONE_WIDTH, trackRight - textRight - MARKER_COLUMN_WIDTH);
  if (zone >= MIN_SCRUB_ZONE_WIDTH) {
    const width = MARKER_COLUMN_WIDTH + zone;
    const left = railLeft({ left: pane.left, right: pane.right - scrollbarRoom }, clipRight, width);
    return left === null ? null : { left, width, track: true };
  }
  const left = railLeft({ left: pane.left, right: textRight + RAIL_WIDTH }, clipRight, RAIL_WIDTH);
  return left === null ? null : { left, width: RAIL_WIDTH, track: false };
}

function textColumnRight(dom: HTMLElement): number {
  return dom.getBoundingClientRect().right - Number.parseFloat(getComputedStyle(dom).paddingRight);
}

function horizontalClipRight(el: HTMLElement): number {
  let node: HTMLElement | null = el.parentElement;
  while (node) {
    if (getComputedStyle(node).overflowX !== 'visible') {
      return node.getBoundingClientRect().right;
    }
    node = node.parentElement;
  }
  return window.innerWidth;
}

export function layoutRail(
  targets: readonly { id: string; y: number }[],
  railTop: number,
  railHeight: number,
): RailLayout {
  const placed = new Set<string>();
  const ordered = [...targets]
    .sort((a, b) => a.y - b.y)
    .filter(({ id }) => {
      if (placed.has(id)) return false;
      placed.add(id);
      return true;
    });
  const railBottom = railTop + railHeight;
  const above = ordered
    .filter(({ y }) => y < railTop)
    .map(({ id }) => id)
    .reverse();
  const below = ordered.filter(({ y }) => y > railBottom).map(({ id }) => id);
  const minTop = railTop + (above.length > 0 ? JUMP_H + GAP : 0);
  const maxTop = railBottom - ICON_H - (below.length > 0 ? JUMP_H + GAP : 0);
  const clusters: { id: string; threadIds: string[]; top: number }[] = [];
  for (const { id, y } of ordered) {
    if (y < railTop || y > railBottom) continue;
    const top = Math.min(maxTop, Math.max(y - ICON_H / 2, minTop));
    const previous = clusters.at(-1);
    if (previous !== undefined && top < previous.top + ICON_H + GAP) {
      previous.threadIds.push(id);
    } else {
      clusters.push({ id, threadIds: [id], top });
    }
  }
  return { clusters, above, below, ordered };
}

export function railTrackOffset(
  documentY: number,
  scrollHeight: number,
  trackHeight: number,
): number {
  if (scrollHeight <= 0) return 0;
  return Math.min(1, Math.max(0, documentY / scrollHeight)) * trackHeight;
}

function V1CommentMarginRail({
  editor,
  documentPath,
  docId,
}: {
  editor: Editor;
  documentPath: string;
  docId: string;
}) {
  const { t } = useLingui();
  const snapshot = useV1CommentThreads(docId);
  const principalId = useOptionalDocumentContext()?.principal?.id ?? null;
  const agents = useMentionableAgents();
  const activeId = useOpenThread();
  const [rail, setRail] = useState<RailBox | null>(null);
  const [layout, setLayout] = useState<RailLayout>(EMPTY_LAYOUT);
  const [ticks, setTicks] = useState<readonly RailTick[] | null>(null);
  const editorPaneOnScreen = useEditorPaneOnScreen();

  useEffect(() => {
    const view = getEditorView(editor);
    if (!view) return;
    const container = findScrollContainer(view.dom);
    if (!container) return;
    const open = new Map(
      snapshot.threads
        .filter((thread) => commentThreadStatusOf(thread) === 'open')
        .map((thread) => [thread.id, thread]),
    );
    const editorRoot = view.dom.closest('.tiptap-editor');
    editorRoot?.toggleAttribute('data-comment-markers', open.size > 0);

    let frame = 0;
    const onChange = () => {
      if (frame !== 0) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        compute();
      });
    };
    const observer = new ResizeObserver(onChange);
    let clippers: HTMLElement[] = [];
    const watchClippers = (next: HTMLElement[]) => {
      if (next.length === clippers.length && next.every((node, i) => node === clippers[i])) return;
      for (const node of clippers) {
        node.removeEventListener('scroll', onChange);
        observer.unobserve(node);
      }
      for (const node of next) {
        node.addEventListener('scroll', onChange, { passive: true });
        observer.observe(node);
      }
      clippers = next;
    };

    let resolved: { doc: typeof editor.state.doc; ranges: CommentThreadRange[] } | null = null;
    const compute = () => {
      watchClippers(clippingAncestors(container));
      const { doc } = editor.state;
      if (resolved?.doc !== doc)
        resolved = { doc, ranges: locateCommentThreadRanges(doc, [...open.values()]) };
      const rect = container.getBoundingClientRect();
      const targets: { id: string; y: number }[] = [];
      for (const thread of open.values()) {
        if (thread.target.kind !== 'property') continue;
        const propertyRect = propertyRowRect(thread.target.key);
        if (propertyRect === null) continue;
        targets.push({
          id: thread.id,
          y: propertyRect.top + propertyRect.height / 2,
        });
      }
      for (const range of resolved.ranges) {
        try {
          targets.push({ id: range.threadId, y: view.coordsAtPos(range.from).top });
        } catch {}
      }
      const placement = railPlacement(
        rect,
        Math.max(container.offsetWidth - container.clientWidth, OVERLAY_SCROLLBAR_ROOM),
        textColumnRight(view.dom),
        horizontalClipRight(container),
      );
      const band = clipBand(railBand(rect, scrollportInsetTop(container)), clipBox(clippers));
      if (placement === null || band.height < MIN_BAND_HEIGHT) {
        setRail(null);
        setLayout(EMPTY_LAYOUT);
        setTicks(null);
        return;
      }
      const next = layoutRail(targets, band.top, band.height);
      setRail({ top: band.top, height: band.height, left: placement.left, width: placement.width });
      setLayout(next);
      setTicks(
        !placement.track || next.above.length + next.below.length === 0
          ? null
          : next.ordered.map(({ id, y }) => ({
              id,
              top: railTrackOffset(
                y - rect.top + container.scrollTop,
                container.scrollHeight,
                band.height,
              ),
              inView: y >= band.top && y <= band.top + band.height,
            })),
      );
    };

    compute();
    window.addEventListener('resize', onChange);
    container.addEventListener('scroll', onChange, { passive: true });
    observer.observe(container);
    observer.observe(view.dom);
    editor.on('update', onChange);
    return () => {
      if (frame !== 0) cancelAnimationFrame(frame);
      editorRoot?.removeAttribute('data-comment-markers');
      window.removeEventListener('resize', onChange);
      container.removeEventListener('scroll', onChange);
      for (const node of clippers) node.removeEventListener('scroll', onChange);
      observer.disconnect();
      editor.off('update', onChange);
    };
  }, [editor, snapshot.threads]);

  function scrollToThread(threadId: string) {
    const thread = snapshot.threads.find((candidate) => candidate.id === threadId);
    if (thread?.target.kind === 'property') {
      scrollPropertyRowIntoView(thread.target.key);
    } else {
      const [range] = thread ? locateCommentThreadRanges(editor.state.doc, [thread]) : [];
      if (range) scrollAnchorIntoView(editor, range, documentPath);
    }
  }

  function jumpTo(threadId: string) {
    toggleThread(threadId, () => {
      scrollToThread(threadId);
      emitOpenThread(threadId);
    });
  }

  function openThread(threadId: string) {
    if (threadId === activeId) scrollToThread(threadId);
    else jumpTo(threadId);
  }

  function selectCluster(threadIds: readonly string[]) {
    if (threadIds.length === 1) {
      jumpTo(threadIds[0]);
      return;
    }
    const current = activeId === null ? -1 : threadIds.indexOf(activeId);
    openThread(threadIds[(current + 1) % threadIds.length]);
  }

  function previewOf(threadId: string) {
    const first = snapshot.threads.find((thread) => thread.id === threadId)?.messages[0];
    if (first === undefined) return { author: t`Unknown`, text: '' };
    const own = principalId !== null && isCommentAuthor(first, principalId);
    return {
      author: writtenByViewer(first, principalId)
        ? t`You`
        : commentAuthorLabel(first) || t`Unknown`,
      text: draftFromCommentMessage(first, own ? agents : []).body,
    };
  }

  if (!editorPaneOnScreen || rail === null || layout.ordered.length === 0) return null;

  return createPortal(
    <div
      className="pointer-events-none fixed z-30"
      style={{ top: rail.top, height: rail.height, left: rail.left, width: rail.width }}
    >
      {layout.above.length > 0 && (
        <RailJump
          direction="up"
          count={layout.above.length}
          top={0}
          onSelect={() => openThread(layout.above[0])}
        />
      )}
      {layout.clusters.map((cluster) => (
        <RailMarker
          key={cluster.id}
          threadIds={cluster.threadIds}
          top={cluster.top - rail.top}
          open={activeId !== null && cluster.threadIds.includes(activeId)}
          label={
            cluster.threadIds.length > 1
              ? clusterLabel(cluster.threadIds.length)
              : cluster.id === activeId
                ? t`Close comment`
                : t`Open comment`
          }
          onSelect={() => selectCluster(cluster.threadIds)}
        />
      ))}
      {layout.below.length > 0 && (
        <RailJump
          direction="down"
          count={layout.below.length}
          top={rail.height - JUMP_H}
          onSelect={() => openThread(layout.below[0])}
        />
      )}
      {ticks !== null && (
        <RailScrubTrack
          width={rail.width - MARKER_COLUMN_WIDTH}
          ticks={ticks}
          previewOf={previewOf}
          onPick={openThread}
        />
      )}
    </div>,
    document.body,
  );
}

function clusterLabel(count: number): string {
  return plural(count, { one: '# comment here', other: '# comments here' });
}

function RailJump({
  direction,
  count,
  top,
  onSelect,
}: {
  direction: 'up' | 'down';
  count: number;
  top: number;
  onSelect: () => void;
}) {
  const Icon = direction === 'up' ? ChevronUp : ChevronDown;
  return (
    <Button
      type="button"
      variant="ghost"
      aria-label={
        direction === 'up'
          ? plural(count, { one: '# comment above', other: '# comments above' })
          : plural(count, { one: '# comment below', other: '# comments below' })
      }
      className={cn(
        'pointer-events-auto absolute left-0 flex h-8 w-7 flex-col items-center justify-center gap-0 rounded-full bg-muted p-0 text-2xs text-muted-foreground tabular-nums leading-none hover:bg-accent',
        direction === 'down' && 'flex-col-reverse',
      )}
      style={{ top }}
      onClick={onSelect}
    >
      <Icon className="size-3" aria-hidden="true" />
      {count}
    </Button>
  );
}

function RailMarker({
  threadIds,
  top,
  open,
  label,
  onSelect,
}: {
  threadIds: readonly string[];
  top: number;
  open: boolean;
  label: string;
  onSelect: () => void;
}) {
  const threadId = threadIds[0];
  useEffect(() => () => releaseThread('hover', threadId), [threadId]);
  return (
    <Button
      type="button"
      variant="ghost"
      aria-label={label}
      className={cn(
        'pointer-events-auto absolute size-6 rounded-md p-0 font-medium text-xs tabular-nums transition-colors',
        open && OPEN_MARKER_CLASSES,
      )}
      style={{
        top: top + (ICON_H - MARKER_SIZE) / 2,
        left: (MARKER_COLUMN_WIDTH - MARKER_SIZE) / 2,
      }}
      data-comment-thread={threadIds.join(' ')}
      onClick={onSelect}
      onPointerEnter={() => pointAtThread('hover', threadId)}
      onPointerLeave={() => releaseThread('hover', threadId)}
    >
      {threadIds.length > 1 ? threadIds.length : <MessageSquare className="size-3.5" />}
    </Button>
  );
}

function RailScrubTrack({
  width,
  ticks,
  previewOf,
  onPick,
}: {
  width: number;
  ticks: readonly RailTick[];
  previewOf: (threadId: string) => { author: string; text: string };
  onPick: (threadId: string) => void;
}) {
  const [pointed, setPointed] = useState<{ id: string; top: number } | null>(null);
  const scrubbing = useRef(false);
  const pointedId = pointed?.id ?? null;
  const pointedTickWidth = Math.min(POINTED_TICK_WIDTH, width);

  useEffect(() => {
    if (pointedId === null) return;
    pointAtThread('hover', pointedId);
    return () => releaseThread('hover', pointedId);
  }, [pointedId]);

  function nearestTick(event: PointerEvent<HTMLDivElement>) {
    const y = event.clientY - event.currentTarget.getBoundingClientRect().top;
    let nearest = ticks[0];
    for (const tick of ticks) {
      if (Math.abs(tick.top - y) < Math.abs(nearest.top - y)) nearest = tick;
    }
    return nearest;
  }

  const preview = pointed === null ? null : previewOf(pointed.id);

  return (
    <div
      aria-hidden="true"
      data-testid="comment-scrub-track"
      className="pointer-events-auto absolute inset-y-0 right-0 cursor-pointer touch-none pointer-coarse:hidden"
      style={{ width, '--scrub-tick-grow': pointedTickWidth / TICK_WIDTH } as CSSProperties}
      onPointerMove={(event) => {
        const { id, top } = nearestTick(event);
        setPointed({ id, top });
      }}
      onPointerLeave={() => {
        if (!scrubbing.current) setPointed(null);
      }}
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        scrubbing.current = true;
      }}
      onPointerUp={(event) => {
        if (!scrubbing.current) return;
        scrubbing.current = false;
        onPick(nearestTick(event).id);
      }}
      onPointerCancel={() => {
        scrubbing.current = false;
        setPointed(null);
      }}
    >
      {ticks.map((tick) => (
        <div
          key={tick.id}
          className={cn(
            'absolute right-0 h-0.5 origin-right rounded-full transition-[scale,background-color] duration-150 ease-out-strong motion-reduce:transition-[background-color]',
            pointedId !== null && 'scale-x-(--scrub-tick-grow)',
            tick.id === pointedId
              ? 'scale-y-200 bg-foreground'
              : tick.inView
                ? 'bg-info'
                : 'bg-muted-foreground/60',
          )}
          style={{ top: tick.top, width: TICK_WIDTH }}
        />
      ))}
      {pointed !== null && preview !== null && (
        <div
          className="pointer-events-none absolute w-56 -translate-y-1/2 rounded-md border bg-popover px-2.5 py-1.5 text-popover-foreground shadow-md"
          style={{ top: pointed.top, right: pointedTickWidth + PREVIEW_GAP }}
        >
          <p className="truncate font-medium text-xs">{preview.author}</p>
          <p className="line-clamp-2 text-muted-foreground text-xs">{preview.text}</p>
        </div>
      )}
    </div>
  );
}

export function CommentMarginRail(props: {
  editor: Editor;
  documentPath: string;
  docId: string | null;
}) {
  const available = useCommentsAvailable();
  if (!available || props.docId === null) return null;
  return <V1CommentMarginRail {...props} docId={props.docId} />;
}
