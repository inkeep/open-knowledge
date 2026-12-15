import type { ComponentType, ReactNode, Ref } from 'react';
import { Button } from '@/components/ui/base-button';

export function EmptyHomeCards({ children }: { children: ReactNode }) {
  return (
    <div className="grid w-full gap-2.5 sm:auto-cols-[minmax(0,13.5rem)] sm:grid-flow-col sm:justify-center">
      {children}
    </div>
  );
}

export function EmptyHomeCard({
  icon: Icon,
  title,
  description,
  onClick,
  ref,
}: {
  icon: ComponentType<{ className?: string; 'aria-hidden'?: boolean | 'true' }>;
  title: ReactNode;
  description: ReactNode;
  onClick: () => void;
  ref?: Ref<HTMLButtonElement>;
}) {
  return (
    <Button
      ref={ref}
      type="button"
      variant="outline"
      onClick={onClick}
      className="h-auto flex-col items-start justify-start gap-1 whitespace-normal rounded-[10px] border-border bg-card px-3.5 pt-3.5 pb-4 text-start font-normal transition-[background-color,border-color] duration-120 hover:border-foreground/15 hover:bg-card-hover dark:border-border dark:bg-card dark:hover:border-border dark:hover:bg-card-hover"
    >
      <Icon aria-hidden="true" className="mb-3 size-3.75 text-muted-foreground sm:mb-5.5" />
      <span className="font-medium text-[13.5px] text-foreground">{title}</span>
      <span className="text-[12.5px] text-muted-foreground leading-[1.45]">{description}</span>
    </Button>
  );
}
