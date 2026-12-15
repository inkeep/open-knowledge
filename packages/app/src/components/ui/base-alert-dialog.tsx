'use client';

import { AlertDialog as AlertDialogPrimitive } from '@base-ui/react/alert-dialog';
import type * as React from 'react';
import { Button } from '@/components/ui/base-button';
import { ElectronDragStrip, electronDragBandClearance } from '@/components/ui/electron-drag-strip';
import { cn } from '@/lib/utils';
import { DismissOnCloseRequest } from './dismiss-on-close-request';
import { SURFACE_EDGE_CLASSES } from './surface-edge';
import { TOAST_ROOM_CLASSES } from './toast-room';

type AlertDialogStyleProps<Props> = Omit<Props, 'className'> & { className?: string };

function AlertDialog({ ...props }: AlertDialogPrimitive.Root.Props) {
  return <AlertDialogPrimitive.Root data-slot="alert-dialog" {...props} />;
}

type AlertDialogSize = 'default' | 'xl' | '4xl';

function AlertDialogContent({
  className,
  portalClassName,
  size = 'default',
  ...props
}: AlertDialogStyleProps<AlertDialogPrimitive.Popup.Props> & {
  readonly size?: AlertDialogSize;
  readonly portalClassName?: string;
}) {
  return (
    <AlertDialogPrimitive.Portal data-slot="alert-dialog-portal" className={portalClassName}>
      <AlertDialogPrimitive.Backdrop
        data-slot="alert-dialog-overlay"
        forceRender
        className="fixed inset-0 isolate z-50 bg-black/10 duration-100 supports-backdrop-filter:backdrop-blur-xs [-webkit-app-region:no-drag] data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0 motion-reduce:data-open:animate-none motion-reduce:data-closed:animate-none motion-reduce:duration-0"
      />
      <ElectronDragStrip testId="alert-dialog-drag-strip" />
      <DismissOnCloseRequest />
      <AlertDialogPrimitive.Popup
        data-slot="alert-dialog-content"
        className={cn(
          'fixed left-1/2 z-50 flex w-full max-w-[calc(100%-1rem)] -translate-x-1/2 -translate-y-1/2 flex-col gap-6 overflow-hidden rounded-xl bg-popover p-6 text-sm text-popover-foreground ring-1 ring-foreground/10 duration-100 outline-none [-webkit-app-region:no-drag] data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95 motion-reduce:data-open:animate-none motion-reduce:data-closed:animate-none motion-reduce:duration-0',
          TOAST_ROOM_CLASSES,
          size === '4xl' ? 'sm:max-w-4xl' : size === 'xl' ? 'sm:max-w-xl' : 'sm:max-w-sm',
          SURFACE_EDGE_CLASSES,
          electronDragBandClearance(),
          className,
        )}
        {...props}
      />
    </AlertDialogPrimitive.Portal>
  );
}

function AlertDialogHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="alert-dialog-header"
      className={cn('flex shrink-0 flex-col gap-4', className)}
      {...props}
    />
  );
}

function AlertDialogBody({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="alert-dialog-body"
      className={cn(
        '-mx-6 -my-1 min-h-0 flex-1 overflow-y-auto px-6 py-1 subtle-scrollbar scroll-fade-mask',
        className,
      )}
      {...props}
    />
  );
}

function AlertDialogFooter({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="alert-dialog-footer"
      className={cn(
        '-mx-6 -mb-6 flex shrink-0 flex-col-reverse gap-2 rounded-b-xl border-t bg-muted/50 px-6 py-4 sm:flex-row sm:justify-end',
        '[&_[data-slot=button]]:font-mono [&_[data-slot=button]]:uppercase',
        className,
      )}
      {...props}
    />
  );
}

function AlertDialogTitle({
  className,
  multiline = false,
  ...props
}: AlertDialogStyleProps<AlertDialogPrimitive.Title.Props> & { readonly multiline?: boolean }) {
  return (
    <AlertDialogPrimitive.Title
      data-slot="alert-dialog-title"
      className={cn(
        'font-heading text-base leading-none font-medium **:data-[slot=entity-name]:font-semibold',
        multiline && 'leading-snug wrap-anywhere',
        className,
      )}
      {...props}
    />
  );
}

function AlertDialogDescription({
  className,
  ...props
}: AlertDialogStyleProps<AlertDialogPrimitive.Description.Props>) {
  return (
    <AlertDialogPrimitive.Description
      data-slot="alert-dialog-description"
      className={cn('text-sm text-muted-foreground', className)}
      {...props}
    />
  );
}

function AlertDialogCancel({
  variant = 'outline',
  size = 'default',
  ...props
}: AlertDialogStyleProps<AlertDialogPrimitive.Close.Props> &
  Pick<React.ComponentProps<typeof Button>, 'variant' | 'size'>) {
  return (
    <AlertDialogPrimitive.Close render={<Button variant={variant} size={size} />} {...props} />
  );
}

function AlertDialogAction({ ...props }: React.ComponentProps<typeof Button>) {
  return <Button {...props} />;
}

export type { AlertDialogSize };
export {
  AlertDialog,
  AlertDialogAction,
  AlertDialogBody,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
};
