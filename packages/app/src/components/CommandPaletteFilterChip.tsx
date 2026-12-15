import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { Button } from '@/components/ui/base-button';
import { cn } from '@/lib/utils.ts';

export function PaletteFilterChip({
  icon: Icon,
  active,
  testId,
  onToggle,
  children,
}: {
  icon: LucideIcon;
  active?: boolean;
  testId: string;
  onToggle: () => void;
  children: ReactNode;
}) {
  return (
    <Button
      variant="ghost"
      size="xs"
      onClick={onToggle}
      data-testid={testId}
      data-active={active === true}
      aria-pressed={active}
      className={cn(
        'h-auto gap-1.5 rounded-full border px-2.5 py-1 font-medium',
        active
          ? 'border-primary/30 bg-primary/10 text-primary hover:bg-primary/10 hover:text-primary'
          : 'border-border text-muted-foreground hover:bg-accent hover:text-accent-foreground',
      )}
    >
      <Icon className="size-3.5" />
      <span>{children}</span>
    </Button>
  );
}
