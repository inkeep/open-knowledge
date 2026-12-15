import type { ComponentProps } from 'react';
import { cn } from '@/lib/utils';

export const SHELL_PAGE_CARD_CLASS =
  'relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-xl bg-background shadow-card max-sm:pointer-coarse:rounded-none max-sm:pointer-coarse:shadow-none';

export function ShellPageFrame({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      data-slot="shell-page-frame"
      className={cn(
        'flex h-full min-h-0 w-full flex-col px-2 pb-2 in-data-shell-page-gutters:px-0 max-sm:pointer-coarse:p-0',
        className,
      )}
      {...props}
    />
  );
}

export function ShellPageColumn({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      data-slot="shell-page-column"
      className={cn('mx-auto flex w-full max-w-3xl flex-col px-4 py-6 sm:px-6 sm:py-12', className)}
      {...props}
    />
  );
}

export function ShellPageCard({ className, ...props }: ComponentProps<'main'>) {
  return (
    <main
      data-slot="shell-page"
      className={cn(SHELL_PAGE_CARD_CLASS, 'subtle-scrollbar', className)}
      {...props}
    />
  );
}

export function ShellPage(props: ComponentProps<'main'>) {
  return (
    <ShellPageFrame>
      <ShellPageCard {...props} />
    </ShellPageFrame>
  );
}

export function focusLeftOnShellPage(): boolean {
  const focused = document.activeElement;
  return (
    focused === null ||
    focused === document.body ||
    focused.closest('[data-slot="shell-page"]') !== null
  );
}
