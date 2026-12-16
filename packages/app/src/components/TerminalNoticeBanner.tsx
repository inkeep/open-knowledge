import { useLingui } from '@lingui/react/macro';
import { X } from 'lucide-react';
import { createContext, type ReactNode, use } from 'react';
import { Button } from '@/components/ui/base-button';
import { cn } from '@/lib/utils';

const TERMINAL_NOTICE_CHROME_CLASS =
  'gap-3 border-border border-b bg-muted px-3 py-2 text-foreground text-xs';

export const FocusLostFromBanner = createContext<() => void>(() => {});

export function TerminalBannerStack({
  children,
  onFocusLost,
}: {
  readonly children: ReactNode;
  readonly onFocusLost: () => void;
}) {
  return (
    <FocusLostFromBanner value={onFocusLost}>
      <div className="subtle-scrollbar scroll-fade-mask-bottom min-h-0 overflow-y-auto">
        {children}
      </div>
    </FocusLostFromBanner>
  );
}

interface TerminalNoticeBannerProps {
  readonly testId: string;
  readonly children: ReactNode;
  readonly icon?: ReactNode;
  readonly action?: ReactNode;
  readonly onDismiss?: () => void;
}

export function TerminalNoticeBanner({
  testId,
  children,
  icon,
  action,
  onDismiss,
}: TerminalNoticeBannerProps) {
  const { t } = useLingui();
  const onFocusLost = use(FocusLostFromBanner);

  function reportFocusLostOnRemoval(banner: HTMLDivElement) {
    return () => {
      const doc = banner.ownerDocument;
      if (!banner.contains(doc.activeElement)) return;
      queueMicrotask(() => {
        if (banner.isConnected) return;
        if (doc.activeElement === null || doc.activeElement === doc.body) onFocusLost();
      });
    };
  }

  return (
    <div
      ref={reportFocusLostOnRemoval}
      role="status"
      data-testid={testId}
      className={cn('flex shrink-0 items-center', TERMINAL_NOTICE_CHROME_CLASS)}
    >
      {icon}
      <p className="min-w-0 flex-1">{children}</p>
      {action}
      {onDismiss ? (
        <Button
          size="icon"
          variant="ghost"
          aria-label={t`Dismiss`}
          className="size-6 shrink-0"
          onClick={onDismiss}
        >
          <X aria-hidden="true" className="size-4" />
        </Button>
      ) : null}
    </div>
  );
}
