import { autoUpdate, computePosition, hide, offset, platform } from '@floating-ui/dom';
import { type EditorState, Plugin, PluginKey, type Transaction } from '@tiptap/pm/state';
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view';
import { setMeta, ySyncPluginKey } from '@tiptap/y-tiptap';
import type { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { DOCUMENT_SCROLL_HOST_SELECTOR } from './document-scrollports';
import {
  overlapOutsideAnchorHeader,
  type PinnedHeaderBand,
  pinnedHeaderBands,
} from './frozen-header-geometry';
import { readRelativePosition } from './peer-relative-position';
import { toAbsolutePosition, toRelativePosition, ySyncPositions } from './ysync-positions';

const LAYER_CLASS = 'collaboration-cursor__label-layer';
const HOVERED_CLASS = 'is-caret-hovered';
const CURSOR_STATE_FIELD = 'cursor';
const VALID_HEX_COLOR = /^#[0-9a-f]{6}$/i;

export interface RemoteCursorUser {
  name: string;
  color: string;
  principalId?: string;
}

export interface RemoteCaretElements {
  caret: HTMLElement;
  label: HTMLElement;
}

export interface CollaborationCursorOverlayOptions {
  caretBuilder: (user: RemoteCursorUser, clientId: number) => RemoteCaretElements;
  selectionBuilder: (user: RemoteCursorUser, clientId: number) => { class: string; style?: string };
}

interface RemoteCaretTarget {
  clientId: number;
  head: number;
  headAssoc: -1 | 1;
  user: RemoteCursorUser;
}

interface CollaborationCursorState {
  decorations: DecorationSet;
  carets: readonly RemoteCaretTarget[];
}

type AwarenessChange = Record<'added' | 'updated' | 'removed', readonly number[]>;

export const collaborationCursorOverlayKey = new PluginKey<CollaborationCursorState>(
  'collaborationCursorOverlay',
);

interface MountedCaret {
  caret: HTMLElement;
  label: HTMLElement;
  userKey: string;
  inTable: boolean;
  labelArea: LabelArea;
  updateLabel: () => void;
  stop: () => void;
}

interface LabelArea {
  minTop: number;
}

const physicalPlatform = { ...platform, isRTL: () => false };

function setLabelPlacement(label: HTMLElement, position: { x: number; y: number } | null): void {
  label.style.left = `${position?.x ?? 0}px`;
  label.style.top = `${position?.y ?? 0}px`;
  label.style.visibility = position ? '' : 'hidden';
}

function hideCaretAndLabel(entry: MountedCaret): void {
  entry.caret.style.left = '0px';
  entry.caret.style.top = '0px';
  entry.caret.style.visibility = 'hidden';
  setLabelPlacement(entry.label, null);
}

function positionLabel(caret: HTMLElement, label: HTMLElement, area: LabelArea): void {
  if (caret.style.visibility === 'hidden') {
    setLabelPlacement(label, null);
    return;
  }
  void computePosition(caret, label, {
    strategy: 'absolute',
    platform: physicalPlatform,
    placement: 'top-start',
    middleware: [offset({ mainAxis: 2, crossAxis: -1 }), hide()],
  })
    .then(({ x, y, middlewareData }) => {
      if (
        caret.style.visibility === 'hidden' ||
        middlewareData.hide?.referenceHidden ||
        y < area.minTop
      ) {
        setLabelPlacement(label, null);
        return;
      }
      setLabelPlacement(label, { x, y });
    })
    .catch((error: unknown) => {
      setLabelPlacement(label, null);
      console.warn('[collaboration-cursor-overlay] computePosition failed; label hidden', error);
    });
}

function normalizeCursorUser(
  raw: unknown,
  clientId: number,
  warnedInvalidColors: Set<string>,
): RemoteCursorUser {
  const record = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  const rawColor = typeof record.color === 'string' ? record.color : '#ffa500';
  if (!VALID_HEX_COLOR.test(rawColor)) {
    const key = `${clientId}:${rawColor}`;
    if (!warnedInvalidColors.has(key)) {
      warnedInvalidColors.add(key);
      console.warn('[collaboration-cursor-overlay] unsupported cursor color format', {
        clientId,
        color: rawColor,
      });
    }
  }
  const name = typeof record.name === 'string' ? record.name : `User: ${clientId}`;
  const principalId = typeof record.principalId === 'string' ? record.principalId : undefined;
  return principalId ? { name, color: rawColor, principalId } : { name, color: rawColor };
}

function userIdentityKey(user: RemoteCursorUser): string {
  return `${user.name}\0${user.color}\0${user.principalId ?? ''}`;
}

function computeCursorState(
  state: EditorState,
  awareness: Awareness,
  selectionBuilder: CollaborationCursorOverlayOptions['selectionBuilder'],
  warnedInvalidColors: Set<string>,
): CollaborationCursorState {
  const sync = ySyncPositions(state);
  if (!sync) {
    return { decorations: DecorationSet.empty, carets: [] };
  }
  const decorations: Decoration[] = [];
  const carets: RemoteCaretTarget[] = [];
  const maxSize = Math.max(state.doc.content.size - 1, 0);

  awareness.getStates().forEach((rawState, clientId) => {
    if (clientId === awareness.clientID) return;
    const aw = rawState as Record<string, unknown>;
    const cursor = aw[CURSOR_STATE_FIELD];
    if (typeof cursor !== 'object' || cursor === null) return;
    const { anchor: rawAnchor, head: rawHead } = cursor as Record<string, unknown>;
    const relAnchor = readRelativePosition(rawAnchor);
    const relHead = readRelativePosition(rawHead);
    if (!relAnchor || !relHead) return;

    let anchor = toAbsolutePosition(sync, relAnchor);
    let head = toAbsolutePosition(sync, relHead);
    if (anchor === null || head === null) return;

    anchor = Math.min(anchor, maxSize);
    head = Math.min(head, maxSize);
    const user = normalizeCursorUser(aw.user, clientId, warnedInvalidColors);
    const headAssoc = relHead.assoc < 0 ? -1 : 1;
    carets.push({ clientId, head, headAssoc, user });

    const from = Math.min(anchor, head);
    const to = Math.max(anchor, head);
    if (from < to) {
      decorations.push(
        Decoration.inline(from, to, selectionBuilder(user, clientId), {
          inclusiveStart: (from === anchor ? relAnchor : relHead).assoc < 0,
          inclusiveEnd: (to === head ? relHead : relAnchor).assoc >= 0,
        }),
      );
    }
  });

  return {
    decorations: DecorationSet.create(state.doc, decorations),
    carets,
  };
}

function isBlockContentVisibilityHidden(view: EditorView, pos: number): boolean {
  const resolved = view.state.doc.resolve(pos);
  if (resolved.depth < 1) return false;
  const blockDom = view.nodeDOM(resolved.before(1));
  return (
    blockDom instanceof HTMLElement &&
    typeof blockDom.checkVisibility === 'function' &&
    !blockDom.checkVisibility({ contentVisibilityAuto: true })
  );
}

function inspectCaretDomContext(
  view: EditorView,
  pos: number,
  coords: { left: number; top: number; bottom: number },
): { clipped: boolean; inTable: boolean } {
  const domPos = view.domAtPos(pos);
  let el: Element | null = domPos.node instanceof Element ? domPos.node : domPos.node.parentElement;
  let clipped = false;
  let inTable = false;
  while (el && el !== view.dom && view.dom.contains(el)) {
    if (el.tagName === 'TABLE') inTable = true;
    if (!clipped) {
      const style = getComputedStyle(el);
      const clipsX =
        style.overflowX === 'auto' ||
        style.overflowX === 'scroll' ||
        style.overflowX === 'hidden' ||
        style.overflowX === 'clip';
      const clipsY =
        style.overflowY === 'auto' ||
        style.overflowY === 'scroll' ||
        style.overflowY === 'hidden' ||
        style.overflowY === 'clip';
      if (clipsX || clipsY) {
        const clipRect = el.getBoundingClientRect();
        if (
          (clipsX && (coords.left < clipRect.left || coords.left > clipRect.right)) ||
          (clipsY && (coords.bottom <= clipRect.top || coords.top >= clipRect.bottom))
        ) {
          clipped = true;
        }
      }
    }
    el = el.parentElement;
  }
  return { clipped, inTable };
}

interface PinnedHeaders {
  hostTop: number;
  bands: PinnedHeaderBand[];
}

function measurePinnedHeaders(view: EditorView): PinnedHeaders | null {
  const scrollHost = view.dom.closest(DOCUMENT_SCROLL_HOST_SELECTOR);
  if (!scrollHost) return null;
  const hostTop = scrollHost.getBoundingClientRect().top;
  return { hostTop, bands: pinnedHeaderBands(view.dom, hostTop) };
}

function pinnedTableHeaderBottom(
  view: EditorView,
  pos: number,
  pinned: PinnedHeaders | null,
): number | null {
  if (!pinned || pinned.bands.length === 0) return null;
  const overlap = overlapOutsideAnchorHeader(pinned.bands, () => view.domAtPos(pos).node);
  return overlap > 0 ? pinned.hostTop + overlap : null;
}

function mountCaretEntry(
  layer: HTMLElement,
  elements: RemoteCaretElements,
  userKey: string,
): MountedCaret {
  const { caret, label } = elements;
  layer.append(caret, label);
  const onEnter = () => label.classList.add(HOVERED_CLASS);
  const onLeave = () => label.classList.remove(HOVERED_CLASS);
  caret.addEventListener('pointerenter', onEnter);
  caret.addEventListener('pointerleave', onLeave);
  const labelArea: LabelArea = { minTop: Number.NEGATIVE_INFINITY };
  const updateLabel = () => positionLabel(caret, label, labelArea);
  const stopAutoUpdate = autoUpdate(caret, label, updateLabel);
  return {
    caret,
    label,
    userKey,
    inTable: false,
    labelArea,
    updateLabel,
    stop: () => {
      stopAutoUpdate();
      caret.removeEventListener('pointerenter', onEnter);
      caret.removeEventListener('pointerleave', onLeave);
      caret.remove();
      label.remove();
    },
  };
}

class CollaborationCursorOverlayView {
  private readonly view: EditorView;
  private readonly awareness: Awareness;
  private readonly caretBuilder: CollaborationCursorOverlayOptions['caretBuilder'];
  private readonly layer: HTMLDivElement;
  private readonly mounted = new Map<number, MountedCaret>();
  private readonly resizeObserver: ResizeObserver | null;
  private readonly onAwarenessChange: (change: AwarenessChange) => void;
  private readonly onFocusChange: () => void;
  private readonly onLayoutChange: () => void;
  private readonly onAncestorScroll: (event: Event) => void;
  private scrollRafOuterId: number | null = null;
  private scrollRafInnerId: number | null = null;
  private publishedCursor: { anchor: Y.RelativePosition; head: Y.RelativePosition } | null = null;
  private destroyed = false;

  constructor(
    view: EditorView,
    awareness: Awareness,
    caretBuilder: CollaborationCursorOverlayOptions['caretBuilder'],
  ) {
    this.view = view;
    this.awareness = awareness;
    this.caretBuilder = caretBuilder;

    this.layer = document.createElement('div');
    this.layer.className = LAYER_CLASS;
    this.layer.setAttribute('aria-hidden', 'true');

    const isPeer = (id: number) => id !== awareness.clientID;
    this.onAwarenessChange = ({ added, updated, removed }) => {
      if (this.destroyed || this.view.isDestroyed) return;
      if (
        added.includes(awareness.clientID) ||
        (updated.includes(awareness.clientID) &&
          awareness.getLocalState()?.[CURSOR_STATE_FIELD] !== this.publishedCursor)
      ) {
        this.publishLocalCursor();
      }
      if (added.some(isPeer) || updated.some(isPeer) || removed.some(isPeer)) {
        setMeta(this.view, collaborationCursorOverlayKey, { awarenessUpdated: true });
      }
    };
    this.onFocusChange = () => this.publishLocalCursor();
    this.onLayoutChange = () => this.reconcileOverlay();
    this.onAncestorScroll = (event: Event) => {
      if (this.destroyed || this.mounted.size === 0) return;
      let anyInTable = false;
      for (const entry of this.mounted.values()) {
        if (entry.inTable) {
          anyInTable = true;
          break;
        }
      }
      if (!anyInTable) return;
      const target = event.target;
      if (target !== document && !(target instanceof Element && target.contains(this.view.dom))) {
        return;
      }
      this.reconcileOverlay();
      this.schedulePostScrollReconcile();
    };

    this.resizeObserver =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(this.onLayoutChange);
    this.resizeObserver?.observe(view.dom);

    this.awareness.on('change', this.onAwarenessChange);
    view.dom.addEventListener('focusin', this.onFocusChange);
    view.dom.addEventListener('focusout', this.onFocusChange);
    view.dom.addEventListener('scroll', this.onLayoutChange, { capture: true, passive: true });
    view.dom.addEventListener('contentvisibilityautostatechange', this.onLayoutChange, {
      capture: true,
    });
    document.addEventListener('scroll', this.onAncestorScroll, { capture: true, passive: true });
    window.addEventListener('resize', this.onLayoutChange, { passive: true });
    void document.fonts?.ready.then(() => {
      if (!this.destroyed) this.reconcileOverlay();
    });

    this.reconcileOverlay();
  }

  update(): void {
    this.publishLocalCursor();
    this.reconcileOverlay();
  }

  destroy(): void {
    this.destroyed = true;
    this.cancelPostScrollReconcile();
    this.resizeObserver?.disconnect();
    this.awareness.off('change', this.onAwarenessChange);
    this.view.dom.removeEventListener('focusin', this.onFocusChange);
    this.view.dom.removeEventListener('focusout', this.onFocusChange);
    this.view.dom.removeEventListener('scroll', this.onLayoutChange, { capture: true });
    this.view.dom.removeEventListener('contentvisibilityautostatechange', this.onLayoutChange, {
      capture: true,
    });
    document.removeEventListener('scroll', this.onAncestorScroll, { capture: true });
    window.removeEventListener('resize', this.onLayoutChange);
    this.awareness.setLocalStateField(CURSOR_STATE_FIELD, null);
    for (const entry of this.mounted.values()) entry.stop();
    this.mounted.clear();
    this.layer.remove();
  }

  private cancelPostScrollReconcile(): void {
    if (this.scrollRafOuterId !== null) {
      cancelAnimationFrame(this.scrollRafOuterId);
      this.scrollRafOuterId = null;
    }
    if (this.scrollRafInnerId !== null) {
      cancelAnimationFrame(this.scrollRafInnerId);
      this.scrollRafInnerId = null;
    }
  }

  private schedulePostScrollReconcile(): void {
    this.cancelPostScrollReconcile();
    this.scrollRafOuterId = requestAnimationFrame(() => {
      this.scrollRafOuterId = null;
      this.scrollRafInnerId = requestAnimationFrame(() => {
        this.scrollRafInnerId = null;
        if (!this.destroyed) this.reconcileOverlay();
      });
    });
  }

  private placeLayerBesideDocument(): void {
    const parent = this.view.dom.parentElement;
    if (parent && this.layer.parentElement !== parent) parent.append(this.layer);
  }

  private publishLocalCursor(): void {
    const local = this.awareness.getLocalState();
    if (!local) return;
    const sync = ySyncPositions(this.view.state);
    if (!sync) return;
    const previous = local[CURSOR_STATE_FIELD] as
      | { anchor?: unknown; head?: unknown }
      | null
      | undefined;
    const prevAnchor = readRelativePosition(previous?.anchor);
    if (!this.view.hasFocus()) {
      if (prevAnchor && toAbsolutePosition(sync, prevAnchor) !== null) {
        this.publishedCursor = null;
        this.awareness.setLocalStateField(CURSOR_STATE_FIELD, null);
      }
      return;
    }

    const { anchor: pmAnchor, head: pmHead } = this.view.state.selection;
    const anchor = toRelativePosition(sync, pmAnchor);
    const head = pmHead === pmAnchor ? anchor : toRelativePosition(sync, pmHead);
    const prevHead = readRelativePosition(previous?.head);
    if (
      !Y.compareRelativePositions(prevAnchor, anchor) ||
      !Y.compareRelativePositions(prevHead, head)
    ) {
      this.publishedCursor = { anchor, head };
      this.awareness.setLocalStateField(CURSOR_STATE_FIELD, this.publishedCursor);
    }
  }

  private reconcileOverlay(): void {
    if (this.destroyed || !this.view.dom.isConnected) return;
    this.placeLayerBesideDocument();
    const state = collaborationCursorOverlayKey.getState(this.view.state);
    const targets = state?.carets ?? [];
    const live = new Set<number>();
    if (targets.length > 0) {
      const layerRect = this.layer.getBoundingClientRect();
      let measured: PinnedHeaders | null | undefined;
      const pinnedHeaders = (): PinnedHeaders | null => {
        if (measured === undefined) measured = measurePinnedHeaders(this.view);
        return measured;
      };

      for (const target of targets) {
        live.add(target.clientId);
        const nextKey = userIdentityKey(target.user);
        let entry = this.mounted.get(target.clientId);
        if (entry && entry.userKey !== nextKey) {
          entry.stop();
          this.mounted.delete(target.clientId);
          entry = undefined;
        }
        if (!entry) {
          entry = mountCaretEntry(
            this.layer,
            this.caretBuilder(target.user, target.clientId),
            nextKey,
          );
          this.mounted.set(target.clientId, entry);
        }
        this.positionCaret(entry, target.head, layerRect, pinnedHeaders);
      }
    }

    for (const [clientId, entry] of this.mounted) {
      if (live.has(clientId)) continue;
      entry.stop();
      this.mounted.delete(clientId);
    }
  }

  private positionCaret(
    entry: MountedCaret,
    head: number,
    layerRect: DOMRect,
    pinnedHeaders: () => PinnedHeaders | null,
  ): void {
    if (head < 0 || head > this.view.state.doc.content.size) {
      entry.inTable = false;
      hideCaretAndLabel(entry);
      return;
    }
    if (isBlockContentVisibilityHidden(this.view, head)) {
      entry.inTable = false;
      hideCaretAndLabel(entry);
      return;
    }
    const coords = this.view.coordsAtPos(head, 1);
    if (
      !Number.isFinite(coords.left) ||
      !Number.isFinite(coords.top) ||
      !Number.isFinite(coords.bottom) ||
      coords.bottom <= coords.top
    ) {
      entry.inTable = false;
      hideCaretAndLabel(entry);
      return;
    }
    const { clipped, inTable } = inspectCaretDomContext(this.view, head, coords);
    entry.inTable = inTable;
    if (clipped) {
      hideCaretAndLabel(entry);
      return;
    }
    const headerBottom = inTable ? pinnedTableHeaderBottom(this.view, head, pinnedHeaders()) : null;
    if (headerBottom !== null && coords.top < headerBottom) {
      hideCaretAndLabel(entry);
      return;
    }
    entry.labelArea.minTop =
      headerBottom === null ? Number.NEGATIVE_INFINITY : headerBottom - layerRect.top;
    entry.caret.style.left = `${coords.left - layerRect.left}px`;
    entry.caret.style.top = `${coords.top - layerRect.top}px`;
    entry.caret.style.height = `${coords.bottom - coords.top}px`;
    entry.caret.style.visibility = '';
    entry.updateLabel();
  }
}

export function collaborationCursorOverlayPlugin(
  awareness: Awareness,
  { caretBuilder, selectionBuilder }: CollaborationCursorOverlayOptions,
): Plugin<CollaborationCursorState> {
  const warnedInvalidColors = new Set<string>();
  return new Plugin<CollaborationCursorState>({
    key: collaborationCursorOverlayKey,
    state: {
      init(_, state) {
        return computeCursorState(state, awareness, selectionBuilder, warnedInvalidColors);
      },
      apply(tr: Transaction, prevState, _oldState, newState) {
        const ystate = ySyncPluginKey.getState(newState) as
          | { isChangeOrigin?: boolean }
          | undefined;
        const overlayMeta = tr.getMeta(collaborationCursorOverlayKey) as
          | { awarenessUpdated?: boolean }
          | undefined;
        if (ystate?.isChangeOrigin || overlayMeta?.awarenessUpdated) {
          return computeCursorState(newState, awareness, selectionBuilder, warnedInvalidColors);
        }
        if (!tr.docChanged || prevState.carets.length === 0) return prevState;
        const maxSize = Math.max(newState.doc.content.size - 1, 0);
        return {
          decorations: prevState.decorations.map(tr.mapping, tr.doc),
          carets: prevState.carets.map((caret) => ({
            ...caret,
            head: Math.min(Math.max(tr.mapping.map(caret.head, caret.headAssoc), 0), maxSize),
          })),
        };
      },
    },
    props: {
      decorations(state) {
        return collaborationCursorOverlayKey.getState(state)?.decorations ?? DecorationSet.empty;
      },
    },
    view(view) {
      return new CollaborationCursorOverlayView(view, awareness, caretBuilder);
    },
  });
}
