'use client';

import { Button as ButtonPrimitive } from '@base-ui/react/button';
import type { VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';
import { buttonVariants } from './button-variants';

type ButtonStyleProps<Props> = Omit<Props, 'className'> & { className?: string };

function Button({
  className,
  variant = 'default',
  size = 'default',
  ...props
}: ButtonStyleProps<ButtonPrimitive.Props> & VariantProps<typeof buttonVariants>) {
  const outOfTabOrder =
    props.disabled === true &&
    props.focusableWhenDisabled !== true &&
    props.nativeButton !== false &&
    props.tabIndex === undefined;
  return (
    <ButtonPrimitive
      data-slot="button"
      data-variant={variant}
      data-size={size}
      className={cn(
        buttonVariants({ variant, size }),
        'data-disabled:pointer-events-none data-disabled:opacity-50',
        className,
      )}
      {...props}
      {...(outOfTabOrder ? { tabIndex: undefined } : {})}
    />
  );
}

export { Button, buttonVariants };
