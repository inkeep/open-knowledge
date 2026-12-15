'use client';

import { Dialog as DialogPrimitive } from '@base-ui/react/dialog';
import { mergeProps } from '@base-ui/react/merge-props';
import { useRender } from '@base-ui/react/use-render';
import { APP_HEADER_HEIGHT } from '@inkeep/openknowledge-core/constants/chrome';
import { useLingui } from '@lingui/react/macro';
import { MenuIcon } from 'lucide-react';
import * as React from 'react';
import { Button } from '@/components/ui/base-button';
import {
  Sidebar,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarMenuButton,
  SidebarProvider,
  SidebarSeparator,
} from '@/components/ui/base-sidebar';
import { TooltipProvider } from '@/components/ui/base-tooltip';
import { DismissOnCloseRequest } from '@/components/ui/dismiss-on-close-request';
import { ElectronDragStrip } from '@/components/ui/electron-drag-strip';
import { useNarrowViewport } from '@/hooks/use-narrow-viewport';
import { useReducedMotion } from '@/hooks/use-reduced-motion';
import { deepActiveElement } from '@/lib/focus-return';
import { isOkDesktopHost } from '@/lib/ok-desktop-host';
import { isOverlayLayerOpen } from '@/lib/overlay-layers';
import { cn } from '@/lib/utils';

const SHELL_SIDEBAR_WIDTH = '15rem';

type ShellSidebarState = 'expanded' | 'collapsed';

type ShellSidebarContextValue = {
  readonly state: ShellSidebarState;
  readonly sidebarId: string;
  readonly narrow: boolean;
  readonly open: boolean;
  readonly openLocked: boolean;
  readonly peeking: boolean;
  readonly overlaying: boolean;
  readonly railed: boolean;
  readonly setOpen: (open: boolean) => void;
  readonly setPeekRequested: (requested: boolean) => void;
  readonly toggleSidebar: () => void;
  readonly dismissDrawer: () => void;
};

const SHELL_SIDEBAR_PEEK_OPEN_DELAY_MS = 100;
const SHELL_SIDEBAR_PEEK_CLOSE_DELAY_MS = 300;
const SHELL_SIDEBAR_TRANSITION_MS = 200;

const SHELL_SIDEBAR_VARS = {
  '--sidebar-width': SHELL_SIDEBAR_WIDTH,
  '--shell-sidebar-duration': `${SHELL_SIDEBAR_TRANSITION_MS}ms`,
};

const EDITABLE = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';

function keyboardFocusInside(nav: HTMLElement): boolean {
  const active = deepActiveElement();
  return (
    active !== null && nav.contains(document.activeElement) && active.matches(':focus-visible')
  );
}

function holdsPeek(nav: HTMLElement): boolean {
  return nav.matches(':hover') || keyboardFocusInside(nav) || isOverlayLayerOpen();
}

const ShellSidebarContext = React.createContext<ShellSidebarContextValue | null>(null);

function useShellSidebar(): ShellSidebarContextValue {
  const context = React.use(ShellSidebarContext);
  if (!context) throw new Error('useShellSidebar must be used within a ShellSidebarProvider.');
  return context;
}

type ShellSidebarDrawerInputs = {
  readonly narrow: boolean;
  readonly openLocked: boolean;
  readonly closeKey: string | null;
  readonly open: boolean;
};

function ShellSidebarProvider({
  defaultOpen = true,
  open: openProp,
  openLocked: openLockedProp = false,
  onOpenChange,
  drawerCloseKey = null,
  className,
  style,
  children,
  ...props
}: React.ComponentProps<'div'> & {
  defaultOpen?: boolean;
  open?: boolean;
  openLocked?: boolean;
  onOpenChange?: (open: boolean) => void;
  drawerCloseKey?: string | null;
}) {
  const narrow = useNarrowViewport();
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen);
  const drawerInputs = { narrow, openLocked: openLockedProp, closeKey: drawerCloseKey };
  const [drawer, setDrawer] = React.useState<ShellSidebarDrawerInputs>({
    ...drawerInputs,
    open: openLockedProp,
  });
  if (
    drawer.narrow !== narrow ||
    drawer.openLocked !== openLockedProp ||
    drawer.closeKey !== drawerCloseKey
  ) {
    setDrawer({ ...drawerInputs, open: openLockedProp });
  }
  const [peekRequested, setPeekRequested] = React.useState(false);
  const openLocked = openLockedProp && !narrow;
  const open = narrow ? drawer.open : (openProp ?? uncontrolledOpen);
  if (peekRequested && (open || openLocked || narrow)) setPeekRequested(false);
  const peeking = peekRequested && !open && !openLocked && !narrow;
  const dockMode = peeking ? 'peeking' : open ? 'open' : 'folded';
  const reducedMotion = useReducedMotion();
  const [overlaying, setOverlaying] = React.useState(false);
  if (peeking && !overlaying) setOverlaying(true);
  if (!peeking && overlaying && (narrow || reducedMotion)) setOverlaying(false);
  React.useEffect(() => {
    if (dockMode === 'peeking' || !overlaying) return;
    const settled = window.setTimeout(() => setOverlaying(false), SHELL_SIDEBAR_TRANSITION_MS);
    return () => window.clearTimeout(settled);
  }, [dockMode, overlaying]);
  const sidebarId = React.useId();
  const setOpen = (next: boolean) => {
    if (narrow) {
      setDrawer((current) => ({ ...current, open: next }));
      return;
    }
    if (openLocked) return;
    if (onOpenChange) onOpenChange(next);
    else setUncontrolledOpen(next);
  };
  const expanded = narrow || open || peeking;
  const [railed, setRailed] = React.useState(!expanded);
  if (expanded && railed) setRailed(false);
  if (!expanded && !railed && reducedMotion) setRailed(true);
  React.useEffect(() => {
    if (expanded || railed) return;
    const settled = window.setTimeout(() => setRailed(true), SHELL_SIDEBAR_TRANSITION_MS);
    return () => window.clearTimeout(settled);
  }, [expanded, railed]);
  const value: ShellSidebarContextValue = {
    state: expanded ? 'expanded' : 'collapsed',
    sidebarId,
    narrow,
    open,
    openLocked,
    peeking,
    overlaying,
    railed,
    setOpen,
    setPeekRequested,
    dismissDrawer: () => {
      if (narrow) setOpen(false);
    },
    toggleSidebar: () => {
      setPeekRequested(false);
      setOpen(!open);
    },
  };

  return (
    <ShellSidebarContext value={value}>
      <TooltipProvider>
        <SidebarProvider
          data-slot="shell-sidebar-wrapper"
          open={expanded}
          onOpenChange={setOpen}
          style={{ ...SHELL_SIDEBAR_VARS, ...style } as React.CSSProperties}
          className={cn('h-dvh min-h-0 bg-desk', className)}
          {...props}
        >
          {children}
        </SidebarProvider>
      </TooltipProvider>
    </ShellSidebarContext>
  );
}

type ShellSidebarProps = Pick<React.ComponentProps<'div'>, 'aria-label' | 'className' | 'children'>;

function ShellSidebar(props: ShellSidebarProps) {
  const { narrow } = useShellSidebar();
  return narrow ? <ShellSidebarDrawer {...props} /> : <ShellSidebarDock {...props} />;
}

function ShellSidebarDock({ className, children, ...props }: ShellSidebarProps) {
  const { state, sidebarId, open, peeking, overlaying } = useShellSidebar();
  const sidebar = React.useRef<HTMLDivElement>(null);
  const peek = useShellSidebarPeek(sidebar);
  return (
    <div
      data-slot="shell-sidebar-slot"
      data-collapsed={open ? undefined : ''}
      className="relative flex shrink-0 data-collapsed:**:data-[slot=sidebar-gap]:w-(--sidebar-width-icon) motion-reduce:**:data-[slot=sidebar-gap]:transition-none"
    >
      <Sidebar
        ref={sidebar}
        id={sidebarId}
        role="navigation"
        collapsible="icon"
        data-slot="shell-sidebar"
        data-state={state}
        data-peek={peeking ? '' : undefined}
        className={cn(
          'absolute start-0 h-auto group-data-[side=left]:border-r-0 data-peek:-top-px data-peek:*:data-[slot=sidebar-inner]:pt-px data-peek:group-data-[side=left]:border-e data-peek:border-foreground/10 data-peek:shadow-lg motion-reduce:transition-none',
          overlaying ? 'z-30' : 'z-0',
          className,
        )}
        {...props}
        {...peek}
      >
        {children}
      </Sidebar>
    </div>
  );
}

function isPlainLinkActivation(event: React.MouseEvent): boolean {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
    return false;
  }
  return event.target instanceof Element && event.target.closest('a[href]') !== null;
}

function ShellSidebarDrawer({ className, children, ...props }: ShellSidebarProps) {
  const { sidebarId, open, setOpen } = useShellSidebar();
  const drawerStyle = {
    ...SHELL_SIDEBAR_VARS,
    '--ok-app-header-height': APP_HEADER_HEIGHT,
  } as React.CSSProperties;
  return (
    <DialogPrimitive.Root open={open} onOpenChange={setOpen}>
      <DialogPrimitive.Portal keepMounted>
        <DialogPrimitive.Backdrop
          data-slot="shell-sidebar-scrim"
          style={drawerStyle}
          className="fixed inset-0 isolate z-50 bg-black/30 transition-opacity duration-(--shell-sidebar-duration) ease-out [-webkit-app-region:no-drag] data-ending-style:opacity-0 data-starting-style:opacity-0 motion-reduce:transition-none"
        />
        {open ? <ElectronDragStrip testId="shell-sidebar-drag-strip" /> : null}
        {open ? <DismissOnCloseRequest /> : null}
        <DialogPrimitive.Popup
          id={sidebarId}
          aria-label={props['aria-label']}
          data-slot="shell-sidebar-drawer"
          style={drawerStyle}
          className={cn(
            'fixed start-0 bottom-0 z-50 flex w-80 max-w-[85vw] flex-col border-e border-foreground/10 bg-desk shadow-lg outline-none transition-transform duration-(--shell-sidebar-duration) ease-out [-webkit-app-region:no-drag] data-ending-style:-translate-x-full data-starting-style:-translate-x-full motion-reduce:transition-none rtl:data-ending-style:translate-x-full rtl:data-starting-style:translate-x-full',
            isOkDesktopHost() ? 'top-(--ok-app-header-height)' : 'top-0',
          )}
        >
          <nav
            data-slot="shell-sidebar"
            data-state="expanded"
            data-collapsible=""
            className={cn('group flex min-h-0 flex-1 flex-col text-sidebar-foreground', className)}
            onClickCapture={(event) => {
              if (isPlainLinkActivation(event)) setOpen(false);
            }}
            {...props}
          >
            {children}
          </nav>
        </DialogPrimitive.Popup>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

function ShellSidebarInset({ className, ...props }: React.ComponentProps<'div'>) {
  const { narrow, overlaying } = useShellSidebar();
  return (
    <div
      data-slot="shell-sidebar-inset"
      data-shell-page-gutters=""
      data-overlaid={overlaying ? '' : undefined}
      className={cn(
        'relative flex min-w-0 flex-1 flex-col pe-2 outline-none data-overlaid:isolate max-sm:pointer-coarse:px-0',
        narrow && 'ps-2',
        className,
      )}
      {...props}
    />
  );
}

function useShellSidebarPeek(sidebar: React.RefObject<HTMLElement | null>) {
  const { open, openLocked, peeking, setPeekRequested, sidebarId } = useShellSidebar();
  const enabled = !open && !openLocked;
  const timer = React.useRef<number | null>(null);
  const escaped = React.useRef(false);
  const cancel = () => {
    if (timer.current === null) return;
    window.clearTimeout(timer.current);
    timer.current = null;
  };
  const after = (delay: number, run: () => void) => {
    cancel();
    timer.current = window.setTimeout(() => {
      timer.current = null;
      run();
    }, delay);
  };
  const release = () => {
    if (sidebar.current !== null && holdsPeek(sidebar.current)) return;
    setPeekRequested(false);
  };
  const releaseWhenOutside = React.useEffectEvent((event: Event) => {
    if (timer.current !== null) return;
    if (event.target instanceof Node && sidebar.current?.contains(event.target)) return;
    after(SHELL_SIDEBAR_PEEK_CLOSE_DELAY_MS, release);
  });
  const endPeekOnEscape = React.useEffectEvent((event: KeyboardEvent) => {
    if (event.key !== 'Escape' || isOverlayLayerOpen()) return;
    const path = event.composedPath();
    const origin = path[0];
    const fromSidebar = sidebar.current !== null && path.includes(sidebar.current);
    if (fromSidebar && origin instanceof Element && origin.matches(EDITABLE)) return;
    cancel();
    escaped.current = sidebar.current?.contains(document.activeElement) === true;
    setPeekRequested(false);
  });

  React.useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );

  React.useEffect(() => {
    if (enabled || timer.current === null) return;
    window.clearTimeout(timer.current);
    timer.current = null;
  }, [enabled]);

  React.useEffect(() => {
    if (!peeking) return;
    document.addEventListener('pointermove', releaseWhenOutside);
    document.addEventListener('focusin', releaseWhenOutside);
    document.addEventListener('keydown', endPeekOnEscape, true);
    return () => {
      document.removeEventListener('pointermove', releaseWhenOutside);
      document.removeEventListener('focusin', releaseWhenOutside);
      document.removeEventListener('keydown', endPeekOnEscape, true);
    };
  }, [peeking]);

  React.useEffect(() => {
    if (peeking || !escaped.current) return;
    escaped.current = false;
    if (document.activeElement !== null && document.activeElement !== document.body) return;
    document.querySelector<HTMLElement>(`[aria-controls="${CSS.escape(sidebarId)}"]`)?.focus();
  }, [peeking, sidebarId]);

  return {
    onPointerEnter: () => {
      if (enabled) cancel();
    },
    onPointerMove: (event: React.PointerEvent<HTMLElement>) => {
      if (!enabled || peeking || timer.current !== null || event.pointerType === 'touch') return;
      after(SHELL_SIDEBAR_PEEK_OPEN_DELAY_MS, () => setPeekRequested(true));
    },
    onPointerLeave: () => {
      if (!enabled) return;
      after(SHELL_SIDEBAR_PEEK_CLOSE_DELAY_MS, release);
    },
    onFocus: () => {
      if (!enabled || !deepActiveElement()?.matches(':focus-visible')) return;
      cancel();
      setPeekRequested(true);
    },
    onBlur: (event: React.FocusEvent<HTMLElement>) => {
      if (!enabled) return;
      if (event.relatedTarget instanceof Node && sidebar.current?.contains(event.relatedTarget)) {
        return;
      }
      after(SHELL_SIDEBAR_PEEK_CLOSE_DELAY_MS, release);
    },
  };
}

function ShellSidebarTrigger({
  className,
  onClick,
  ...props
}: React.ComponentProps<typeof Button>) {
  const { t } = useLingui();
  const { open, peeking, sidebarId, openLocked, toggleSidebar } = useShellSidebar();
  return (
    <Button
      data-slot="shell-sidebar-trigger"
      variant="ghost"
      size="icon-sm"
      disabled={openLocked}
      focusableWhenDisabled
      aria-expanded={open || peeking}
      aria-controls={sidebarId}
      aria-label={t`Workspace sidebar`}
      className={cn(className)}
      onClick={(event) => {
        onClick?.(event);
        toggleSidebar();
      }}
      {...props}
    >
      <MenuIcon aria-hidden="true" />
    </Button>
  );
}

function ShellSidebarGroupLabel({
  className,
  children,
  ...props
}: React.ComponentProps<typeof SidebarGroupLabel>) {
  return (
    <SidebarGroupLabel
      className={cn(
        'section-label relative after:absolute after:inset-0 after:m-auto after:size-1 after:rounded-full after:bg-sidebar-border after:opacity-0 after:transition-opacity after:duration-(--shell-sidebar-duration) after:ease-linear motion-reduce:transition-none motion-reduce:after:transition-none group-data-[collapsible=icon]:mt-0 group-data-[collapsible=icon]:opacity-100 group-data-[collapsible=icon]:after:opacity-100',
        className,
      )}
      {...props}
    >
      <span className="min-w-0 truncate transition-opacity duration-(--shell-sidebar-duration) ease-linear group-data-[collapsible=icon]:opacity-0 motion-reduce:transition-none">
        {children}
      </span>
    </SidebarGroupLabel>
  );
}

function ShellSidebarExpandedGroup({
  className,
  ...props
}: React.ComponentProps<typeof SidebarGroup>) {
  const collapsed = useShellSidebar().state === 'collapsed';
  const group = React.useRef<HTMLDivElement>(null);
  React.useLayoutEffect(() => {
    if (collapsed && group.current?.contains(document.activeElement)) deepActiveElement()?.blur();
  }, [collapsed]);
  return (
    <SidebarGroup
      ref={group}
      inert={collapsed}
      className={cn(
        'transition-opacity duration-(--shell-sidebar-duration) ease-linear group-data-[collapsible=icon]:opacity-0 motion-reduce:transition-none',
        className,
      )}
      {...props}
    />
  );
}

function ShellSidebarGroupActions({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="shell-sidebar-group-actions"
      className={cn(
        'absolute top-3.5 end-3 flex items-center gap-1 pointer-coarse:top-2 pointer-coarse:end-2 pointer-coarse:gap-2 group-data-[collapsible=icon]:hidden',
        className,
      )}
      {...props}
    />
  );
}

function ShellSidebarGroupAction({
  className,
  render,
  ...props
}: useRender.ComponentProps<'button'> & React.ComponentProps<'button'>) {
  return useRender({
    defaultTagName: 'button',
    props: mergeProps<'button'>(
      {
        className: cn(
          'flex aspect-square w-5 pointer-coarse:w-8 items-center justify-center rounded-md p-0 text-muted-foreground pointer-coarse:[&>svg]:size-4 ring-desk-ring outline-none focus-visible:outline-hidden hover:bg-desk-hover hover:text-foreground focus-visible:ring-2 aria-pressed:bg-desk-selected aria-pressed:text-foreground [&>svg]:size-3.5 [&>svg]:shrink-0',
          className,
        ),
      },
      props,
    ),
    render,
    state: { slot: 'shell-sidebar-group-action' },
  });
}

function ShellSidebarMenuButton({
  size = 'default',
  className,
  ...props
}: Omit<React.ComponentProps<typeof SidebarMenuButton>, 'size' | 'variant'> & {
  size?: 'default' | 'md' | 'lg';
}) {
  return (
    <SidebarMenuButton
      size={size === 'lg' ? 'lg' : 'default'}
      className={cn(
        'text-start text-sidebar-inactive-foreground ring-desk-ring [transition:width_var(--shell-sidebar-duration)_linear,height_var(--shell-sidebar-duration)_linear,padding_var(--shell-sidebar-duration)_linear,margin_var(--shell-sidebar-duration)_linear,transform_160ms_var(--ease-out-strong)]! motion-reduce:transition-none! group-data-[collapsible=icon]:p-1.25! hover:bg-desk-hover hover:text-foreground focus-visible:text-foreground active:bg-desk-hover active:text-foreground data-popup-open:bg-desk-hover data-popup-open:text-foreground data-active:bg-desk-selected data-active:text-foreground data-active:hover:bg-desk-selected data-[status=active]:bg-desk-selected data-[status=active]:font-medium data-[status=active]:text-foreground data-[status=active]:hover:bg-desk-selected [&_svg]:text-muted-foreground data-active:[&_svg]:text-foreground data-[status=active]:[&_svg]:text-foreground',
        size === 'md' && 'h-9 group-data-[collapsible=icon]:my-0.5',
        size === 'lg' && 'h-10 pointer-coarse:h-11 group-data-[collapsible=icon]:my-1',
        className,
      )}
      {...props}
    />
  );
}

function ShellSidebarMenuIcon({ className, ...props }: React.ComponentProps<'span'>) {
  return (
    <span
      data-slot="shell-sidebar-menu-icon"
      className={cn(
        'flex size-5.5 shrink-0 items-center justify-center [&>svg]:size-4 [&>svg]:shrink-0',
        className,
      )}
      {...props}
    />
  );
}

function ShellSidebarRailSeparator({
  className,
  ...props
}: React.ComponentProps<typeof SidebarSeparator>) {
  return (
    <SidebarSeparator
      className={cn(
        'invisible mx-auto -mb-px opacity-0 data-horizontal:w-5 transition-[opacity,visibility] duration-(--shell-sidebar-duration) ease-linear group-data-[collapsible=icon]:visible group-data-[collapsible=icon]:opacity-100 motion-reduce:transition-none starting:opacity-0',
        className,
      )}
      {...props}
    />
  );
}

export {
  SHELL_SIDEBAR_TRANSITION_MS,
  ShellSidebar,
  ShellSidebarExpandedGroup,
  ShellSidebarGroupAction,
  ShellSidebarGroupActions,
  ShellSidebarGroupLabel,
  ShellSidebarInset,
  ShellSidebarMenuButton,
  ShellSidebarMenuIcon,
  ShellSidebarProvider,
  ShellSidebarRailSeparator,
  ShellSidebarTrigger,
  useShellSidebar,
};
