import type { ComponentProps, ReactNode } from 'react';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableCaption, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { cn } from '@/lib/utils';
import { SettingsSearchLoading } from '@/settings/search/settings-search';
import { SETTINGS_GROUP_CLASS } from './settings-row-classes';

export function SettingsTableSkeleton({ avatars = false }: { readonly avatars?: boolean }) {
  return (
    <SettingsSearchLoading>
      <TableSkeleton avatars={avatars} />
    </SettingsSearchLoading>
  );
}

function TableSkeleton({ avatars }: { readonly avatars: boolean }) {
  return (
    <div className={SETTINGS_GROUP_CLASS}>
      <div className="flex h-10 items-center px-4">
        <Skeleton className="h-3 w-16" />
      </div>
      {['first', 'second', 'third'].map((row) => (
        <div key={row} className="flex min-h-16 items-center gap-3 px-4 py-3">
          {avatars ? <Skeleton className="size-7 rounded-full" /> : null}
          <div className="flex flex-col gap-1.5">
            <Skeleton className="h-4 w-32" />
            <Skeleton className="h-3 w-44" />
          </div>
        </div>
      ))}
    </div>
  );
}

export function SettingsTable({
  caption,
  className,
  children,
}: {
  readonly caption: ReactNode;
  readonly className?: string;
  readonly children: ReactNode;
}) {
  return (
    <Table
      className={className}
      // oxlint-disable-next-line shadcn/no-restyle -- Settings tables sit in an outlined box like the other settings lists. Table has no outlined variant yet.
      containerClassName="rounded-lg border"
    >
      <TableCaption className="sr-only">{caption}</TableCaption>
      {children}
    </Table>
  );
}

export function SettingsTableHeader({ children }: { readonly children: ReactNode }) {
  return (
    <TableHeader>
      <TableRow noHover>{children}</TableRow>
    </TableHeader>
  );
}

export function SettingsTableHead({ className, ...props }: ComponentProps<typeof TableHead>) {
  return (
    <TableHead
      // oxlint-disable-next-line shadcn/no-restyle -- Settings table headings use regular weight. TableHead has no regular-weight variant yet.
      className={cn('font-normal', className)}
      {...props}
    />
  );
}

export function SettingsTableActionsHead({
  className,
  children,
}: {
  readonly className?: string;
  readonly children: ReactNode;
}) {
  return (
    <TableHead className={className}>
      <span className="sr-only">{children}</span>
    </TableHead>
  );
}
