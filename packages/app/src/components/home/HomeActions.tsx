import type { ComponentType, ReactNode, Ref } from 'react';
import { Button } from '@/components/ui/base-button';

export function HomeActions({ children }: { children: ReactNode }) {
  return <div className="flex flex-wrap justify-center gap-2">{children}</div>;
}

export function HomeAction({
  icon: Icon,
  onClick,
  ref,
  children,
}: {
  icon: ComponentType<{ className?: string; 'aria-hidden'?: boolean | 'true' }>;
  onClick: () => void;
  ref?: Ref<HTMLButtonElement>;
  children: ReactNode;
}) {
  return (
    <Button
      ref={ref}
      type="button"
      variant="outline"
      onClick={onClick}
      className="h-8.5 pointer-coarse:h-10 gap-1.75 rounded-[9px] border-border bg-card px-3 font-medium text-[13.5px] shadow-none hover:bg-card-hover dark:bg-card dark:hover:bg-card-hover"
    >
      <Icon aria-hidden="true" className="size-3.75 text-muted-foreground" />
      {children}
    </Button>
  );
}
