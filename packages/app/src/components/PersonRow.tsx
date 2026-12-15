import { computeInitials } from '@inkeep/openknowledge-core/utils/identity';
import { AtSign } from 'lucide-react';
import type { ReactNode } from 'react';
import { PersonAvatar } from '@/components/PersonAvatar';
import { Avatar, AvatarFallback } from '@/components/ui/base-avatar';
import { hasDistinctPersonDetail } from '@/lib/person-detail';
import { cn } from '@/lib/utils';

function emailInitials(email: string): string {
  const local = email.split('@')[0]?.split('+')[0] ?? '';
  return computeInitials(local.replace(/[._]/g, ' '));
}

export function PendingPersonAvatar({ email, className }: { email: string; className?: string }) {
  return (
    <Avatar className={cn('size-7 after:hidden', className)}>
      <AvatarFallback className="border border-dashed border-muted-foreground/50 bg-transparent font-medium text-2xs text-muted-foreground">
        {emailInitials(email)}
      </AvatarFallback>
    </Avatar>
  );
}

export function EmailRowAvatar() {
  return (
    <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
      <AtSign aria-hidden="true" className="size-3.5" />
    </span>
  );
}

export function PersonRowAvatar({
  seed,
  name,
  image,
}: {
  seed: string;
  name: string;
  image: string | null;
}) {
  return <PersonAvatar seed={seed} name={name} image={image} className="size-7" />;
}

export function PersonRow({
  avatar,
  name,
  tag,
  detail,
  trailing,
  className,
}: {
  avatar: ReactNode;
  name: string;
  tag?: ReactNode;
  detail?: string | null;
  trailing?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('flex min-h-12 items-center gap-3 py-1', className)}>
      <span aria-hidden="true" className="flex shrink-0">
        {avatar}
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-center gap-1.5 font-medium text-sm">
          <span className="truncate">{name}</span>
          {tag}
        </span>
        {hasDistinctPersonDetail(name, detail) && (
          <span className="truncate text-1sm text-muted-foreground">{detail}</span>
        )}
      </span>
      {trailing}
    </div>
  );
}
