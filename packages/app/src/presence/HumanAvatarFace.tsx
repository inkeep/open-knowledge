import type { AwarenessUser } from '@inkeep/openknowledge-core/types/awareness';
import { deriveIconColor } from '@inkeep/openknowledge-core/utils/identity';
import {
  Bird,
  Cat,
  Dog,
  Fish,
  type LucideProps,
  Rabbit,
  Rat,
  Shrimp,
  Snail,
  Squirrel,
  Turtle,
} from 'lucide-react';
import type { FC } from 'react';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/base-avatar';
import { nameInitial } from '@/lib/name-initial';
import { cn } from '@/lib/utils';

const ANIMAL_ICON_MAP: Record<string, FC<LucideProps>> = {
  Bird,
  Cat,
  Dog,
  Fish,
  Mouse: Rat,
  Rabbit,
  Shrimp,
  Snail,
  Squirrel,
  Turtle,
};

export const ANIMAL_ICON_NAMES = Object.freeze(Object.keys(ANIMAL_ICON_MAP));

type HumanAvatarKind = { kind: 'initials' } | { kind: 'animal'; animal: string };

export function pickHumanAvatarKind(
  user: Pick<AwarenessUser, 'name' | 'principalId'>,
): HumanAvatarKind {
  const hasPrincipalId = typeof user.principalId === 'string' && user.principalId.length > 0;
  if (hasPrincipalId) return { kind: 'initials' };
  const animal = user.name.split(' ')[1];
  if (animal && Object.hasOwn(ANIMAL_ICON_MAP, animal)) {
    return { kind: 'animal', animal };
  }
  return { kind: 'initials' };
}

export function HumanAvatarFace({
  user,
  className,
  iconSize,
  initialClassName,
}: {
  user: Pick<AwarenessUser, 'name' | 'principalId' | 'color' | 'image'>;
  className?: string;
  iconSize: number;
  initialClassName?: string;
}) {
  const avatarKind = pickHumanAvatarKind(user);
  const AnimalIcon = avatarKind.kind === 'animal' ? ANIMAL_ICON_MAP[avatarKind.animal] : undefined;
  const iconColor = deriveIconColor(user.color);
  return (
    <Avatar className={cn('after:hidden', className)}>
      {user.image === undefined ? null : (
        <AvatarImage src={user.image} alt="" referrerPolicy="no-referrer" />
      )}
      <AvatarFallback style={{ backgroundColor: user.color }}>
        {AnimalIcon ? (
          <AnimalIcon size={iconSize} color={iconColor} strokeWidth={1.5} />
        ) : (
          <span
            className={cn('font-sans font-normal leading-none', initialClassName)}
            style={{ color: iconColor }}
          >
            {nameInitial(user.name) || '?'}
          </span>
        )}
      </AvatarFallback>
    </Avatar>
  );
}
