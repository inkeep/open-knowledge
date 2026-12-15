import type { ReactNode } from 'react';
import { hasDistinctPersonDetail } from '@/lib/person-detail';
import { cn } from '@/lib/utils';

const PERSON_TEXT_CLASS = 'max-sm:whitespace-normal max-sm:wrap-anywhere sm:truncate';

export function SettingsPersonCell({
  avatar,
  name,
  tag,
  detail,
  muted = false,
}: {
  readonly avatar: ReactNode;
  readonly name: string;
  readonly tag: ReactNode;
  readonly detail: string;
  readonly muted?: boolean;
}) {
  return (
    <div className="flex min-w-0 items-center gap-3">
      <span aria-hidden="true" className={cn('flex shrink-0', muted && 'opacity-60 grayscale')}>
        {avatar}
      </span>
      <div className="flex min-h-[2lh] min-w-0 flex-col justify-center">
        <span className="flex items-center gap-x-2 max-sm:flex-wrap">
          <span
            title={name}
            className={cn('font-medium', PERSON_TEXT_CLASS, muted && 'text-muted-foreground')}
          >
            {name}
          </span>
          {tag}
        </span>
        {hasDistinctPersonDetail(name, detail) && (
          <span title={detail} className={cn('text-muted-foreground', PERSON_TEXT_CLASS)}>
            {detail}
          </span>
        )}
      </div>
    </div>
  );
}
