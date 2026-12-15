/**
 * None supports "wrap N consecutive sibling nodes in a shared parent without touching schema."
 * Slate-based editors like Plate use a structural-node chunking model; PM forbids that without a
 * schema change (precedent #schema-is-add-only add-only).
 */

import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { type EditorState, Plugin, PluginKey } from '@tiptap/pm/state';
import { ReplaceStep } from '@tiptap/pm/transform';
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view';
import { mark } from '@/lib/perf';

export const chunkWrapperDecorationKey = new PluginKey('chunkWrapperDecoration');

export const OK_CHUNK_WRAPPER_CLASS = 'ok-chunk-wrapper';

const CHUNK_WRAPPER_ATTRS = { class: OK_CHUNK_WRAPPER_CLASS };

const SELECTION_BLOCK_ATTRS = { ...CHUNK_WRAPPER_ATTRS, 'data-ok-selection-block': '' };

const FRESH_BLOCK_ATTRS = { ...CHUNK_WRAPPER_ATTRS, 'data-ok-fresh-block': '' };

const MAX_FRESH_BLOCKS = 20;
const FRESH_RELEASE_FALLBACK_MS = 200;

let firstEmitFired = false;

export function __resetFirstEmitForTesting(): void {
  firstEmitFired = false;
}

function supportsContentVisibilityAuto(): boolean {
  if (typeof globalThis.CSS === 'undefined' || typeof globalThis.CSS.supports !== 'function') {
    return true;
  }
  return globalThis.CSS.supports('content-visibility', 'auto');
}

const cvAutoSupported = supportsContentVisibilityAuto();

interface BlockFootprint {
  node: ProseMirrorNode;
}

interface BlockReservation {
  node: ProseMirrorNode;
  height: number;
}

interface ChunkWrapperState {
  decorations: DecorationSet;
  reservations: ReadonlyMap<number, BlockReservation>;
  freshBlocks: ReadonlySet<number>;
}

interface ChunkWrapperMeta {
  releaseFresh?: boolean;
}

interface ObservedEditorView extends EditorView {
  domObserver: {
    stopped(write: () => void): void;
  };
}

interface TopLevelEntry {
  node: ProseMirrorNode;
  pos: number;
}

function topLevelEntries(doc: ProseMirrorNode): TopLevelEntry[] {
  const entries: TopLevelEntry[] = [];
  doc.forEach((node, pos) => {
    entries.push({ node, pos });
  });
  return entries;
}

function uniqueBlockPositions(doc: ProseMirrorNode): Map<ProseMirrorNode, number | null> {
  const positions = new Map<ProseMirrorNode, number | null>();
  doc.forEach((node, pos) => {
    positions.set(node, positions.has(node) ? null : pos);
  });
  return positions;
}

function isChunkedBlock(node: ProseMirrorNode): boolean {
  return !node.isInline && node.type.name !== 'jsxComponent';
}

function findFreshBlockPositions(
  oldDoc: ProseMirrorNode,
  newDoc: ProseMirrorNode,
  previousFresh: ReadonlySet<number>,
  view: EditorView | null,
  oldState: EditorState,
): Set<number> {
  const oldEntries = topLevelEntries(oldDoc);
  const newEntries = topLevelEntries(newDoc);

  let prefix = 0;
  const minLength = Math.min(oldEntries.length, newEntries.length);
  while (prefix < minLength) {
    const oldEntry = oldEntries[prefix];
    const newEntry = newEntries[prefix];
    if (!oldEntry || !newEntry || !oldEntry.node.eq(newEntry.node)) break;
    prefix += 1;
  }

  let oldEnd = oldEntries.length;
  let newEnd = newEntries.length;
  while (oldEnd > prefix && newEnd > prefix) {
    const oldEntry = oldEntries[oldEnd - 1];
    const newEntry = newEntries[newEnd - 1];
    if (!oldEntry || !newEntry || !oldEntry.node.eq(newEntry.node)) break;
    oldEnd -= 1;
    newEnd -= 1;
  }

  const oldSpan = oldEnd - prefix;
  const newSpan = newEnd - prefix;
  const fresh = new Set<number>();

  if (newSpan === 0 || newSpan > MAX_FRESH_BLOCKS) {
    return fresh;
  }

  if (oldSpan === 1 && newSpan === 1) {
    const oldEntry = oldEntries[prefix];
    const newEntry = newEntries[prefix];
    if (
      oldEntry &&
      newEntry &&
      oldEntry.node.type === newEntry.node.type &&
      !previousFresh.has(oldEntry.pos)
    ) {
      const oldDom = view && view.state === oldState ? view.nodeDOM(oldEntry.pos) : null;
      const isVisibleTransitioningBlock =
        oldDom !== null &&
        typeof HTMLElement !== 'undefined' &&
        oldDom instanceof HTMLElement &&
        !oldDom.classList.contains('node-codeBlock') &&
        getComputedStyle(oldDom).contentVisibility === 'visible';
      if (!isVisibleTransitioningBlock) {
        return fresh;
      }
    }
  }

  for (let i = prefix; i < newEnd; i++) {
    const entry = newEntries[i];
    if (entry && isChunkedBlock(entry.node)) fresh.add(entry.pos);
  }
  return fresh;
}

function sameFreshBlocks(previous: ReadonlySet<number>, next: ReadonlySet<number>): boolean {
  if (previous.size !== next.size) return false;
  for (const position of previous) {
    if (!next.has(position)) return false;
  }
  return true;
}

function createChunkDecorations(
  state: EditorState,
  freshBlocks: ReadonlySet<number>,
): DecorationSet {
  const selectionStartIndex = state.selection.$from.index(0);
  const selectionEndIndex = state.selection.$to.index(0);
  const decos: Decoration[] = [];
  state.doc.forEach((node, pos, index) => {
    if (!isChunkedBlock(node)) return;
    const holdsSelection = index === selectionStartIndex || index === selectionEndIndex;
    const attrs = holdsSelection
      ? SELECTION_BLOCK_ATTRS
      : freshBlocks.has(pos)
        ? FRESH_BLOCK_ATTRS
        : CHUNK_WRAPPER_ATTRS;
    const to = pos + node.nodeSize;
    const footprint: BlockFootprint = { node };
    decos.push(Decoration.node(pos, to, attrs, footprint));
  });
  return DecorationSet.create(state.doc, decos);
}

export function chunkWrapperDecorationPlugin(): Plugin {
  if (!cvAutoSupported) {
    return new Plugin({ key: chunkWrapperDecorationKey });
  }
  let mountedView: EditorView | null = null;
  const plugin = new Plugin<ChunkWrapperState>({
    key: chunkWrapperDecorationKey,
    state: {
      init(_, state) {
        const empty = new Set<number>();
        return {
          decorations: createChunkDecorations(state, empty),
          reservations: new Map(),
          freshBlocks: empty,
        };
      },
      apply(tr, previous, oldState, newState) {
        const meta = tr.getMeta(chunkWrapperDecorationKey) as ChunkWrapperMeta | undefined;
        const reservations = new Map<number, BlockReservation>();
        const step = tr.steps[0];
        const oldSelection = oldState.selection;
        const selection = newState.selection;
        if (
          tr.steps.length === 1 &&
          step instanceof ReplaceStep &&
          step.slice.openStart === 0 &&
          step.slice.openEnd === 0 &&
          step.slice.content.content.every((child) => child.isText) &&
          oldSelection.$from.depth === 1 &&
          oldSelection.$from.sameParent(oldSelection.$to) &&
          oldSelection.$from.parent.isTextblock &&
          isChunkedBlock(oldSelection.$from.parent) &&
          step.from >= oldSelection.$from.start() &&
          step.to <= oldSelection.$from.end() &&
          selection.$from.depth === 1 &&
          selection.$from.sameParent(selection.$to) &&
          selection.$from.before() === oldSelection.$from.before() &&
          !oldSelection.$from.parent.eq(selection.$from.parent) &&
          previous.freshBlocks.size === 0
        ) {
          const from = selection.$from.before();
          const node = selection.$from.parent;
          const mapped = previous.decorations.map(tr.mapping, tr.doc);
          const decorations = mapped
            .remove(mapped.find(from + 1, from + 1))
            .add(tr.doc, [
              Decoration.node(from, from + node.nodeSize, SELECTION_BLOCK_ATTRS, { node }),
            ]);
          for (const [pos, reservation] of previous.reservations) {
            if (pos === from) continue;
            reservations.set(tr.mapping.map(pos), reservation);
          }
          return { decorations, reservations, freshBlocks: previous.freshBlocks };
        }
        let oldPositions: ReturnType<typeof uniqueBlockPositions> | undefined;
        let newPositions: ReturnType<typeof uniqueBlockPositions> | undefined;
        const survivingBlock = (
          node: ProseMirrorNode,
          from: number,
        ): { node: ProseMirrorNode; from: number } | undefined => {
          const mappedFrom = tr.mapping.mapResult(from, 1);
          if (!mappedFrom.deleted) {
            const mappedNode = newState.doc.nodeAt(mappedFrom.pos);
            if (mappedNode?.eq(node)) return { node: mappedNode, from: mappedFrom.pos };
          }
          oldPositions ??= uniqueBlockPositions(oldState.doc);
          if (oldPositions.get(node) !== from) return undefined;
          newPositions ??= uniqueBlockPositions(newState.doc);
          const position = newPositions.get(node);
          return position === null || position === undefined ? undefined : { node, from: position };
        };
        for (const [from, reservation] of previous.reservations) {
          const survivor = survivingBlock(reservation.node, from);
          if (survivor === undefined) continue;
          reservations.set(survivor.from, {
            node: survivor.node,
            height: reservation.height,
          });
        }
        const view = mountedView;
        if (view && view.state === oldState && typeof view.dom.checkVisibility === 'function') {
          const pinnedBlocks = view.dom.querySelectorAll<HTMLElement>(
            `:scope > .${OK_CHUNK_WRAPPER_CLASS}[data-ok-selection-block], :scope > .${OK_CHUNK_WRAPPER_CLASS}[data-ok-fresh-block]`,
          );
          for (const block of pinnedBlocks) {
            if (block.classList.contains('node-codeBlock')) continue;
            const position = view.posAtDOM(block, 0);
            const decoration = previous.decorations
              .find(position, position)
              .find((candidate) => view.nodeDOM(candidate.from) === block);
            if (decoration === undefined) continue;
            const footprint = decoration.spec as BlockFootprint;
            const survivor = survivingBlock(footprint.node, decoration.from);
            if (survivor === undefined) continue;
            if (!block.checkVisibility({ contentVisibilityAuto: true })) continue;
            const style = getComputedStyle(block);
            if (style.contentVisibility !== 'visible') continue;
            let height = Number.parseFloat(style.height);
            if (style.boxSizing === 'border-box') {
              height = Math.max(
                0,
                height -
                  Number.parseFloat(style.paddingTop) -
                  Number.parseFloat(style.paddingBottom) -
                  Number.parseFloat(style.borderTopWidth) -
                  Number.parseFloat(style.borderBottomWidth),
              );
            }
            if (!Number.isFinite(height)) continue;
            reservations.set(survivor.from, {
              node: survivor.node,
              height,
            });
          }
        }

        const freshBlocks = new Set<number>();
        const documentHidden =
          typeof document !== 'undefined' && document.visibilityState === 'hidden';
        if (!meta?.releaseFresh && !documentHidden) {
          for (const from of previous.freshBlocks) {
            const oldNode = oldState.doc.nodeAt(from);
            if (!oldNode) continue;
            const survivor = survivingBlock(oldNode, from);
            if (survivor !== undefined) freshBlocks.add(survivor.from);
          }
          if (tr.docChanged) {
            for (const pos of findFreshBlockPositions(
              oldState.doc,
              newState.doc,
              previous.freshBlocks,
              view,
              oldState,
            )) {
              freshBlocks.delete(pos);
              freshBlocks.add(pos);
            }
          }
          while (freshBlocks.size > MAX_FRESH_BLOCKS) {
            const oldest = freshBlocks.values().next().value;
            if (oldest === undefined) break;
            freshBlocks.delete(oldest);
          }
        }
        const selectionStartPos =
          newState.selection.$from.depth >= 1 ? newState.selection.$from.before(1) : -1;
        const selectionEndPos =
          newState.selection.$to.depth >= 1 ? newState.selection.$to.before(1) : -1;
        freshBlocks.delete(selectionStartPos);
        freshBlocks.delete(selectionEndPos);

        const reuseDecorations =
          oldState.doc === newState.doc &&
          oldState.selection.$from.index(0) === newState.selection.$from.index(0) &&
          oldState.selection.$to.index(0) === newState.selection.$to.index(0) &&
          sameFreshBlocks(previous.freshBlocks, freshBlocks);
        return {
          decorations: reuseDecorations
            ? previous.decorations
            : createChunkDecorations(newState, freshBlocks),
          reservations,
          freshBlocks,
        };
      },
    },
    view(view) {
      mountedView = view;
      let publishedBlocks = new Set<HTMLElement>();
      let releaseFrame: number | null = null;
      let releaseTimer: ReturnType<typeof setTimeout> | null = null;
      const clearReleaseSchedules = () => {
        if (releaseFrame !== null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(releaseFrame);
        }
        releaseFrame = null;
        if (releaseTimer !== null) {
          clearTimeout(releaseTimer);
          releaseTimer = null;
        }
      };
      const dispatchRelease = (targetView: EditorView) => {
        clearReleaseSchedules();
        if (targetView.isDestroyed) return;
        const current = plugin.getState(targetView.state);
        if (!current || current.freshBlocks.size === 0) return;
        targetView.dispatch(
          targetView.state.tr
            .setMeta(chunkWrapperDecorationKey, { releaseFresh: true })
            .setMeta('addToHistory', false),
        );
      };
      const scheduleRelease = (targetView: EditorView) => {
        if (releaseFrame === null && typeof requestAnimationFrame === 'function') {
          releaseFrame = requestAnimationFrame(() => dispatchRelease(targetView));
        }
        if (releaseTimer === null) {
          releaseTimer = setTimeout(() => dispatchRelease(targetView), FRESH_RELEASE_FALLBACK_MS);
        }
      };
      const publish = (view: EditorView) => {
        const state = plugin.getState(view.state);
        if (state === undefined) return;
        const nextBlocks = new Set<HTMLElement>();
        const writes: Array<{ block: HTMLElement; height: string }> = [];
        for (const [from, reservation] of state.reservations) {
          const position = view.state.doc.resolve(from);
          if (
            position.depth !== 0 ||
            position.nodeAfter !== reservation.node ||
            !isChunkedBlock(reservation.node)
          )
            continue;
          const block = view.nodeDOM(from);
          if (!(block instanceof HTMLElement)) continue;
          nextBlocks.add(block);
          const height = `${reservation.height}px`;
          if (block.style.getPropertyValue('--ok-cv-h') !== height) {
            writes.push({ block, height });
          }
        }
        for (const block of publishedBlocks) {
          if (!nextBlocks.has(block) && block.style.getPropertyValue('--ok-cv-h') !== '') {
            writes.push({ block, height: '' });
          }
        }
        if (writes.length > 0) {
          (view as ObservedEditorView).domObserver.stopped(() => {
            for (const { block, height } of writes) {
              if (height === '') block.style.removeProperty('--ok-cv-h');
              else block.style.setProperty('--ok-cv-h', height);
            }
          });
        }
        publishedBlocks = nextBlocks;
        if (state.freshBlocks.size > 0) {
          scheduleRelease(view);
        }
      };
      publish(view);
      return {
        update: publish,
        destroy() {
          clearReleaseSchedules();
          mountedView = null;
          publishedBlocks.clear();
        },
      };
    },
    props: {
      decorations(state) {
        const decorations = this.getState(state)?.decorations;
        if (decorations === DecorationSet.empty) return null;
        if (!firstEmitFired && decorations) {
          const chunkCount = decorations.find().length;
          firstEmitFired = true;
          mark(
            'ok/render/cv-auto-skip',
            { chunkCount },
            { startTime: performance.now(), duration: 0 },
          );
        }
        return decorations;
      },
    },
  });
  return plugin;
}
