import { useLingui } from '@lingui/react/macro';
import { CircleAlertIcon, XIcon } from 'lucide-react';
import { createContext, type ReactNode, type RefObject, use } from 'react';
import { Button } from '@/components/ui/base-button';
import { cn } from '@/lib/utils';

const AfterLastRemoved = createContext<RefObject<HTMLElement | null> | null>(null);

export function InviteeList({
  label,
  afterLastRemoved,
  children,
}: {
  readonly label: string;
  readonly afterLastRemoved: RefObject<HTMLElement | null>;
  readonly children: ReactNode;
}) {
  return (
    <AfterLastRemoved value={afterLastRemoved}>
      <ul
        aria-label={label}
        className="subtle-scrollbar flex max-h-80 flex-col divide-y overflow-y-auto rounded-lg border empty:hidden"
      >
        {children}
      </ul>
    </AfterLastRemoved>
  );
}

export function InviteeProblemAvatar() {
  return (
    <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-destructive/10 text-destructive">
      <CircleAlertIcon aria-hidden="true" className="size-4" />
    </span>
  );
}

export function InviteeRow({
  avatar,
  title,
  titleId,
  detail,
  problem = false,
  control,
  removeLabel,
  remove,
  disabled,
}: {
  readonly avatar: ReactNode;
  readonly title: string;
  readonly titleId?: string;
  readonly detail: ReactNode;
  readonly problem?: boolean;
  readonly control: ReactNode;
  readonly removeLabel: string;
  readonly remove: () => void;
  readonly disabled: boolean;
}) {
  return (
    <li className="flex min-h-14 items-center gap-3 py-2 ps-3 pe-2">
      <span aria-hidden="true" className="flex shrink-0">
        {avatar}
      </span>
      <span className="flex min-w-0 flex-1 flex-col items-start">
        <span
          id={titleId}
          title={title}
          translate="no"
          dir="auto"
          className="max-w-full truncate text-sm"
        >
          {title}
        </span>
        <span
          className={cn(
            'max-w-full text-1sm empty:hidden',
            problem ? 'text-destructive' : 'text-muted-foreground',
          )}
        >
          {detail}
        </span>
      </span>
      {control === null ? null : <span className="flex shrink-0 items-center">{control}</span>}
      <InviteeRemove label={removeLabel} remove={remove} disabled={disabled} />
    </li>
  );
}

function InviteeRemove({
  label,
  remove,
  disabled,
}: {
  readonly label: string;
  readonly remove: () => void;
  readonly disabled: boolean;
}) {
  const { t } = useLingui();
  const afterLast = use(AfterLastRemoved);
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      aria-label={t`Remove ${label}`}
      data-invitee-remove=""
      disabled={disabled}
      onClick={(event) => {
        const row = event.currentTarget.closest('li');
        const neighbor = row?.nextElementSibling ?? row?.previousElementSibling ?? null;
        const next =
          neighbor?.querySelector<HTMLElement>('[data-invitee-remove]') ?? afterLast?.current;
        next?.focus();
        remove();
      }}
    >
      <XIcon aria-hidden="true" />
    </Button>
  );
}
