import { detectEmbeddedHostFromBrowser } from '@inkeep/openknowledge-core/constants/embedded-host';
import { useLingui } from '@lingui/react/macro';
import * as React from 'react';
import { createPortal } from 'react-dom';
import { SidebarProvider, SidebarRail } from '@/components/ui/base-sidebar';
import { useSidebarResize } from '@/hooks/use-sidebar-resize';
import {
  FILE_SIDEBAR_WIDTH_COOKIE,
  readFileSidebarWidth,
  readSidePanelOpen,
} from '@/lib/brain-layout';
import { matchesKeyboardShortcut } from '@/lib/keyboard-shortcuts';
import { isOverlayLayerOpen } from '@/lib/overlay-layers';
import { revealEditorBeforeActing } from '@/lib/reveal-editor';
import { LEFT_COLLAPSE_THRESHOLD, resolvePartition } from '@/lib/sidebar-partition';
import {
  applyToggleAtEveryWidth,
  openIntentAfterPartitionChange,
  readPins,
  resolveEffectiveState,
} from '@/lib/sidebar-pin-store';
import { cn } from '@/lib/utils';

export const FILE_SIDEBAR_ID = 'app-file-sidebar';
const FILE_SIDEBAR_MIN_WIDTH = '14.625rem';
const FILE_SIDEBAR_MAX_WIDTH = '32rem';
const FILE_SIDEBAR_WIDTH_COOKIE_MAX_AGE = 60 * 60 * 24 * 7;

type OpenRequestHandler = (open: boolean) => boolean | null;
type CoverSelectionHandler = (editorDocName: string | null) => void;

type FileSidebarContextValue = {
  state: 'expanded' | 'collapsed';
  open: boolean;
  setOpen: (value: React.SetStateAction<boolean>) => boolean;
  toggleSidebar: () => boolean;
  canDock: boolean;
  setCanDock: React.Dispatch<React.SetStateAction<boolean>>;
  registerOpenRequestHandler: (handler: OpenRequestHandler) => () => void;
  registerCoverSelectionHandler: (handler: CoverSelectionHandler) => () => void;
  cover: boolean;
  dismissCover: (restoreFocus?: boolean) => void;
  width: string;
  setWidth: React.Dispatch<React.SetStateAction<string>>;
  isDraggingRail: boolean;
  setIsDraggingRail: React.Dispatch<React.SetStateAction<boolean>>;
  showPushPulse: boolean;
  setShowPushPulse: React.Dispatch<React.SetStateAction<boolean>>;
  notifySidebarFileSelected: (editorDocName?: string | null) => void;
};

const FileSidebarContext = React.createContext<FileSidebarContextValue | null>(null);

export function useFileSidebar() {
  const context = React.use(FileSidebarContext);
  if (!context) {
    throw new Error('useFileSidebar must be used within a FileSidebarProvider.');
  }
  return context;
}

export function FileSidebarProvider({
  className,
  children,
  ...props
}: Omit<React.ComponentProps<typeof SidebarProvider>, 'open' | 'onOpenChange' | 'defaultOpen'>) {
  const [embeddedHost] = React.useState(() => detectEmbeddedHostFromBrowser());
  const [partition, setPartition] = React.useState(() =>
    resolvePartition(embeddedHost, window.innerWidth, 'left'),
  );
  const [width, setWidth] = React.useState(readFileSidebarWidth);
  const [isDraggingRail, setIsDraggingRail] = React.useState(false);
  const [showPushPulse, setShowPushPulse] = React.useState(false);
  const [canDock, setCanDock] = React.useState(true);
  const [cover, setCover] = React.useState(false);
  const coverOpenerRef = React.useRef<HTMLElement | null>(null);
  const openRequestHandlerRef = React.useRef<OpenRequestHandler | null>(null);
  const coverSelectionHandlerRef = React.useRef<CoverSelectionHandler | null>(null);

  function registerOpenRequestHandler(handler: OpenRequestHandler) {
    openRequestHandlerRef.current = handler;
    return () => {
      if (openRequestHandlerRef.current === handler) openRequestHandlerRef.current = null;
    };
  }
  function registerCoverSelectionHandler(handler: CoverSelectionHandler) {
    coverSelectionHandlerRef.current = handler;
    return () => {
      if (coverSelectionHandlerRef.current === handler) coverSelectionHandlerRef.current = null;
    };
  }

  const [open, setOpenState] = React.useState(() =>
    readSidePanelOpen('left', embeddedHost, window.innerWidth),
  );
  const openRef = React.useRef(open);
  React.useLayoutEffect(() => {
    openRef.current = open;
  });

  function dismissCover(restoreFocus = true) {
    setCover(false);
    if (!restoreFocus) return;
    const opener = coverOpenerRef.current;
    requestAnimationFrame(() => {
      const candidates = [
        opener,
        document.querySelector<HTMLElement>('[data-sidebar="trigger"]'),
        document.querySelector<HTMLElement>('[data-header-pane-button="editor"]'),
      ];
      for (const candidate of candidates) {
        if (
          candidate?.isConnected &&
          candidate.tabIndex >= 0 &&
          !candidate.matches(':disabled') &&
          candidate.closest('[inert]') == null &&
          candidate.getClientRects().length > 0
        ) {
          candidate.focus();
          if (document.activeElement === candidate) return;
        }
      }
    });
  }
  const dismissCoverEvent = React.useEffectEvent(dismissCover);

  function setOpen(value: React.SetStateAction<boolean>) {
    const openState = typeof value === 'function' ? value(openRef.current) : value;
    const requestedCanDock =
      openRequestHandlerRef.current == null ? canDock : openRequestHandlerRef.current(openState);
    if (requestedCanDock == null) return false;
    setOpenState(openState);
    applyToggleAtEveryWidth('left', openState ? 'open' : 'collapsed');
    if (openState && !requestedCanDock) {
      coverOpenerRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setCover(true);
    } else {
      setCover(false);
    }
    return true;
  }

  const expanded = open && (canDock || cover);

  function toggleSidebar() {
    return setOpen(!expanded);
  }

  function notifySidebarFileSelected(editorDocName: string | null = null) {
    if (cover) {
      dismissCover(editorDocName === null);
      coverSelectionHandlerRef.current?.(editorDocName);
      return;
    }
    if (window.innerWidth >= LEFT_COLLAPSE_THRESHOLD) return;
    if (!openRef.current) return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    setShowPushPulse(true);
  }

  React.useEffect(() => {
    const mql = window.matchMedia(`(min-width: ${LEFT_COLLAPSE_THRESHOLD}px)`);
    const onChange = () => {
      const newPartition = resolvePartition(embeddedHost, window.innerWidth, 'left');
      setPartition(newPartition);
      const pins = readPins();
      if (openRequestHandlerRef.current == null) {
        setOpenState(resolveEffectiveState('left', newPartition, pins) === 'open');
        return;
      }
      const intent = openIntentAfterPartitionChange('left', newPartition, pins);
      if (intent !== undefined) setOpenState(intent);
    };
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, [embeddedHost]);

  React.useLayoutEffect(() => {
    if (cover && canDock) {
      dismissCoverEvent(
        !document.getElementById(FILE_SIDEBAR_ID)?.contains(document.activeElement),
      );
    }
  }, [cover, canDock]);

  React.useLayoutEffect(() => {
    if (expanded) return;
    const sidebarEl = document.getElementById(FILE_SIDEBAR_ID);
    if (!sidebarEl?.contains(document.activeElement)) return;
    document.querySelector<HTMLElement>('[data-sidebar="trigger"]')?.focus();
  }, [expanded]);

  const collapseOnEscape = React.useEffectEvent((event: KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    if (isOverlayLayerOpen()) return;
    const target = event.composedPath()[0];
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return;
    setOpen(false);
  });
  React.useEffect(() => {
    if (partition === 'above' || !open || !canDock || cover) return;
    window.addEventListener('keydown', collapseOnEscape, { capture: true });
    return () => window.removeEventListener('keydown', collapseOnEscape, { capture: true });
  }, [partition, open, canDock, cover]);

  const toggleOnShortcut = React.useEffectEvent((event: KeyboardEvent) => {
    if (!matchesKeyboardShortcut(event, 'toggle-files-sidebar')) return;
    if (isOverlayLayerOpen()) return;
    event.preventDefault();
    if (toggleSidebar()) revealEditorBeforeActing();
  });
  React.useEffect(() => {
    if (window.okDesktop != null) return;
    window.addEventListener('keydown', toggleOnShortcut);
    return () => window.removeEventListener('keydown', toggleOnShortcut);
  }, []);

  return (
    <FileSidebarContext.Provider
      value={{
        state: expanded ? 'expanded' : 'collapsed',
        open,
        setOpen,
        toggleSidebar,
        canDock,
        setCanDock,
        registerOpenRequestHandler,
        registerCoverSelectionHandler,
        cover,
        dismissCover,
        width,
        setWidth,
        isDraggingRail,
        setIsDraggingRail,
        showPushPulse,
        setShowPushPulse,
        notifySidebarFileSelected,
      }}
    >
      <SidebarProvider
        open={expanded}
        onOpenChange={setOpen}
        className={cn('has-data-[slot=sidebar]:bg-desk', className)}
        {...props}
      >
        {children}
      </SidebarProvider>
    </FileSidebarContext.Provider>
  );
}

export function FileSidebarFrame({ children }: { children: React.ReactNode }) {
  const { width, isDraggingRail, cover } = useFileSidebar();
  return (
    <div
      data-slot="file-sidebar-frame"
      data-dragging={isDraggingRail}
      data-cover={cover}
      style={{ '--sidebar-width': width } as React.CSSProperties}
      className={cn(
        'group/file-sidebar contents',
        'max-lg:**:data-[slot=sidebar-gap]:duration-0',
        'max-lg:motion-safe:**:data-[slot=sidebar-gap]:in-data-[state=expanded]:delay-200',
        'data-[dragging=true]:**:data-[slot=sidebar-gap]:duration-0! data-[dragging=true]:**:data-[slot=sidebar-gap]:delay-0!',
        'data-[cover=true]:**:data-[slot=sidebar]:relative data-[cover=true]:**:data-[slot=sidebar]:size-full data-[cover=true]:**:data-[slot=sidebar-gap]:hidden',
      )}
    >
      {children}
    </div>
  );
}

export function FileSidebarRail({
  className,
  enableDrag = true,
  enableToggle = true,
  direction = 'right',
  onMouseDown,
  ...props
}: React.ComponentProps<typeof SidebarRail> & {
  enableDrag?: boolean;
  enableToggle?: boolean;
  direction?: 'left' | 'right';
}) {
  const { t } = useLingui();
  const { toggleSidebar, setWidth, state, width, isDraggingRail, setIsDraggingRail, cover } =
    useFileSidebar();
  const { dragRef, handleMouseDown } = useSidebarResize({
    direction,
    enableDrag: enableDrag && !cover,
    enableToggle: enableToggle && !cover,
    onResize: setWidth,
    onToggle: toggleSidebar,
    currentWidth: width,
    isCollapsed: state === 'collapsed',
    minResizeWidth: FILE_SIDEBAR_MIN_WIDTH,
    maxResizeWidth: FILE_SIDEBAR_MAX_WIDTH,
    setIsDraggingRail,
    onCollapseProgress: (progress) => {
      dragRef.current
        ?.closest<HTMLElement>('[data-slot="sidebar"]')
        ?.style.setProperty('--sidebar-collapse-progress', String(progress));
    },
    widthCookieName: FILE_SIDEBAR_WIDTH_COOKIE,
    widthCookieMaxAge: FILE_SIDEBAR_WIDTH_COOKIE_MAX_AGE,
    isNested: true,
  });
  const label = state === 'expanded' ? t`Hide Files` : t`Show Files`;
  const dragCursor =
    (direction === 'right') === (state === 'expanded') ? 'cursor-w-resize' : 'cursor-e-resize';

  return (
    <>
      <SidebarRail
        ref={dragRef}
        onClick={undefined}
        aria-label={label}
        title={label}
        onMouseDown={(event) => {
          onMouseDown?.(event);
          if (!event.defaultPrevented) handleMouseDown(event);
        }}
        className={cn(
          'ease-out after:transition-colors after:duration-150 after:ease-out hover:after:bg-primary group-data-[dragging=true]/file-sidebar:after:bg-primary motion-reduce:after:transition-none',
          'active:transform-none!',
          'ltr:group-data-[side=left]:after:-translate-x-1/2 rtl:group-data-[side=left]:after:translate-x-1/2 rtl:group-data-[side=right]:after:translate-x-full',
          cover && 'hidden',
          className,
        )}
        {...props}
      />
      {isDraggingRail
        ? createPortal(
            <div
              aria-hidden="true"
              data-slot="sidebar-rail-drag-overlay"
              className={cn('fixed inset-0 z-50 select-none', dragCursor)}
            />,
            document.body,
          )
        : null}
    </>
  );
}
