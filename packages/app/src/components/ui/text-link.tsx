import { Button as BaseButton } from '@base-ui/react/button';
import { mergeProps } from '@base-ui/react/merge-props';
import { useRender } from '@base-ui/react/use-render';
import { Trans } from '@lingui/react/macro';
import { cva, type VariantProps } from 'class-variance-authority';
import { ArrowUpRight } from 'lucide-react';
import { type ComponentProps, type MouseEvent, useId } from 'react';
import { createPortal } from 'react-dom';
import { isDesktopPage } from '@/lib/brain-capabilities';
import { dispatchExternalLinkClick } from '@/lib/external-link';
import { cn } from '@/lib/utils';

const textLinkVariants = cva(
  'inline cursor-pointer rounded-sm border-0 bg-transparent p-0 text-start underline underline-offset-4 outline-none transition-colors hover:text-foreground hover:decoration-foreground disabled:pointer-events-none disabled:opacity-50 aria-disabled:pointer-events-none aria-disabled:opacity-50 data-disabled:pointer-events-none data-disabled:opacity-50',
  {
    variants: {
      underline: {
        solid: 'decoration-muted-foreground/60',
        dotted: 'decoration-muted-foreground decoration-dotted',
      },
      focusRing: {
        default: 'focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-hidden',
        inset:
          'focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset focus-visible:outline-hidden forced-colors:focus-visible:outline-offset-[-2px]',
      },
    },
    defaultVariants: {
      underline: 'solid',
      focusRing: 'default',
    },
  },
);

type TextLinkStyleProps<Props> = Omit<Props, 'className'> & {
  readonly className?: string;
};

export type TextLinkProps = TextLinkStyleProps<useRender.ComponentProps<'a'>> &
  VariantProps<typeof textLinkVariants> & {
    readonly external?: boolean;
    readonly onFollow?: (accepted: boolean) => void;
    readonly newTab?: boolean;
  };

export function TextLink({
  className,
  underline = 'solid',
  focusRing = 'default',
  render,
  external = false,
  onFollow,
  newTab = false,
  children,
  href,
  ref,
  'aria-describedby': callerDescribedBy,
  ...props
}: TextLinkProps) {
  const hintId = useId();
  const opensInNewTab = external || newTab;
  const desktopExternal = external && typeof window !== 'undefined' && isDesktopPage();
  const describedBy = opensInNewTab
    ? callerDescribedBy
      ? `${callerDescribedBy} ${hintId}`
      : hintId
    : callerDescribedBy;

  const follow = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.defaultPrevented || typeof href !== 'string') return;
    const handoff = dispatchExternalLinkClick(event, href);
    if (!onFollow) return;
    if (handoff) void handoff.then(onFollow);
    else onFollow(true);
  };
  const externalHandlers = external
    ? {
        onClick: follow,
        onAuxClick: (event: MouseEvent<HTMLAnchorElement>) => {
          if (event.button === 1) follow(event);
        },
      }
    : {};

  const element = useRender({
    defaultTagName: 'a',
    ...(render === undefined ? {} : { render }),
    ...(ref === undefined ? {} : { ref }),
    state: { slot: 'text-link' },
    props: mergeProps<'a'>(
      {
        className: cn(textLinkVariants({ underline, focusRing }), className),
        ...(href === undefined ? {} : { href }),
        ...(opensInNewTab ? { target: '_blank', rel: 'noopener noreferrer' } : {}),
        ...(describedBy === undefined ? {} : { 'aria-describedby': describedBy }),
        children: opensInNewTab ? (
          <>
            {children}
            <ArrowUpRight
              aria-hidden="true"
              className="ms-0.5 inline size-[0.85em] shrink-0 align-[-0.125em] rtl:-scale-x-100"
            />
          </>
        ) : (
          children
        ),
      },
      externalHandlers,
      props,
    ),
  });

  if (!opensInNewTab || typeof document === 'undefined') return element;

  return (
    <>
      {element}
      {createPortal(
        <span id={hintId} hidden>
          {desktopExternal ? (
            <Trans>Opens in your browser</Trans>
          ) : (
            <Trans>Opens in a new tab</Trans>
          )}
        </span>,
        document.body,
      )}
    </>
  );
}

export type TextLinkButtonProps = TextLinkStyleProps<ComponentProps<typeof BaseButton>> &
  VariantProps<typeof textLinkVariants>;

export function TextLinkButton({
  className,
  underline = 'solid',
  focusRing = 'default',
  type = 'button',
  ...props
}: TextLinkButtonProps) {
  return (
    <BaseButton
      data-slot="text-link"
      type={type}
      className={cn(textLinkVariants({ underline, focusRing }), 'whitespace-normal', className)}
      {...props}
    />
  );
}
