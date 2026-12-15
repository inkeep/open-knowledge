import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/base-empty';
import { cn } from '@/lib/utils';

export function SettingsEmpty({
  icon: Icon,
  title,
  description,
  action,
  align = 'center',
  'aria-hidden': ariaHidden,
}: {
  readonly icon: LucideIcon;
  readonly title: ReactNode;
  readonly description: ReactNode;
  readonly action?: ReactNode;
  readonly align?: 'center' | 'start';
  readonly 'aria-hidden'?: true;
}) {
  return (
    <Empty
      aria-hidden={ariaHidden}
      className={cn('border', align === 'start' && 'items-start text-start')}
    >
      <EmptyHeader className={align === 'start' ? 'max-w-none items-start' : undefined}>
        <EmptyMedia variant="icon">
          <Icon aria-hidden="true" />
        </EmptyMedia>
        <EmptyTitle>{title}</EmptyTitle>
        <EmptyDescription>{description}</EmptyDescription>
      </EmptyHeader>
      {action === undefined ? null : (
        <EmptyContent className={align === 'start' ? 'max-w-none items-start' : undefined}>
          {action}
        </EmptyContent>
      )}
    </Empty>
  );
}
