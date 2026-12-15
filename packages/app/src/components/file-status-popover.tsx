import { type ComponentProps, Fragment, useId, useLayoutEffect, useRef, useState } from 'react';
import { FileStatusCard } from '@/components/file-status-card';
import { isReportableFileStatus } from '@/components/file-status-copy';
import type { FileRowStatus } from '@/components/file-tree-status';
import { Popover, PopoverContent } from '@/components/ui/base-popover';
import { Separator } from '@/components/ui/base-separator';

interface MarkTarget {
  mark: HTMLElement;
  path: string;
}

function markTarget(event: Event) {
  const mark = event
    .composedPath()
    .find(
      (node): node is HTMLElement =>
        node instanceof HTMLElement && node.hasAttribute('data-ok-status-mark'),
    );
  const path = mark?.closest<HTMLElement>('[data-item-path]')?.dataset.itemPath;
  return mark && path ? { mark, path } : null;
}

function deepActiveElement(doc: Document) {
  let active = doc.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  return active;
}

function inHoverBridge(slot: DOMRect, box: DOMRect, event: PointerEvent) {
  const below = box.top >= slot.bottom;
  const from = below ? slot.bottom : slot.top;
  const to = below ? box.top : box.bottom;
  const fraction = (event.clientY - from) / (to - from);
  return (
    fraction >= 0 &&
    fraction <= 1 &&
    event.clientX >= slot.left + fraction * (box.left - slot.left) &&
    event.clientX <= slot.right + fraction * (box.right - slot.right)
  );
}

export function FileStatusPopover({
  rows,
  children,
  ...props
}: Pick<ComponentProps<'div'>, 'children' | 'ref' | 'className'> & {
  rows: ReadonlyMap<string, FileRowStatus>;
}) {
  const titleId = useId();
  const popup = useRef<HTMLDivElement>(null);
  const focusBeforeOpen = useRef<Element | null>(null);
  const focusInside = useRef(false);
  const markPress = useRef<number | null>(null);
  const [target, setTarget] = useState<
    (MarkTarget & { mode: 'waiting' | 'hover' | 'pinned' }) | null
  >(null);
  const row = target && rows.get(target.path);
  const states = row?.states.filter(isReportableFileStatus) ?? [];
  const hasCard = states.length > 0;

  useLayoutEffect(() => {
    if (!target) return;
    const { mark, path } = target;
    const root = mark.getRootNode();
    const close = () => setTarget(null);
    function verifyOwner() {
      if (
        !mark.isConnected ||
        mark.closest<HTMLElement>('[data-item-path]')?.dataset.itemPath !== path
      )
        close();
    }
    verifyOwner();
    const observer = new MutationObserver(verifyOwner);
    observer.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-item-path'],
    });
    root.addEventListener('scroll', close, true);
    return () => {
      observer.disconnect();
      root.removeEventListener('scroll', close, true);
    };
  }, [target]);

  useLayoutEffect(() => {
    if (!target) return;
    const { mark } = target;
    const close = () => setTarget(null);
    if (!hasCard) {
      close();
      return;
    }
    if (target.mode === 'waiting') {
      let timer: number;
      const closeOwn = () => setTarget((current) => (current === target ? null : current));
      const rest = () => {
        window.clearTimeout(timer);
        timer = window.setTimeout(() => {
          if (!mark.matches(':hover')) closeOwn();
          else
            setTarget((current) => (current === target ? { ...target, mode: 'hover' } : current));
        }, 200);
      };
      rest();
      mark.addEventListener('pointermove', rest);
      mark.addEventListener('pointerleave', closeOwn);
      return () => {
        window.clearTimeout(timer);
        mark.removeEventListener('pointermove', rest);
        mark.removeEventListener('pointerleave', closeOwn);
      };
    }
    if (target.mode === 'pinned') return;
    const leave = (event: PointerEvent) => {
      if (
        event.composedPath().includes(mark) ||
        (popup.current && event.composedPath().includes(popup.current))
      )
        return;
      const box = popup.current?.getBoundingClientRect();
      if (box && inHoverBridge(mark.getBoundingClientRect(), box, event)) return;
      close();
    };
    const doc = mark.ownerDocument;
    doc.addEventListener('pointermove', leave, true);
    doc.documentElement.addEventListener('pointerleave', close);
    return () => {
      doc.removeEventListener('pointermove', leave, true);
      doc.documentElement.removeEventListener('pointerleave', close);
    };
  }, [target, hasCard]);

  const open = target !== null && target.mode !== 'waiting';
  useLayoutEffect(() => {
    if (!open) return;
    focusBeforeOpen.current = deepActiveElement(document);
    focusInside.current = false;
    const track = (event: FocusEvent) => {
      focusInside.current = !!popup.current && event.composedPath().includes(popup.current);
    };
    document.addEventListener('focusin', track, true);
    return () => document.removeEventListener('focusin', track, true);
  }, [open]);

  function returnFocus() {
    const before = focusBeforeOpen.current;
    return focusInside.current && before instanceof HTMLElement && before.isConnected
      ? before
      : false;
  }

  function pointerTarget(event: Event) {
    if (
      !(event instanceof PointerEvent) ||
      (event.pointerType !== 'mouse' && event.pointerType !== 'pen')
    )
      return null;
    const next = markTarget(event);
    return next && rows.get(next.path)?.states.some(isReportableFileStatus) ? next : null;
  }

  return (
    <>
      <div
        {...props}
        onPointerMoveCapture={(event) => {
          if (target?.mode === 'pinned' || event.buttons) return;
          const next = pointerTarget(event.nativeEvent);
          if (next && (next.mark !== target?.mark || next.path !== target.path)) {
            setTarget({ ...next, mode: 'waiting' });
          }
        }}
        onPointerDownCapture={(event) => {
          markPress.current = null;
          if (event.button !== 0 || !pointerTarget(event.nativeEvent)) return;
          markPress.current = event.pointerId;
          event.preventDefault();
          event.stopPropagation();
        }}
        onPointerCancelCapture={() => {
          markPress.current = null;
        }}
        onClickCapture={(event) => {
          const pressedOnMark =
            event.nativeEvent instanceof PointerEvent &&
            markPress.current === event.nativeEvent.pointerId;
          markPress.current = null;
          if (event.button !== 0) return;
          const next = pointerTarget(event.nativeEvent);
          if (!next && !pressedOnMark) return;
          event.preventDefault();
          event.stopPropagation();
          if (next) setTarget({ ...next, mode: 'pinned' });
        }}
        onDoubleClickCapture={(event) => {
          if (target?.mode === 'pinned' && event.nativeEvent.composedPath().includes(target.mark)) {
            event.preventDefault();
            event.stopPropagation();
          }
        }}
      >
        {children}
      </div>
      {target && row && hasCard && (
        <Popover
          open={open}
          modal={false}
          onOpenChange={(open, details) => {
            if (
              details.reason === 'outside-press' &&
              details.event.composedPath().includes(target.mark)
            ) {
              details.cancel();
              return;
            }
            if (!open) setTarget(null);
          }}
        >
          <PopoverContent
            ref={popup}
            anchor={target.mark}
            align="end"
            aria-labelledby={titleId}
            initialFocus={false}
            finalFocus={returnFocus}
            className="subtle-scrollbar max-h-(--available-height) w-80 overflow-y-auto overscroll-contain"
          >
            {states.map((state, index) => (
              <Fragment key={state.kind}>
                {index > 0 && <Separator />}
                <FileStatusCard
                  state={state}
                  fileName={row.fileName}
                  titleId={index === 0 ? titleId : undefined}
                />
              </Fragment>
            ))}
          </PopoverContent>
        </Popover>
      )}
    </>
  );
}
