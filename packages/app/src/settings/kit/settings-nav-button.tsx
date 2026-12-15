import { useRender } from '@base-ui/react/use-render';
import type { VariantProps } from 'class-variance-authority';
import { ChevronRightIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { buttonVariants } from '@/components/ui/base-button';
import { cn } from '@/lib/utils';

type NavButtonStyle = VariantProps<typeof buttonVariants>;

export function SettingsNavChevron() {
  return <ChevronRightIcon aria-hidden="true" data-icon="inline-end" className="rtl:rotate-180" />;
}

export function SettingsNavButton({
  render,
  children,
  className,
  variant = 'outline-mono',
  size = 'sm',
}: {
  readonly render: NonNullable<useRender.ComponentProps<'a'>['render']>;
  readonly children: ReactNode;
  readonly className?: string;
  readonly variant?: NavButtonStyle['variant'];
  readonly size?: NavButtonStyle['size'];
}) {
  return useRender({
    defaultTagName: 'a',
    render,
    props: {
      className: cn(buttonVariants({ variant, size }), className),
      children: (
        <>
          {children}
          <SettingsNavChevron />
        </>
      ),
    },
  });
}
