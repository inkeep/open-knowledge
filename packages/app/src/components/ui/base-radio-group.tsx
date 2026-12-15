'use client';

import { Radio as RadioPrimitive } from '@base-ui/react/radio';
import { RadioGroup as RadioGroupPrimitive } from '@base-ui/react/radio-group';
import { cn } from '@/lib/utils';

type RadioStyleProps<Props> = Omit<Props, 'className'> & { className?: string };

function SegmentedRadioGroup<Value extends string | null>({
  className,
  ...props
}: RadioStyleProps<RadioGroupPrimitive.Props<Value>>) {
  return (
    <RadioGroupPrimitive<Value>
      data-slot="segmented-radio-group"
      className={cn(
        'inline-flex w-fit items-center gap-1 rounded-lg bg-muted p-0.5 dark:bg-background',
        className,
      )}
      {...props}
    />
  );
}

function SegmentedRadioItem({
  className,
  ...props
}: RadioStyleProps<RadioPrimitive.Root.Props<string>>) {
  return (
    <RadioPrimitive.Root<string>
      data-slot="segmented-radio-item"
      className={cn(
        'inline-flex h-7 min-w-7 cursor-default items-center justify-center rounded-[min(var(--radius-md),12px)] px-2.5 text-1sm font-medium whitespace-nowrap text-foreground/60 transition-all outline-none select-none hover:bg-muted-foreground/10 hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-offset-2 forced-colors:focus-visible:outline-solid data-checked:bg-background data-checked:text-foreground data-checked:shadow-sm data-disabled:pointer-events-none data-disabled:opacity-50 dark:data-checked:bg-muted',
        className,
      )}
      {...props}
    />
  );
}

function CardRadioGroup<Value extends string | null>({
  className,
  ...props
}: RadioStyleProps<RadioGroupPrimitive.Props<Value>>) {
  return (
    <RadioGroupPrimitive<Value>
      data-slot="card-radio-group"
      className={cn(
        'grid w-full grid-cols-[repeat(auto-fit,minmax(min(9rem,30%),1fr))] gap-3 max-sm:gap-2',
        className,
      )}
      {...props}
    />
  );
}

function CardRadioItem({
  className,
  ...props
}: RadioStyleProps<RadioPrimitive.Root.Props<string>>) {
  return (
    <RadioPrimitive.Root<string>
      data-slot="card-radio-item"
      className={cn(
        'group/card-radio relative flex cursor-pointer flex-col gap-2 rounded-lg border border-border bg-card/50 p-2 text-start outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-offset-2 forced-colors:focus-visible:outline-solid data-checked:border-primary data-checked:bg-primary/5 data-disabled:cursor-not-allowed data-disabled:opacity-50',
        className,
      )}
      {...props}
    />
  );
}

function RadioGroup<Value extends string | null>({
  className,
  ...props
}: RadioStyleProps<RadioGroupPrimitive.Props<Value>>) {
  return (
    <RadioGroupPrimitive<Value>
      data-slot="radio-group"
      className={cn('grid w-full gap-2', className)}
      {...props}
    />
  );
}

function RowRadioGroup<Value extends string | null>({
  className,
  ...props
}: RadioStyleProps<RadioGroupPrimitive.Props<Value>>) {
  return (
    <RadioGroupPrimitive<Value>
      data-slot="row-radio-group"
      className={cn('grid w-full divide-y divide-border', className)}
      {...props}
    />
  );
}

function RadioGroupItem({
  className,
  ...props
}: RadioStyleProps<RadioPrimitive.Root.Props<string>>) {
  return (
    <RadioPrimitive.Root<string>
      data-slot="radio-group-item"
      className={cn(
        'group/radio-group-item peer relative flex aspect-square size-4 shrink-0 rounded-full border border-input outline-none after:absolute after:-inset-x-3 after:-inset-y-2 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-offset-2 forced-colors:focus-visible:outline-solid data-disabled:cursor-not-allowed data-disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 aria-invalid:aria-checked:border-primary dark:bg-input/30 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 data-checked:border-primary data-checked:bg-primary data-checked:text-primary-foreground dark:data-checked:bg-primary',
        className,
      )}
      {...props}
    >
      <RadioPrimitive.Indicator
        data-slot="radio-group-indicator"
        className="flex size-4 items-center justify-center"
      >
        <span className="absolute top-1/2 left-1/2 size-2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-primary-foreground" />
      </RadioPrimitive.Indicator>
    </RadioPrimitive.Root>
  );
}

export {
  CardRadioGroup,
  CardRadioItem,
  RadioGroup,
  RadioGroupItem,
  RowRadioGroup,
  SegmentedRadioGroup,
  SegmentedRadioItem,
};
