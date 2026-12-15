import { useLingui } from '@lingui/react/macro';
import { FILE_SIDEBAR_ID } from '@/components/FileSidebarProvider';
import { Separator } from '@/components/ui/base-separator';
import { SidebarTrigger, useSidebar } from '@/components/ui/base-sidebar';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { Kbd } from '@/components/ui/kbd';
import { formatShortcut, formatShortcutLabel } from '@/lib/keyboard-shortcuts';
import { useDocumentDirection } from '@/lib/use-document-direction';
import { cn } from '@/lib/utils';

export function FileListToggle({
  side = 'start',
  divider = true,
}: {
  readonly side?: 'start' | 'end';
  readonly divider?: boolean;
}) {
  const { t } = useLingui();
  const direction = useDocumentDirection();
  const { state } = useSidebar();
  const sidebarShortcutLabel = formatShortcutLabel('toggle-files-sidebar');
  const isElectronHost = typeof window !== 'undefined' && window.okDesktop != null;

  return (
    <div
      data-file-list-toggle=""
      data-electron-drag={isElectronHost ? '' : undefined}
      className={cn(
        'flex h-full shrink-0 items-center gap-1',
        side === 'start' ? 'pe-1' : 'flex-row-reverse ps-1',
        isElectronHost && '[-webkit-app-region:drag]',
      )}
    >
      <Tooltip disableHoverablePopup>
        <TooltipTrigger
          render={
            <SidebarTrigger
              aria-expanded={state === 'expanded'}
              aria-controls={FILE_SIDEBAR_ID}
              aria-label={
                state === 'expanded'
                  ? t`Hide Files (${sidebarShortcutLabel})`
                  : t`Show Files (${sidebarShortcutLabel})`
              }
              className={cn(
                'shrink-0 text-muted-foreground',
                side === 'end' &&
                  (direction === 'rtl' ? '[&>svg]:scale-x-100' : '[&>svg]:-scale-x-100'),
                isElectronHost && '[-webkit-app-region:no-drag]',
              )}
            />
          }
        />
        <TooltipContent side="bottom">
          <span>{state === 'expanded' ? t`Hide Files` : t`Show Files`}</span>{' '}
          <Kbd aria-label={sidebarShortcutLabel}>{formatShortcut('toggle-files-sidebar')}</Kbd>
        </TooltipContent>
      </Tooltip>
      {divider && (
        <Separator orientation="vertical" className="h-4 shrink-0 data-vertical:self-center" />
      )}
    </div>
  );
}
