import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/base-avatar';
import { avatarTone } from '@/lib/avatar-tone';
import { nameInitial } from '@/lib/name-initial';
import { cn } from '@/lib/utils';

export function PersonAvatar({
  seed,
  name,
  image,
  className,
}: {
  seed: string;
  name: string;
  image: string | null;
  className?: string;
}) {
  return (
    <Avatar className={cn('size-5.5 after:hidden', className)}>
      {image === null ? null : <AvatarImage src={image} alt="" referrerPolicy="no-referrer" />}
      <AvatarFallback
        className={cn('font-semibold text-2xs text-avatar-foreground', avatarTone(seed))}
      >
        {nameInitial(name) || '?'}
      </AvatarFallback>
    </Avatar>
  );
}
