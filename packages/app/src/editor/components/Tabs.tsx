/**
 * PM children stay live (Precedent #no-hidden-content) — they're just not painted. ── Strip rendering & index
 * space ──────────────────────────────────────────── The strip needs each Tab's `label` and a
 * stable `id` (for ARIA pairing).
 */

import { useLingui } from '@lingui/react/macro';
import type { Transaction } from '@tiptap/pm/state';
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { currentDocumentIndex } from '@/editor/page-list-cache';
import { currentRoute, subscribeRoute } from '@/lib/app-route';
import { anchorFromHash, documentPathFromHash } from '@/lib/doc-hash';
import { REPEAT_ANCHOR_NAV_EVENT } from '../anchor-navigation-event.ts';
import { useEditorDocumentName } from '../document-activity-context.tsx';
import { getEditorView } from '../utils/get-editor-view.ts';
import { isYSyncTransaction } from '../ysync-positions.ts';
import { InlineTextEdit } from './InlineTextEdit.tsx';
import { type JsxChildHandle, useJsxComponentHost } from './jsx-host-context.tsx';

interface TabsProps {
  id?: string;
  children?: React.ReactNode;
}

interface TabSummary {
  index: number;
  label: string;
  panelId: string | null;
}

const SLOT_SELECTOR =
  ':scope > .component-children > [data-node-view-content-react] > .react-renderer';

export function readTabSlots(root: HTMLElement): TabSummary[] {
  const renderers = Array.from(root.querySelectorAll<HTMLElement>(SLOT_SELECTOR));
  return renderers.map((r, i) => {
    const tabEl = r.querySelector<HTMLElement>('[data-tab-label]');
    const fromAttr = tabEl?.getAttribute('data-tab-label');
    const label = fromAttr?.trim() || `Tab ${i + 1}`;
    const panelId = tabEl?.getAttribute('data-tab-id') ?? null;
    return { index: i, label, panelId };
  });
}

function isTabRenderer(renderer: HTMLElement): boolean {
  return (
    renderer.querySelector(':scope > .jsx-component-wrapper[data-component-type="tab"]') !== null
  );
}

function tabOrdinalAt(root: HTMLElement, index: number): number | null {
  const renderers = Array.from(root.querySelectorAll<HTMLElement>(SLOT_SELECTOR));
  const target = renderers[index];
  if (!target || !isTabRenderer(target)) return null;
  return renderers.slice(0, index).filter(isTabRenderer).length;
}

function slotIndexOfTab(root: HTMLElement, tabOrdinal: number): number | null {
  const renderers = Array.from(root.querySelectorAll<HTMLElement>(SLOT_SELECTOR));
  let seen = 0;
  for (const [index, renderer] of renderers.entries()) {
    if (!isTabRenderer(renderer)) continue;
    if (seen === tabOrdinal) return index;
    seen++;
  }
  return null;
}

function slotsNow(root: HTMLElement, shown: TabSummary[]): TabSummary[] {
  const now = readTabSlots(root);
  const unchanged =
    now.length === shown.length &&
    now.every((slot, i) => slot.label === shown[i].label && slot.panelId === shown[i].panelId);
  return unchanged ? shown : now;
}

export function findNthTabGearButton(root: HTMLElement, index: number): HTMLButtonElement | null {
  const renderers = Array.from(root.querySelectorAll<HTMLElement>(SLOT_SELECTOR));
  const target = renderers[index];
  if (!target) return null;
  return target.querySelector<HTMLButtonElement>('[data-jsx-gear]');
}

export function Tabs({ id, children }: TabsProps) {
  const [activeIndex, setActiveIndex] = useState(0);
  const [labels, setLabels] = useState<TabSummary[]>([]);
  const [renaming, setRenaming] = useState<{ index: number; tab: JsxChildHandle } | null>(null);
  const [pillGeneration, setPillGeneration] = useState(0);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const stripRef = useRef<HTMLDivElement | null>(null);
  const prevLabelCountRef = useRef(0);
  const addedHereRef = useRef<{ count: number; index: number } | null>(null);
  const [pendingAnchor, setPendingAnchor] = useState<string | null>(null);
  const documentName = useEditorDocumentName();
  const host = useJsxComponentHost();
  const canAddTab = host?.addChild != null;
  const trackChild = host?.trackChild;
  const { t } = useLingui();

  const syncTabSlots = useEffectEvent(() => {
    const root = contentRef.current;
    if (!root) return;
    setLabels((shown) => slotsNow(root, shown));
    if (!renaming) return;
    const tabOrdinal = renaming.tab.ordinal();
    if (tabOrdinal === null) {
      if (host && stripRef.current?.contains(root.ownerDocument.activeElement)) {
        getEditorView(host.editor)?.focus();
      }
      setRenaming(null);
      return;
    }
    const index = slotIndexOfTab(root, tabOrdinal);
    if (index !== null && index !== renaming.index) {
      setRenaming({ index, tab: renaming.tab });
      setActiveIndex(index);
      setPillGeneration((generation) => generation + 1);
    }
  });

  useLayoutEffect(() => {
    syncTabSlots();
  });

  useEffect(() => {
    const root = contentRef.current;
    if (!root) return;
    const observer = new MutationObserver(() => syncTabSlots());
    observer.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-tab-label', 'data-tab-id'],
    });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!host) return;
    const { editor, getPos } = host;
    const noteTabAddedHere = ({ transaction }: { transaction: Transaction }) => {
      if (!transaction.docChanged || isYSyncTransaction(transaction)) return;
      const pos = getPos();
      if (pos === undefined) return;
      const after = transaction.doc.nodeAt(pos);
      const before = transaction.before.nodeAt(transaction.mapping.invert().map(pos));
      if (!after || !before || after.childCount <= before.childCount) return;
      let index = 0;
      while (index < before.childCount && before.child(index) === after.child(index)) index++;
      addedHereRef.current = { count: after.childCount, index };
    };
    editor.on('transaction', noteTabAddedHere);
    return () => {
      editor.off('transaction', noteTabAddedHere);
    };
  }, [host]);

  useLayoutEffect(() => {
    const previousCount = prevLabelCountRef.current;
    prevLabelCountRef.current = labels.length;
    if (labels.length <= previousCount) return;
    const addedHere = addedHereRef.current;
    addedHereRef.current = null;
    if (renaming) return;
    if (previousCount === 0) setActiveIndex(labels.length - 1);
    else if (addedHere?.count === labels.length) setActiveIndex(addedHere.index);
  }, [labels.length, renaming]);

  useLayoutEffect(() => {
    const follow = () => {
      const route = currentRoute();
      const namesThisDocument =
        documentName === null ||
        documentPathFromHash(route, currentDocumentIndex()) === documentName;
      setPendingAnchor(namesThisDocument ? anchorFromHash(route) : null);
    };
    follow();
    const unsubscribeRoute = subscribeRoute(follow);
    window.addEventListener(REPEAT_ANCHOR_NAV_EVENT, follow);
    return () => {
      unsubscribeRoute();
      window.removeEventListener(REPEAT_ANCHOR_NAV_EVENT, follow);
    };
  }, [documentName]);

  useLayoutEffect(() => {
    if (pendingAnchor === null) return;
    if (id && pendingAnchor === id) {
      setPendingAnchor(null);
      setActiveIndex(0);
      return;
    }
    const root = contentRef.current;
    if (!root) return;
    const idx = labels.findIndex((s) => s.panelId === pendingAnchor);
    if (idx < 0) return;
    setPendingAnchor(null);
    setActiveIndex(idx);
    queueMicrotask(() => {
      const el = root.ownerDocument.getElementById(pendingAnchor);
      el?.scrollIntoView({ block: 'start', behavior: 'auto' });
    });
  }, [pendingAnchor, labels, id]);

  const safeActive =
    labels.length === 0 ? 0 : Math.min(Math.max(activeIndex, 0), labels.length - 1);

  const keepEditorFocus = (e: React.MouseEvent) => {
    e.preventDefault();
    stripRef.current?.querySelector<HTMLElement>('[data-inline-text-edit]')?.blur();
  };

  const handleStripKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (labels.length === 0) return;
    let nextIndex: number | null = null;
    if (e.key === 'ArrowRight') nextIndex = (safeActive + 1) % labels.length;
    else if (e.key === 'ArrowLeft') nextIndex = (safeActive - 1 + labels.length) % labels.length;
    else if (e.key === 'Home') nextIndex = 0;
    else if (e.key === 'End') nextIndex = labels.length - 1;
    if (nextIndex === null) return;
    e.preventDefault();
    setActiveIndex(nextIndex);
    const buttons = stripRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    buttons?.[nextIndex]?.focus();
  };

  return (
    <div className="tabs" id={id}>
      <div className="tabs-strip" contentEditable={false}>
        <div
          ref={stripRef}
          role="tablist"
          aria-label={id ? `Tabs: ${id}` : 'Tabs'}
          className="tabs-tablist"
          onKeyDown={handleStripKeyDown}
        >
          {labels.map((s) => {
            const tabButtonId = s.panelId ? `${s.panelId}-tab` : undefined;
            if (renaming?.index === s.index && host) {
              const { tab } = renaming;
              return (
                <InlineTextEdit
                  key="rename"
                  editor={host.editor}
                  value={s.label}
                  ariaLabel={t`Tab label`}
                  className="tabs-strip-pill"
                  selectAll
                  onDone={() => setRenaming(null)}
                  onCommit={(next) => tab.setTextProp('label', next)}
                />
              );
            }
            return (
              <button
                key={`${pillGeneration}:${s.index}`}
                id={tabButtonId}
                type="button"
                role="tab"
                className="tabs-strip-pill"
                data-active={s.index === safeActive}
                aria-selected={s.index === safeActive}
                aria-controls={s.panelId ?? undefined}
                tabIndex={s.index === safeActive ? 0 : -1}
                onMouseDown={keepEditorFocus}
                onClick={() => {
                  if (s.index !== safeActive) {
                    setActiveIndex(s.index);
                    return;
                  }
                  const root = contentRef.current;
                  if (!root) return;
                  if (trackChild && tabOrdinalAt(root, s.index) !== null) return;
                  findNthTabGearButton(root, s.index)?.click();
                }}
                onDoubleClick={() => {
                  const root = contentRef.current;
                  const tabOrdinal = root ? tabOrdinalAt(root, s.index) : null;
                  const tab = tabOrdinal === null ? null : trackChild?.('Tab', tabOrdinal);
                  if (tab) setRenaming({ index: s.index, tab });
                }}
              >
                {s.label}
              </button>
            );
          })}
        </div>
        {canAddTab && (
          <button
            type="button"
            className="tabs-strip-add"
            aria-label={t`Add tab`}
            title={t`Add tab`}
            onMouseDown={keepEditorFocus}
            onClick={() => host?.addChild?.()}
            data-tabs-strip-add=""
          >
            +
          </button>
        )}
      </div>
      <div ref={contentRef} className="tabs-content" data-active-index={safeActive}>
        {children}
      </div>
    </div>
  );
}
