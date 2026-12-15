import { mergeProps } from '@base-ui/react/merge-props';
import { useRender } from '@base-ui/react/use-render';
import type { VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';
import { badgeVariants } from './badge-variants';

type BadgeVariants = VariantProps<typeof badgeVariants>;
type BadgeState = {
  readonly slot: 'badge';
  readonly variant: Exclude<BadgeVariants['variant'], undefined>;
  readonly size: Exclude<BadgeVariants['size'], undefined>;
};

function Badge({
  className,
  variant = 'default',
  size = 'default',
  render,
  ...props
}: useRender.ComponentProps<'span', BadgeState> & BadgeVariants) {
  const state: BadgeState = { slot: 'badge', variant, size };
  return useRender({
    defaultTagName: 'span',
    props: mergeProps<'span'>(
      { className: cn(badgeVariants({ variant, size }), className) },
      props,
    ),
    render,
    state,
  });
}

export { Badge, badgeVariants };
