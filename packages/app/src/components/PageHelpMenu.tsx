import { HelpPopover } from '@/components/HelpPopover';
import { isOkDesktopHost } from '@/lib/ok-desktop-host';
import { cn } from '@/lib/utils';

export function PageHelpMenu() {
  return (
    <div
      className={cn(
        'absolute end-[calc(var(--ok-titlebar-reserve-right,0.875rem)+0.625rem)] rtl:end-[calc(var(--ok-titlebar-reserve-left,0.875rem)+0.625rem)]',
        isOkDesktopHost()
          ? 'top-0 flex h-[var(--ok-app-header-height,2.75rem)] items-center'
          : 'top-4',
      )}
    >
      <HelpPopover resourcesOnly />
    </div>
  );
}
