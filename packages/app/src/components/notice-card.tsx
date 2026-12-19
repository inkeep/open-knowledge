import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react';
import {
  ArrowUpRight,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  Clock,
  CloudOff,
  Info,
  Lock,
  type LucideIcon,
  RotateCw,
  TriangleAlert,
} from 'lucide-react';
import { type ComponentProps, createContext, type ReactNode } from 'react';
import { Button, buttonVariants } from '@/components/ui/base-button';
import { Spinner } from '@/components/ui/spinner';
import { TextLink } from '@/components/ui/text-link';
import type { Notice, NoticeTone, ToastAction } from '@/lib/toast';
import { cn } from '@/lib/utils';

export const NoticeFocusAfterRemoval = createContext<() => HTMLElement | null>(() => null);

export function NoticeCard({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      data-slot="notice-card"
      className={cn(
        'grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-start rounded-lg border border-border bg-popover p-3.5 text-sm text-popover-foreground shadow-md',
        className,
      )}
      {...props}
    />
  );
}

export function NoticeTitle({ className, ...props }: ComponentProps<'h2'>) {
  return (
    <h2
      data-slot="notice-title"
      className={cn(
        'col-start-2 row-start-1 min-w-0 wrap-anywhere font-medium **:data-[slot=entity-name]:font-semibold',
        className,
      )}
      {...props}
    />
  );
}

export function NoticeDescription({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      data-slot="notice-description"
      className={cn(
        'col-span-full min-w-0 wrap-anywhere text-muted-foreground **:data-[slot=entity-name]:text-popover-foreground',
        className,
      )}
      {...props}
    />
  );
}

const statusIcons = {
  success: [CircleCheck, 'text-success'],
  info: [Info, 'text-info'],
  warning: [TriangleAlert, 'text-warning'],
  error: [CircleAlert, 'text-destructive'],
} as const satisfies Record<Exclude<NoticeTone, 'default'>, readonly [LucideIcon, string]>;

export function NoticeIcon(
  props:
    | {
        kind: keyof typeof statusIcons | 'offline' | 'progress' | 'lock' | 'waiting';
        decorative?: boolean;
      }
    | { kind: 'avatar'; children: ReactNode }
    | { kind: 'mascot'; busy?: boolean; children: ReactNode },
) {
  if (props.kind === 'mascot') return <MascotIcon busy={props.busy}>{props.children}</MascotIcon>;
  let glyph: ReactNode;
  if (props.kind === 'avatar') glyph = props.children;
  else if (props.kind === 'lock') glyph = <Lock aria-hidden="true" className="size-[18px]" />;
  else if (props.kind === 'offline')
    glyph = <CloudOff aria-hidden="true" className="size-[18px] text-muted-foreground" />;
  else if (props.kind === 'waiting')
    glyph = <Clock aria-hidden="true" className="size-[18px] text-muted-foreground" />;
  else if (props.kind === 'progress')
    glyph = (
      <Spinner
        className="size-[18px] text-muted-foreground"
        {...(props.decorative && { role: undefined, 'aria-label': undefined, 'aria-hidden': true })}
      />
    );
  else {
    const [Icon, color] = statusIcons[props.kind];
    glyph = (
      <Icon
        aria-hidden="true"
        className={cn(
          'size-[18px] fill-none stroke-popover [&>:first-child]:fill-current [&>:first-child]:stroke-current',
          color,
        )}
      />
    );
  }
  return (
    <span data-slot="notice-icon" className="col-start-1 row-start-1 me-2.5 flex h-lh items-center">
      {glyph}
    </span>
  );
}

function MascotIcon({ busy, children }: { busy?: boolean; children: ReactNode }) {
  const { _ } = useLingui();
  return (
    <span
      data-slot="notice-icon"
      data-kind="mascot"
      {...(busy && { role: 'status', 'aria-label': _(msg`Loading`) })}
      className="relative col-start-1 row-start-1 me-3 h-lh w-6 [&>svg]:absolute [&>svg]:-top-0.5 [&>svg]:-start-0.5"
    >
      {children}
    </span>
  );
}

const NOTICE_ACTION_CLASS =
  'h-auto min-h-7 min-w-0 max-w-full whitespace-normal wrap-anywhere focus-visible:outline-hidden';

export function noticeLinkProps(variant: 'ghost' | 'outline') {
  return {
    'data-variant': variant,
    className: cn(buttonVariants({ variant, size: 'sm' }), NOTICE_ACTION_CLASS, 'no-underline'),
  };
}

export function NoticeActionControl({
  action,
  variant,
  onClose,
  focusableWhenDisabled = true,
  buttonProps,
}: {
  action: ToastAction;
  variant: 'ghost' | 'outline';
  onClose?: () => void;
  focusableWhenDisabled?: boolean;
  buttonProps?: Pick<ComponentProps<typeof Button>, 'onClick' | 'onMouseDown'> & {
    'data-testid'?: string;
  };
}) {
  const { _ } = useLingui();
  if (action.kind === 'owned') return action.control;
  const label = typeof action.label === 'string' ? action.label : _(action.label ?? msg`Try again`);
  const complete = () => {
    if (action.completion !== 'keep') onClose?.();
  };
  if (action.kind === 'external') {
    const activate = () => {
      action.onActivate?.();
      complete();
    };
    return (
      <TextLink
        external
        href={action.href}
        onFollow={action.onFollow}
        onClick={activate}
        onAuxClick={(event) => {
          if (event.button === 1) activate();
        }}
        {...noticeLinkProps(variant)}
      >
        {label}
      </TextLink>
    );
  }
  return (
    <Button
      {...buttonProps}
      size="sm"
      variant={variant}
      className={NOTICE_ACTION_CLASS}
      disabled={action.busy}
      focusableWhenDisabled={action.busy && focusableWhenDisabled}
      aria-label={action.ariaLabel?.(_)}
      aria-busy={action.busy}
      onClick={(event) => {
        buttonProps?.onClick?.(event);
        action.onSelect(event.currentTarget);
        complete();
      }}
    >
      {action.busy ? (
        <Spinner aria-hidden="true" data-icon="inline-start" />
      ) : (
        action.kind === 'retry' && <RotateCw aria-hidden="true" data-icon="inline-start" />
      )}
      <span className="min-w-0">{label}</span>
      {!action.busy && action.kind === 'page' && (
        <ChevronRight aria-hidden="true" data-icon="inline-end" className="rtl:-scale-x-100" />
      )}
      {!action.busy && action.kind === 'leave-app' && (
        <ArrowUpRight aria-hidden="true" data-icon="inline-end" className="rtl:-scale-x-100" />
      )}
    </Button>
  );
}

export function NoticeActionRow({ children }: { children: ReactNode }) {
  return (
    <div
      data-slot="notice-actions"
      className="col-span-full flex flex-wrap justify-end gap-2 empty:hidden [&_[data-variant=outline]:not(:hover)]:bg-popover"
    >
      {children}
    </div>
  );
}

export function NoticeActions({
  main,
  others,
  onClose,
}: NonNullable<Notice['actions']> & { onClose?: () => void }) {
  return (
    <NoticeActionRow>
      {[...(others ?? []), main].map((action) => (
        <NoticeActionControl
          key={action.key === undefined ? 'main' : `action:${action.key}`}
          action={action}
          variant={action === main ? 'outline' : 'ghost'}
          onClose={onClose}
        />
      ))}
    </NoticeActionRow>
  );
}
