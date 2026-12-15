import { useLingui } from '@lingui/react/macro';
import { PanelLeft, PanelRight, TableOfContents } from 'lucide-react';
import { Button } from '@/components/ui/base-button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { Kbd } from '@/components/ui/kbd';
import { useNarrowViewport } from '@/hooks/use-narrow-viewport';
import { formatShortcut, formatShortcutLabel } from '@/lib/keyboard-shortcuts';
import { isNoteWindow } from '@/lib/note-window-mode';
import { physicalSide } from '@/lib/sidebar-side-store';
import { useDocumentDirection } from '@/lib/use-document-direction';
import { cn } from '@/lib/utils';

interface DocPanelToggleProps {
  readonly isPanelCollapsed: boolean;
  readonly onTogglePanel: () => void;
  readonly className?: string;
  readonly panelId?: string;
  readonly mainEditorToggle?: boolean;
  readonly side?: 'start' | 'end';
  readonly 'data-doc-panel-hide'?: string;
  readonly 'data-testid'?: string;
}

export function DocPanelToggle({
  isPanelCollapsed,
  onTogglePanel,
  className,
  panelId = 'doc-panel',
  mainEditorToggle = true,
  side = 'end',
  'data-doc-panel-hide': hidePanelControl,
  'data-testid': testId,
}: DocPanelToggleProps) {
  const { t } = useLingui();
  const direction = useDocumentDirection();
  const narrow = useNarrowViewport();
  const SidebarIcon = physicalSide(side, direction) === 'left' ? PanelLeft : PanelRight;
  const Icon = narrow ? TableOfContents : SidebarIcon;
  const panelShortcut = formatShortcut('toggle-document-panel');
  const panelShortcutLabel = formatShortcutLabel('toggle-document-panel');
  const isElectronHost = typeof window !== 'undefined' && window.okDesktop != null;
  if (isNoteWindow()) return null;
  return (
    <Tooltip disableHoverablePopup>
      <TooltipTrigger
        render={
          <Button
            data-doc-panel-toggle={
              mainEditorToggle && hidePanelControl === undefined ? '' : undefined
            }
            data-testid={testId}
            data-doc-panel-hide={hidePanelControl}
            variant="ghost"
            size="icon-sm"
            onClick={onTogglePanel}
            aria-expanded={!isPanelCollapsed}
            aria-controls={panelId}
            aria-label={
              isPanelCollapsed
                ? t`Show panel (${panelShortcutLabel})`
                : t`Hide panel (${panelShortcutLabel})`
            }
            className={cn(
              'shrink-0 text-muted-foreground',
              isElectronHost && '[-webkit-app-region:no-drag]',
              className,
            )}
          />
        }
      >
        <Icon aria-hidden="true" />
      </TooltipTrigger>
      <TooltipContent side="bottom">
        <span>{isPanelCollapsed ? t`Show panel` : t`Hide panel`}</span>{' '}
        <Kbd aria-label={panelShortcutLabel}>{panelShortcut}</Kbd>
      </TooltipContent>
    </Tooltip>
  );
}
