import { Toast } from '@base-ui/react/toast';
import type { TextDirection } from '@inkeep/openknowledge-core/i18n/direction';
import { useLingui } from '@lingui/react/macro';
import { ChevronDown, ChevronUp, XIcon } from 'lucide-react';
import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState } from 'react';
import {
  NoticeActions,
  NoticeCard,
  NoticeDescription,
  NoticeFocusAfterRemoval,
  NoticeIcon,
  NoticeTitle,
} from '@/components/notice-card';
import { NoticeMessage } from '@/components/notice-message';
import { attachToastHost, completeNotice, isNoticeActive, type PresentedNotice } from '@/lib/toast';
import { useDocumentDirection } from '@/lib/use-document-direction';
import { cn } from '@/lib/utils';
import { Button } from './base-button';
import { publishToastRoom, TOAST_VIEWPORT_UNDER_DIALOG_CLASSES } from './toast-room';

const READABLE_AT_REST = 3;
const MAX_TIMEOUT_MS = 2_147_483_647;

function NoticeDeadline({ notice, paused }: { notice: PresentedNotice; paused: boolean }) {
  const remaining = useRef(notice.duration);
  useLayoutEffect(() => {
    remaining.current = notice.duration;
  }, [notice]);
  useLayoutEffect(() => {
    if (paused) return;
    const expiresAt = performance.now() + remaining.current;
    let timer: number;
    const arm = (ms: number) => {
      timer = window.setTimeout(
        ms > MAX_TIMEOUT_MS
          ? () => arm(expiresAt - performance.now())
          : () => completeNotice(notice, 'expiry'),
        Math.min(MAX_TIMEOUT_MS, Math.ceil(ms)),
      );
    };
    arm(remaining.current);
    return () => {
      window.clearTimeout(timer);
      remaining.current = Math.max(0, expiresAt - performance.now());
    };
  }, [paused, notice]);
  return null;
}

function startsTextSelection({ target, pointerType, button, clientX, clientY }: PointerEvent) {
  if (pointerType !== 'mouse' || button !== 0 || !(target instanceof HTMLElement)) return false;
  if (!target.closest('[data-slot="toast-content"]')) return false;
  if (
    target.closest('button, a[href], input, select, textarea, [role="button"], [role="link"]') ||
    target.isContentEditable ||
    getComputedStyle(target).userSelect === 'none'
  ) {
    return false;
  }

  const range = target.ownerDocument.createRange();
  for (const node of target.childNodes) {
    if (!(node instanceof Text)) continue;
    range.selectNodeContents(node);
    for (const rect of range.getClientRects()) {
      if (
        clientX >= rect.left &&
        clientX < rect.right &&
        clientY >= rect.top &&
        clientY < rect.bottom
      )
        return true;
    }
  }
  return false;
}

function ToastRow({
  item,
  notice,
  paused,
  tucked,
  direction,
}: {
  item: Toast.Root.ToastObject<PresentedNotice>;
  notice: PresentedNotice;
  paused: boolean;
  tucked: boolean;
  direction: TextDirection;
}) {
  const { t } = useLingui();
  const protectedNotice =
    notice.lifetime?.kind === 'loading' || notice.lifetime?.kind === 'until-cleared';
  const icon =
    notice.leading === 'spinner' || notice.lifetime?.kind === 'loading' ? 'progress' : notice.tone;
  const indented = typeof notice.leading === 'object' && 'mascot' in notice.leading;
  const descriptionClass = indented ? 'col-span-1 col-start-2 -mt-3' : undefined;
  return (
    <Toast.Root
      toast={item}
      dir={direction}
      data-testid={notice.testId}
      inert={item.transitionStatus === 'ending'}
      tabIndex={tucked ? -1 : 0}
      data-tucked={tucked || undefined}
      aria-label={notice.quiet ? t`There was a problem` : undefined}
      aria-live={notice.quiet ? 'off' : undefined}
      swipeDirection={protectedNotice ? [] : ['left', 'right']}
      onPointerDown={(event) => {
        if (!protectedNotice && startsTextSelection(event.nativeEvent))
          event.preventBaseUIHandler();
      }}
      onTouchMoveCapture={(event) => {
        if (event.currentTarget.hasAttribute('data-swiping')) event.stopPropagation();
      }}
      onKeyDown={(event) => {
        if (protectedNotice && event.key === 'Escape') event.preventBaseUIHandler();
      }}
      render={<NoticeCard />}
      className={cn(
        'touch-pan-y touch-pinch-zoom',
        tucked ? 'pointer-events-none' : 'pointer-events-auto',
      )}
    >
      {notice.duration > 0 && item.transitionStatus !== 'ending' && (
        <NoticeDeadline notice={notice} paused={paused} />
      )}
      <Toast.Content
        data-slot="toast-content"
        className="col-span-full grid grid-cols-subgrid items-start gap-y-3"
      >
        {typeof notice.leading === 'object' ? (
          'mascot' in notice.leading ? (
            <NoticeIcon kind="mascot" busy={icon === 'progress'}>
              {notice.leading.mascot}
            </NoticeIcon>
          ) : (
            <NoticeIcon kind="avatar">{notice.leading.avatar}</NoticeIcon>
          )
        ) : notice.leading === 'none' ? null : notice.leading === 'lock' ? (
          <NoticeIcon kind="lock" />
        ) : icon && icon !== 'default' ? (
          <NoticeIcon kind={icon} />
        ) : null}
        <NoticeMessage
          copyable={notice.tone === 'error' || notice.tone === 'warning'}
          controlsInert={tucked}
          close={
            !protectedNotice &&
            !notice.quiet && (
              <Toast.Close
                render={<Button size="icon-xs" variant="ghost" />}
                aria-label={t`Close toast`}
                aria-hidden={false}
                onMouseDown={(event) => event.preventDefault()}
                className="focus-visible:outline-hidden dark:hover:bg-muted"
              >
                <XIcon aria-hidden="true" />
              </Toast.Close>
            )
          }
        >
          {notice.quiet ? (
            <NoticeTitle aria-hidden="true">{notice.title}</NoticeTitle>
          ) : (
            <Toast.Title render={<NoticeTitle />} />
          )}
          {notice.quiet ? (
            notice.description && (
              <NoticeDescription aria-hidden="true" className={descriptionClass}>
                {notice.description}
              </NoticeDescription>
            )
          ) : (
            <Toast.Description render={<NoticeDescription className={descriptionClass} />} />
          )}
        </NoticeMessage>
        {notice.actions && (
          <div className="contents" inert={tucked}>
            <NoticeActions {...notice.actions} onClose={() => completeNotice(notice, 'action')} />
          </div>
        )}
      </Toast.Content>
    </Toast.Root>
  );
}

function ToastViewport() {
  const { t } = useLingui();
  const direction = useDocumentDirection();
  const { toasts, add, close } = Toast.useToastManager<PresentedNotice>();
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  const [inactive, setInactive] = useState(true);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [disclosure, setDisclosure] = useState<'auto' | 'open' | 'closed'>('auto');
  const scrollport = useRef<HTMLDivElement>(null);
  const hasNotices = toasts.some((item) => item.transitionStatus !== 'ending');
  const hasEarlier = toasts.length > READABLE_AT_REST;
  const reading = hovered || focused;
  if (
    (disclosure === 'open' && !hasNotices) ||
    (disclosure === 'closed' && (!hasEarlier || !reading))
  ) {
    setDisclosure('auto');
  }
  const expanded = disclosure === 'open' || (disclosure === 'auto' && reading);
  const showDisclosure = hasNotices && (hasEarlier || disclosure === 'open');
  const stackId = useId();
  const paused = inactive || reading || disclosure === 'open';
  const returnFocus = useRef<HTMLElement | null>(null);
  const portaledFocus = useRef<EventTarget | null>(null);
  useLayoutEffect(() => {
    if (viewport) return publishToastRoom(viewport);
  }, [viewport]);
  useLayoutEffect(() => {
    if (!viewport) return;
    const updateWindow = () => setInactive(document.hidden || !document.hasFocus());
    const updateFocus = () => {
      const active = document.activeElement;
      const inPortal = active !== null && portaledFocus.current === active;
      if (!inPortal) portaledFocus.current = null;
      setFocused(inPortal || viewport.contains(active));
    };
    const events = new AbortController();
    const options = { signal: events.signal };
    window.addEventListener('blur', updateWindow, options);
    window.addEventListener('focus', updateWindow, options);
    document.addEventListener('visibilitychange', updateWindow, options);
    document.addEventListener('focusin', updateFocus, options);
    viewport.addEventListener(
      'focusin',
      (event) => {
        const from = event.relatedTarget;
        if (!portaledFocus.current && !(from instanceof Node && viewport.contains(from))) {
          returnFocus.current = from instanceof HTMLElement && from !== document.body ? from : null;
        }
        if (
          event.target instanceof Element &&
          !event.target.closest('[data-slot="toast-disclosure"]')
        ) {
          setDisclosure((current) => (current === 'closed' ? 'auto' : current));
        }
        updateFocus();
      },
      options,
    );
    viewport.addEventListener(
      'focusout',
      (event) => {
        setFocused(event.relatedTarget instanceof Node && viewport.contains(event.relatedTarget));
      },
      options,
    );
    updateWindow();
    updateFocus();
    return () => events.abort();
  }, [viewport]);
  useLayoutEffect(() => {
    const active = document.activeElement;
    if (focused && !viewport?.contains(active) && portaledFocus.current !== active) {
      portaledFocus.current = null;
      setFocused(false);
    }
  });
  useLayoutEffect(() => {
    if (!viewport || !hasNotices) return;
    const events = new AbortController();
    const options = { signal: events.signal, capture: true };
    let inside = false;
    const trackPointer = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return;
      let over = event.target instanceof Node && viewport.contains(event.target);
      if (!over && inside) {
        const box = viewport.getBoundingClientRect();
        over =
          event.clientX >= box.left &&
          event.clientX < box.right &&
          event.clientY >= box.top &&
          event.clientY < box.bottom;
      }
      if (inside !== over) {
        inside = over;
        setHovered(over);
      }
    };
    document.addEventListener('pointerover', trackPointer, options);
    document.addEventListener('pointermove', trackPointer, options);
    document.addEventListener(
      'pointerout',
      (event) => {
        if (!event.relatedTarget) {
          inside = false;
          setHovered(false);
        }
      },
      options,
    );
    return () => {
      events.abort();
      setHovered(false);
    };
  }, [viewport, hasNotices]);
  useLayoutEffect(() => {
    if (!expanded && scrollport.current) scrollport.current.scrollTop = 0;
  }, [expanded]);
  useEffect(() => {
    if (disclosure !== 'open' || !viewport) return;
    const release = (event: MouseEvent) => {
      if (!event.composedPath().includes(viewport) && !viewport.contains(document.activeElement))
        setDisclosure('auto');
    };
    document.addEventListener('click', release, true);
    return () => document.removeEventListener('click', release, true);
  }, [disclosure, viewport]);
  useEffect(() => {
    if (!viewport || !hasNotices) return;
    const doc = viewport.ownerDocument;
    const keepKeyboardOwner = (event: KeyboardEvent) => {
      if (event.key !== 'F6') return;
      const owners = doc.querySelectorAll(
        '[aria-modal="true"], [data-slot="alert-dialog-overlay"][data-open], [data-slot="dialog-overlay"]:is([data-open], [data-state="open"])',
      );
      if (
        viewport.contains(doc.activeElement) ||
        Array.from(owners).some((owner) => owner.checkVisibility())
      ) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    doc.addEventListener('keydown', keepKeyboardOwner);
    return () => doc.removeEventListener('keydown', keepKeyboardOwner);
  }, [viewport, hasNotices]);
  const survivingCard = () =>
    toasts.find((row) => row.data && isNoticeActive(row.data.id))?.ref?.current;
  const focusAfterRemoval = () => survivingCard() ?? returnFocus.current;
  const handleClose = useEffectEvent((onClose: (() => void) | undefined) => {
    const before = document.activeElement;
    const inTray = before instanceof HTMLElement && viewport?.contains(before);
    onClose?.();
    if (!inTray || document.activeElement !== before) return;
    const focusedRow = toasts.find((row) => row.ref?.current?.contains(before));
    const survivor = survivingCard();
    if (!survivor) {
      returnFocus.current?.focus({ preventScroll: true });
    } else if (focusedRow?.data && !isNoticeActive(focusedRow.data.id)) {
      survivor.focus({ preventScroll: true });
    } else {
      return () => {
        if (
          before.isConnected &&
          toasts.some((row) => row.ref?.current === document.activeElement)
        ) {
          before.focus({ preventScroll: true });
        }
      };
    }
  });
  useEffect(() => {
    let restore: (() => void) | undefined;
    const finishClose = () => {
      const pending = restore;
      restore = undefined;
      pending?.();
    };
    return attachToastHost({
      add: (item) =>
        add({
          ...item,
          onClose: () => {
            restore = handleClose(item.onClose);
            if (restore) queueMicrotask(finishClose);
          },
        }),
      close: (id) => {
        close(id);
        finishClose();
      },
    });
  }, [add, close]);

  return (
    <Toast.Portal data-slot="toast-portal">
      <Toast.Viewport
        ref={setViewport}
        onFocusCapture={(event) => {
          if (!event.currentTarget.contains(event.target)) portaledFocus.current = event.target;
        }}
        data-slot="toast-viewport"
        aria-label={t`Notifications`}
        className={cn(
          '@container pointer-events-none fixed right-4 bottom-4 z-60 flex max-h-[calc(100dvh-2rem)] w-[356px] max-w-[calc(100%-2rem)] flex-col-reverse',
          TOAST_VIEWPORT_UNDER_DIALOG_CLASSES,
        )}
      >
        <div
          ref={scrollport}
          id={stackId}
          data-slot="toast-stack"
          dir="ltr"
          className={cn(
            'subtle-scrollbar -mr-4 -mb-3 -ml-[100vw] flex min-h-0 flex-col-reverse overflow-x-hidden overflow-y-auto overscroll-contain pr-4 pb-3 pl-[100vw]',
            !showDisclosure && '-mt-3 pt-3',
          )}
        >
          <NoticeFocusAfterRemoval value={focusAfterRemoval}>
            {toasts.map(
              (item, index) =>
                item.data && (
                  <ToastRow
                    key={item.id}
                    item={item}
                    notice={item.data}
                    paused={paused}
                    tucked={!expanded && index >= READABLE_AT_REST}
                    direction={direction}
                  />
                ),
            )}
          </NoticeFocusAfterRemoval>
        </div>
        {showDisclosure && (
          <Button
            data-slot="toast-disclosure"
            size="xs"
            variant="outline"
            className="pointer-events-auto relative z-1 self-center rounded-full transition-colors focus-visible:outline-hidden active:not-aria-[haspopup]:translate-none"
            aria-controls={stackId}
            aria-expanded={expanded}
            onMouseDown={(event) => event.preventDefault()}
            onClick={(event) => {
              if (expanded && viewport?.contains(document.activeElement)) {
                event.currentTarget.focus({ preventScroll: true });
              }
              setDisclosure(expanded ? 'closed' : 'open');
            }}
          >
            {expanded ? (
              <ChevronDown data-icon="inline-start" />
            ) : (
              <ChevronUp data-icon="inline-start" />
            )}
            <span>{expanded ? t`Collapse notifications` : t`Show earlier notifications`}</span>
            {!expanded && (
              <span
                aria-hidden="true"
                className="absolute top-full left-1/2 w-[100cqi] -translate-x-1/2"
                style={{
                  height: `calc(var(--toast-peek) * ${toasts.length - READABLE_AT_REST})`,
                }}
              />
            )}
          </Button>
        )}
      </Toast.Viewport>
    </Toast.Portal>
  );
}

export function BaseToaster() {
  return (
    <Toast.Provider timeout={0} limit={Infinity}>
      <ToastViewport />
    </Toast.Provider>
  );
}
