import { useLingui } from '@lingui/react/macro';
import { Button } from '@/components/ui/base-button';

interface TerminalRefusalNoticeProps {
  readonly onClose?: () => void;
}

export function TerminalRefusalNotice({ onClose }: TerminalRefusalNoticeProps) {
  const { t } = useLingui();

  return (
    <div
      role="alert"
      className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 bg-background/90 p-6 text-center text-foreground"
    >
      <p className="max-w-sm text-sm">
        {t`There's no brain folder for this window, so a terminal can't start here.`}
      </p>
      {onClose ? (
        <Button size="sm" variant="secondary" onClick={onClose}>
          {t`Close terminal`}
        </Button>
      ) : null}
    </div>
  );
}
