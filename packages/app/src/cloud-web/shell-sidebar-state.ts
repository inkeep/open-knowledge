export type BrainSidebar =
  | { readonly kind: 'outside-brain' }
  | { readonly kind: 'in-brain'; readonly expanded: boolean };

export type BrainSidebarEvent =
  | { readonly kind: 'entered-brain' }
  | { readonly kind: 'left-brain' }
  | { readonly kind: 'expanded-changed'; readonly expanded: boolean };

export type ShellSidebarView =
  | { readonly kind: 'workspace'; readonly open: boolean }
  | { readonly kind: 'brain'; readonly expanded: boolean }
  | { readonly kind: 'signed-out' };

export type ShellSidebarChange =
  | { readonly kind: 'none' }
  | { readonly kind: 'save-preference'; readonly open: boolean }
  | { readonly kind: 'brain-sidebar'; readonly event: BrainSidebarEvent };

export function initialBrainSidebar(brainOpen: boolean): BrainSidebar {
  return brainOpen ? { kind: 'in-brain', expanded: false } : { kind: 'outside-brain' };
}

export function brainSidebarPlaceEvent(
  sidebar: BrainSidebar,
  brainOpen: boolean,
): BrainSidebarEvent | null {
  if (brainOpen === (sidebar.kind === 'in-brain')) return null;
  return brainOpen ? { kind: 'entered-brain' } : { kind: 'left-brain' };
}

export function transitionBrainSidebar(
  sidebar: BrainSidebar,
  event: BrainSidebarEvent,
): BrainSidebar {
  switch (event.kind) {
    case 'entered-brain':
      return { kind: 'in-brain', expanded: false };
    case 'left-brain':
      return { kind: 'outside-brain' };
    case 'expanded-changed':
      return sidebar.kind === 'in-brain' ? { kind: 'in-brain', expanded: event.expanded } : sidebar;
    default:
      return assertNeverBrainSidebarEvent(event);
  }
}

export function deriveShellSidebar({
  brain,
  savedOpen,
  accountEnded,
}: {
  readonly brain: BrainSidebar;
  readonly savedOpen: boolean;
  readonly accountEnded: boolean;
}): ShellSidebarView {
  if (accountEnded) return { kind: 'signed-out' };
  return brain.kind === 'in-brain'
    ? { kind: 'brain', expanded: brain.expanded }
    : { kind: 'workspace', open: savedOpen };
}

export function shellSidebarOpen(view: ShellSidebarView): boolean {
  switch (view.kind) {
    case 'workspace':
      return view.open;
    case 'brain':
      return view.expanded;
    case 'signed-out':
      return true;
    default:
      return assertNeverShellSidebarView(view);
  }
}

export function shellSidebarChange(view: ShellSidebarView, open: boolean): ShellSidebarChange {
  switch (view.kind) {
    case 'workspace':
      return { kind: 'save-preference', open };
    case 'brain':
      return { kind: 'brain-sidebar', event: { kind: 'expanded-changed', expanded: open } };
    case 'signed-out':
      return { kind: 'none' };
    default:
      return assertNeverShellSidebarView(view);
  }
}

function assertNeverBrainSidebarEvent(event: never): never {
  throw new Error(`Unhandled brain sidebar event: ${JSON.stringify(event)}`);
}

function assertNeverShellSidebarView(view: never): never {
  throw new Error(`Unhandled shell sidebar view: ${JSON.stringify(view)}`);
}
