import { useLingui } from '@lingui/react/macro';
import { EyeOff } from 'lucide-react';
import { Button } from '@/components/ui/base-button';
import { cn } from '@/lib/utils';
import { useSetting } from '@/settings/root/use-setting';
import { isHiddenByHiddenFilesToggle } from './file-tree-utils';
import { filesSettingNotice } from './files-section-reveal-store';

interface NotInSidebarIndicatorProps {
  entry: { kind: 'document'; documentPath: string } | { kind: 'asset'; path: string };
  className?: string;
}

export function NotInSidebarIndicator({ entry, className }: NotInSidebarIndicatorProps) {
  if (!isHiddenByHiddenFilesToggle(entry, false)) return null;
  return <HiddenFileIndicator className={className} inFooter={entry.kind === 'document'} />;
}

function HiddenFileIndicator({
  className,
  inFooter,
}: Pick<NotInSidebarIndicatorProps, 'className'> & { inFooter: boolean }) {
  const choice = useSetting('files.showHidden');
  if (choice.value || !choice.canChange) return null;
  return <ShowHiddenFileButton className={className} inFooter={inFooter} />;
}

function ShowHiddenFileButton({
  className,
  inFooter,
}: Pick<NotInSidebarIndicatorProps, 'className'> & { inFooter: boolean }) {
  const { t } = useLingui();
  const choice = useSetting('files.showHidden', filesSettingNotice(t`Hidden files`));

  return (
    <div
      data-testid="not-in-sidebar-indicator"
      className={cn(
        'flex items-center gap-1.5',
        inFooter ? 'min-w-0' : 'text-muted-foreground/70 text-xs',
        className,
      )}
    >
      <EyeOff aria-hidden="true" className="size-3.5 shrink-0" />
      <span className={inFooter ? 'truncate' : 'whitespace-nowrap'}>{t`Not in sidebar`}</span>
      <Button
        variant={inFooter ? 'link-muted' : 'outline'}
        size="sm"
        className={
          inFooter
            ? 'h-6 rounded-sm px-1 text-[length:inherit] underline focus-visible:ring-inset focus-visible:outline-hidden'
            : 'h-5 rounded-sm px-1.5 font-normal text-2xs text-muted-foreground hover:text-foreground'
        }
        onClick={() => choice.set(true)}
        aria-label={t`Show hidden files`}
        title={t`Show hidden files`}
        data-testid="not-in-sidebar-flip-hidden-files"
      >
        {t`Hidden files`}
      </Button>
    </div>
  );
}
