'use client';

import { Field as FieldPrimitive } from '@base-ui/react/field';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';

type FieldStyleProps<Props> = Omit<Props, 'className'> & { className?: string };

function Field({ className, ...props }: FieldStyleProps<FieldPrimitive.Root.Props>) {
  return (
    <FieldPrimitive.Root
      data-slot="field"
      className={cn('group/field flex w-full flex-col gap-1.5', className)}
      {...props}
    />
  );
}

function FieldLabel({ className, ...props }: FieldStyleProps<FieldPrimitive.Label.Props>) {
  return (
    <FieldPrimitive.Label
      data-slot="field-label"
      className={cn(
        'w-fit text-sm leading-snug font-medium select-none group-data-disabled/field:opacity-50 group-data-invalid/field:text-destructive',
        className,
      )}
      {...props}
    />
  );
}

function FieldDescription({
  className,
  ...props
}: FieldStyleProps<FieldPrimitive.Description.Props>) {
  return (
    <FieldPrimitive.Description
      data-slot="field-description"
      className={cn('text-1sm leading-normal text-muted-foreground', className)}
      {...props}
    />
  );
}

function FieldError({ className, ...props }: FieldStyleProps<FieldPrimitive.Error.Props>) {
  return (
    <FieldPrimitive.Error
      data-slot="field-error"
      role="alert"
      className={cn('text-sm text-destructive', className)}
      {...props}
    />
  );
}

function FieldItem({ className, ...props }: FieldStyleProps<FieldPrimitive.Item.Props>) {
  return (
    <FieldPrimitive.Item data-slot="field-item" className={cn('contents', className)} {...props} />
  );
}

function FieldControl({ className, ...props }: FieldStyleProps<FieldPrimitive.Control.Props>) {
  return (
    <FieldPrimitive.Control
      data-slot="field-control"
      render={<Input className={cn('h-8 text-sm pointer-coarse:text-base', className)} />}
      {...props}
    />
  );
}

export { Field, FieldControl, FieldDescription, FieldError, FieldItem, FieldLabel };
