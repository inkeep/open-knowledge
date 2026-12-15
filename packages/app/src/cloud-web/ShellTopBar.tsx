import { useLingui } from '@lingui/react/macro';
import type { ReactNode } from 'react';
import type { AppHeaderSlots } from '@/components/app-header-host';
import { HelpPopover } from '@/components/HelpPopover';
import { ShellSidebarTrigger } from '@/components/ui/shell-sidebar';
import { cn } from '@/lib/utils';
import { ShellJoinWorkspaceButton } from './ShellJoinWorkspaceButton';
import { ShellWorkspaceBell } from './ShellWorkspaceBell';

type SlotSetter = (element: HTMLElement | null) => void;

export type ShellTopBarSlotSetters = { readonly [Key in keyof AppHeaderSlots]: SlotSetter };

export function ShellTopBarActions() {
  return (
    <>
      <ShellWorkspaceBell />
      <HelpPopover />
    </>
  );
}

export function ShellTopBar({
  slotSetters: {
    header,
    leading,
    leadingSlot,
    centre,
    centreSlot,
    trailing,
    trailingSlot,
    paneSlot,
  },
  brainInert,
  actionsClaimed,
  search = null,
}: {
  slotSetters: ShellTopBarSlotSetters;
  search?: ReactNode;
  brainInert: boolean;
  actionsClaimed: boolean;
}) {
  const { t } = useLingui();
  const isElectronHost = typeof window !== 'undefined' && window.okDesktop != null;
  return (
    // biome-ignore lint/a11y/useAriaPropsSupportedByRole: the shell mounts this header outside main, article and section, where it is the banner landmark and takes a name; the rule reads every header as generic.
    <header
      ref={header}
      aria-label={t`Application`}
      data-app-header=""
      data-slot="shell-top-bar"
      data-electron-drag={isElectronHost ? '' : undefined}
      className={cn(
        'grid h-(--ok-app-header-height) w-full shrink-0 grid-cols-[minmax(max-content,1fr)_minmax(0,auto)_minmax(max-content,1fr)] grid-rows-1 items-center bg-desk',
        'max-md:pointer-coarse:grid-cols-[max-content_minmax(0,auto)_minmax(max-content,1fr)]',
        isElectronHost &&
          '[-webkit-app-region:drag] [&_a]:[-webkit-app-region:no-drag] [&_button]:[-webkit-app-region:no-drag]',
      )}
    >
      <div
        ref={leading}
        data-app-header-leading=""
        className={cn(
          'flex min-w-0 items-center gap-1 justify-self-start ps-2.5',
          isElectronHost &&
            'ms-[var(--ok-titlebar-reserve-left,0px)] rtl:ms-[var(--ok-titlebar-reserve-right,0px)]',
        )}
      >
        <ShellSidebarTrigger />
        <div ref={leadingSlot} className="contents" inert={brainInert} />
      </div>
      <div
        ref={centre}
        data-app-header-center=""
        className="flex min-w-0 items-center justify-center"
      >
        {search}
        <span ref={centreSlot} className="contents" inert={brainInert} />
      </div>
      <div
        ref={trailing}
        data-app-header-trailing=""
        className={cn(
          'flex min-w-0 items-center justify-end gap-1 justify-self-end pe-2.5 [&_[data-slot=presence-bar]]:px-0',
          isElectronHost &&
            'me-[var(--ok-titlebar-reserve-right,0px)] rtl:me-[var(--ok-titlebar-reserve-left,0px)]',
        )}
      >
        {actionsClaimed ? null : <ShellJoinWorkspaceButton />}
        <div ref={trailingSlot} className="contents" inert={brainInert} />
        {actionsClaimed ? null : <ShellTopBarActions />}
        <div ref={paneSlot} className="contents" inert={brainInert} />
      </div>
    </header>
  );
}
