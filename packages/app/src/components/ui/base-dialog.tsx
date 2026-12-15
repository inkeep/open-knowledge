'use client';

import { Dialog as DialogPrimitive } from '@base-ui/react/dialog';
import { Trans } from '@lingui/react/macro';
import { XIcon } from 'lucide-react';
import type * as React from 'react';
import { useEffect } from 'react';
import { Button } from '@/components/ui/base-button';
import { ElectronDragStrip, electronDragBandClearance } from '@/components/ui/electron-drag-strip';
import { useParkedOverlayContainer } from '@/lib/activity-park';
import { cn } from '@/lib/utils';
import { DismissOnCloseRequest } from './dismiss-on-close-request';
import { escapeHandledAbove, watchEscapesHandledAbove } from './escape-handled-above';
import { SURFACE_EDGE_CLASSES } from './surface-edge';
import { TOAST_ROOM_CLASSES } from './toast-room';

type DialogStyleProps<Props> = Omit<Props, 'className'> & { className?: string };

function Dialog({ onOpenChange, ...props }: DialogPrimitive.Root.Props) {
  return (
    <DialogPrimitive.Root
      data-slot="dialog"
      onOpenChange={(open, details) => {
        if (!open && details.reason === 'escape-key' && escapeHandledAbove(details.event)) {
          details.cancel();
          details.allowPropagation();
          return;
        }
        onOpenChange?.(open, details);
      }}
      {...props}
    />
  );
}

function DialogTrigger({ ...props }: DialogPrimitive.Trigger.Props) {
  return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />;
}

function DialogContent({
  className,
  children,
  closeDisabled = false,
  showCloseButton = true,
  overlayClassName,
  ...props
}: DialogStyleProps<DialogPrimitive.Popup.Props> & {
  readonly closeDisabled?: boolean;
  readonly showCloseButton?: boolean;
  readonly overlayClassName?: string;
}) {
  const parkedOverlayContainer = useParkedOverlayContainer();
  useEffect(() => watchEscapesHandledAbove(document), []);
  return (
    <DialogPrimitive.Portal data-slot="dialog-portal" container={parkedOverlayContainer}>
      <DialogPrimitive.Backdrop
        data-slot="dialog-overlay"
        forceRender
        className={cn(
          'fixed inset-0 isolate z-50 bg-black/10 duration-100 supports-backdrop-filter:backdrop-blur-xs [-webkit-app-region:no-drag] data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0 motion-reduce:data-open:animate-none motion-reduce:data-closed:animate-none motion-reduce:duration-0',
          overlayClassName,
        )}
      />
      <ElectronDragStrip testId="dialog-drag-strip" />
      <DismissOnCloseRequest />
      <DialogPrimitive.Popup
        data-slot="dialog-content"
        className={cn(
          'fixed left-1/2 z-50 flex w-full max-w-[calc(100%-1rem)] -translate-x-1/2 -translate-y-1/2 flex-col gap-6 overflow-hidden rounded-xl bg-popover p-6 text-sm text-popover-foreground ring-1 ring-foreground/10 duration-100 outline-none sm:max-w-sm [-webkit-app-region:no-drag] data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95 motion-reduce:data-open:animate-none motion-reduce:data-closed:animate-none motion-reduce:duration-0',
          TOAST_ROOM_CLASSES,
          SURFACE_EDGE_CLASSES,
          electronDragBandClearance(),
          className,
        )}
        {...props}
      >
        {children}
        {showCloseButton ? (
          <DialogPrimitive.Close
            data-slot="dialog-close"
            disabled={closeDisabled}
            render={
              <Button
                variant="ghost"
                className="absolute top-2 right-2"
                size="icon-sm"
                onMouseDown={(event) => event.preventDefault()}
              />
            }
          >
            <XIcon />
            <span className="sr-only">
              <Trans>Close</Trans>
            </span>
          </DialogPrimitive.Close>
        ) : null}
      </DialogPrimitive.Popup>
    </DialogPrimitive.Portal>
  );
}

function DialogHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="dialog-header"
      className={cn('flex shrink-0 flex-col gap-4', className)}
      {...props}
    />
  );
}

function DialogBody({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="dialog-body"
      className={cn(
        '-mx-6 -my-1 min-h-0 flex-1 overflow-y-auto px-6 py-1 subtle-scrollbar scroll-fade-mask',
        className,
      )}
      {...props}
    />
  );
}

function DialogFooter({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="dialog-footer"
      className={cn(
        '-mx-6 -mb-6 flex shrink-0 flex-col-reverse gap-2 rounded-b-xl border-t bg-muted/50 px-6 py-4 sm:flex-row sm:justify-end',
        '[&_button]:font-mono [&_button]:uppercase',
        '[&_[data-slot=button]]:font-mono [&_[data-slot=button]]:uppercase',
        className,
      )}
      {...props}
    />
  );
}

function DialogTitle({
  multiline = false,
  className,
  ...props
}: DialogStyleProps<DialogPrimitive.Title.Props> & { readonly multiline?: boolean }) {
  return (
    <DialogPrimitive.Title
      data-slot="dialog-title"
      className={cn(
        'font-heading text-base font-medium **:data-[slot=entity-name]:font-semibold',
        multiline ? '-my-0.75 leading-snug wrap-anywhere' : 'leading-none',
        className,
      )}
      {...props}
    />
  );
}

function DialogDescription({
  className,
  ...props
}: DialogStyleProps<DialogPrimitive.Description.Props>) {
  return (
    <DialogPrimitive.Description
      data-slot="dialog-description"
      className={cn(
        'text-sm text-muted-foreground *:[a]:underline *:[a]:underline-offset-3 *:[a]:hover:text-foreground',
        className,
      )}
      {...props}
    />
  );
}

function DialogCancel({
  variant = 'outline',
  size = 'default',
  ...props
}: DialogStyleProps<DialogPrimitive.Close.Props> &
  Pick<React.ComponentProps<typeof Button>, 'variant' | 'size'>) {
  return <DialogPrimitive.Close render={<Button variant={variant} size={size} />} {...props} />;
}

function DialogAction({ ...props }: React.ComponentProps<typeof Button>) {
  return <Button {...props} />;
}

export {
  Dialog,
  DialogAction,
  DialogBody,
  DialogCancel,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
};
