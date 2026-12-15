import { LaptopIcon } from 'lucide-react';
import { Avatar, AvatarBadge, AvatarFallback } from '@/components/ui/base-avatar';
import { avatarTone } from '@/lib/avatar-tone';
import { nameInitial } from '@/lib/name-initial';
import { cn } from '@/lib/utils';

export function WorkspaceAvatar({
  seed,
  name,
  unread = false,
  surface = 'desk',
  size = 'md',
}: {
  seed: string | null;
  name: string | null;
  unread?: boolean;
  surface?: 'desk' | 'popover';
  size?: 'sm' | 'md' | 'lg';
}) {
  return (
    <Avatar
      className={cn(
        'after:hidden',
        size === 'lg'
          ? 'size-7 rounded-md'
          : size === 'sm'
            ? 'size-4 rounded-sm'
            : 'size-5 rounded-sm',
      )}
    >
      <AvatarFallback
        className={cn(
          'font-semibold text-avatar-foreground',
          size === 'lg' ? 'rounded-md text-xs' : 'rounded-sm text-2xs',
          seed === null ? 'bg-muted text-muted-foreground' : avatarTone(seed),
        )}
      >
        {(name === null ? '' : nameInitial(name)) || '?'}
      </AvatarFallback>
      {unread ? <UnreadDot surface={surface} /> : null}
    </Avatar>
  );
}

export function ThisComputerAvatar({ unread = false }: { unread?: boolean }) {
  return (
    <Avatar aria-hidden="true" className="size-5 rounded-sm after:hidden">
      <AvatarFallback className="rounded-sm">
        <LaptopIcon className="size-4!" />
      </AvatarFallback>
      {unread ? <UnreadDot surface="desk" /> : null}
    </Avatar>
  );
}

export function UnreadDot({ surface }: { surface: 'desk' | 'popover' }) {
  return (
    <AvatarBadge
      aria-hidden="true"
      className={cn(
        '-top-0.5 -end-0.5 bottom-auto size-2 group-data-[size=default]/avatar:size-2',
        surface === 'desk' ? 'ring-desk' : 'ring-popover',
      )}
    />
  );
}
