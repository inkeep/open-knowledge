import { useLingui } from '@lingui/react/macro';
import { X } from 'lucide-react';
import type { ReactNode } from 'react';
import { UserText } from '@/components/UserText';
import { Badge } from '@/components/ui/base-badge';
import { Button } from '@/components/ui/base-button';
import {
  BRAIN_QUERY_PREFIX,
  COMMENT_QUERY_PREFIX,
  type PaletteBrainScope,
  type PaletteQueryBadge,
  TAG_QUERY_PREFIX,
} from './command-palette-filters.ts';
import { MENTION_QUERY_PREFIX } from './command-palette-mention-search.ts';

const QUERY_BADGE_PREFIX = {
  tag: TAG_QUERY_PREFIX,
  mention: MENTION_QUERY_PREFIX,
  comment: COMMENT_QUERY_PREFIX,
} as const satisfies Record<PaletteQueryBadge['kind'], string>;

export function CommandPaletteFilterBadge({
  kind,
  prefix,
  value,
  onRemove,
}: {
  kind: 'brain' | 'tag' | 'mention' | 'comment';
  prefix: ReactNode;
  value: string | null;
  onRemove: () => void;
}) {
  const { t } = useLingui();
  const shown = value ?? '';
  return (
    <Badge
      variant="secondary"
      data-testid={`command-palette-badge-${kind}`}
      data-pending={value === null ? '' : undefined}
      className="h-6 max-w-56 min-w-0 shrink gap-1 pe-0.5 font-normal font-sans normal-case"
    >
      <span className="shrink-0 text-muted-foreground">{prefix}</span>
      {value === null ? null : <UserText className="truncate font-medium">{value}</UserText>}
      <Button
        variant="ghost"
        size="icon-xs"
        className="size-5 shrink-0 rounded-full text-muted-foreground"
        aria-label={value === null ? t`Remove filter` : t`Remove filter ${shown}`}
        onClick={onRemove}
      >
        <X aria-hidden="true" />
      </Button>
    </Badge>
  );
}

export function CommandPaletteQueryBadge({
  badge,
  onRemove,
}: {
  badge: PaletteQueryBadge;
  onRemove: () => void;
}) {
  return (
    <CommandPaletteFilterBadge
      kind={badge.kind}
      prefix={QUERY_BADGE_PREFIX[badge.kind]}
      value={badge.value}
      onRemove={onRemove}
    />
  );
}

export function CommandPaletteBrainBadge({
  scope,
  brains,
  onRemove,
}: {
  scope: PaletteBrainScope;
  brains: readonly { readonly key: string; readonly name: string }[];
  onRemove: () => void;
}) {
  if (scope.kind === 'all') return null;
  const listedName =
    scope.kind === 'brain' ? brains.find((brain) => brain.key === scope.key)?.name : undefined;
  return (
    <CommandPaletteFilterBadge
      kind="brain"
      prefix={BRAIN_QUERY_PREFIX}
      value={scope.kind === 'brain' ? (listedName ?? scope.name) : null}
      onRemove={onRemove}
    />
  );
}
