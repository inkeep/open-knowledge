import { useLingui } from '@lingui/react/macro';
import { type ReactNode, type RefObject, useEffect, useRef } from 'react';
import OkIcon from '@/components/icons/ok.svg?react';
import { PageHelpMenu } from '@/components/PageHelpMenu';
import { Spinner } from '@/components/ui/spinner';
import { isOkDesktopHost } from '@/lib/ok-desktop-host';
import { cn } from '@/lib/utils';

export function noArrival(): boolean {
  return false;
}

export function SetupShell({
  title,
  description,
  accountMenu,
  focusTitle = false,
  takeArrival = noArrival,
  headingRef,
  backAction,
  testId = 'setup-workspace',
  embedded = false,
  children,
}: {
  title: ReactNode;
  description?: ReactNode;
  accountMenu?: ReactNode;
  focusTitle?: boolean;
  takeArrival?: () => boolean;
  headingRef?: RefObject<HTMLHeadingElement | null>;
  backAction?: ReactNode;
  testId?: string;
  embedded?: boolean;
  children: ReactNode;
}) {
  const ownHeading = useRef<HTMLHeadingElement>(null);
  const heading = headingRef ?? ownHeading;
  useEffect(() => {
    if (takeArrival() || focusTitle) heading.current?.focus();
  }, [focusTitle, takeArrival, heading]);
  const Frame = embedded ? 'div' : 'main';
  return (
    <Frame
      className={
        embedded
          ? 'relative flex w-full justify-center text-foreground'
          : 'relative flex min-h-screen w-full justify-center overflow-y-auto bg-primary-foreground px-6 py-12 text-foreground dark:bg-background'
      }
    >
      {backAction !== undefined ? (
        <div
          className={cn(
            'absolute start-[calc(var(--ok-titlebar-reserve-left,0.875rem)+0.625rem)] rtl:start-[calc(var(--ok-titlebar-reserve-right,0.875rem)+0.625rem)]',
            isOkDesktopHost()
              ? 'top-0 flex h-[var(--ok-app-header-height,2.75rem)] items-center'
              : 'top-4',
          )}
        >
          {backAction}
        </div>
      ) : null}
      {embedded ? null : <PageHelpMenu />}
      <div className="my-auto flex w-full max-w-md flex-col gap-6" data-testid={testId}>
        <div className="flex flex-col gap-4">
          <OkIcon className="size-12" />
          <div className="flex flex-col gap-1">
            <h1
              ref={heading}
              tabIndex={-1}
              className="font-medium text-2xl tracking-tight outline-none wrap-break-word"
            >
              {title}
            </h1>
            {description}
            {accountMenu}
          </div>
        </div>
        {children}
      </div>
    </Frame>
  );
}

export function SetupLoading() {
  const { t } = useLingui();
  return (
    <SetupShell title={t`Set up your workspace`}>
      <Spinner className="size-5" data-testid="setup-loading" />
    </SetupShell>
  );
}
