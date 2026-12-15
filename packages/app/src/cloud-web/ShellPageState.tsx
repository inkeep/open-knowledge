import { Trans } from '@lingui/react/macro';
import type { ReactNode } from 'react';
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/base-empty';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import { ArrivalHeading } from './ArrivalHeading';
import type { Arrival } from './brain-switch';
import { ShellPage, ShellPageColumn } from './ShellPage';

const UNOPENED_ARRIVAL: Arrival = { kind: 'unopened' };

export function ShellPageLoading({ className }: { className?: string }) {
  return (
    <ShellPage className={cn('gap-4 p-12', className)}>
      <span className="sr-only">
        <Trans>Loading</Trans>
      </span>
      <Skeleton className="h-8 w-64" />
      <Skeleton className="h-4 w-48" />
    </ShellPage>
  );
}

export function ShellSignedOutPage({ children }: { children: ReactNode }) {
  return (
    <ShellPage className="overflow-y-auto">
      <ShellPageColumn className="gap-8">{children}</ShellPageColumn>
    </ShellPage>
  );
}

export function ShellPageState({
  icon,
  arrivalPath,
  title,
  description,
  announcement,
  unopened = false,
  children,
}: {
  icon: ReactNode;
  arrivalPath: string | null;
  title: ReactNode;
  description?: ReactNode;
  announcement?: 'alert' | 'status';
  unopened?: boolean;
  children?: ReactNode;
}) {
  return (
    <ShellPage className="items-center justify-center-safe overflow-y-auto">
      <Empty role={announcement === 'alert' ? 'alert' : undefined}>
        <EmptyHeader role={announcement === 'status' ? 'status' : undefined}>
          <EmptyMedia
            variant="icon"
            // oxlint-disable-next-line shadcn/no-restyle -- Large page-state icon. EmptyMedia has no large icon variant yet.
            className="size-11 rounded-xl text-muted-foreground [&_svg:not([class*='size-'])]:size-5.5"
          >
            {icon}
          </EmptyMedia>
          <EmptyTitle
            render={
              <ArrivalHeading
                brainPath={arrivalPath}
                arrival={unopened ? UNOPENED_ARRIVAL : undefined}
              />
            }
            // oxlint-disable-next-line shadcn/no-restyle -- Page-state title is a focusable page heading. EmptyTitle has no large size or focus treatment yet.
            className="font-semibold text-lg outline-none wrap-anywhere **:data-[slot=entity-name]:font-bold"
          >
            {title}
          </EmptyTitle>
          {description === undefined ? null : <EmptyDescription>{description}</EmptyDescription>}
        </EmptyHeader>
        {children === undefined ? null : <EmptyContent>{children}</EmptyContent>}
      </Empty>
    </ShellPage>
  );
}
