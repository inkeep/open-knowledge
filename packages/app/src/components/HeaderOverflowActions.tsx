import { plural } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import { MoreHorizontalIcon } from 'lucide-react';
import { type ReactNode, type RefObject, useLayoutEffect } from 'react';
import { Button } from '@/components/ui/base-button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/base-popover';
import { NotificationCountBadge } from '@/notifications/NotificationBell';

export const HEADER_OVERFLOW_SLACK_PX = 8;
const HEADER_OVERFLOW_MENU_SELECTOR = '[data-header-overflow-actions]';

interface HeaderOverflowActionsProps {
  unreadNotifications?: number;
  children: ReactNode;
  triggerRef: RefObject<HTMLButtonElement | null>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  unmountedWhileFocusedRef: RefObject<boolean>;
}

export function HeaderOverflowActions({
  unreadNotifications = 0,
  children,
  triggerRef,
  open,
  onOpenChange,
  unmountedWhileFocusedRef,
}: HeaderOverflowActionsProps) {
  const { t } = useLingui();
  useLayoutEffect(() => {
    const trigger = triggerRef.current;
    return () => {
      const focused = trigger?.ownerDocument.activeElement;
      if (focused && (focused === trigger || focused.closest(HEADER_OVERFLOW_MENU_SELECTOR))) {
        unmountedWhileFocusedRef.current = true;
      }
    };
  }, [triggerRef, unmountedWhileFocusedRef]);
  const unreadNotificationsLabel =
    unreadNotifications > 0
      ? t`${plural(unreadNotifications, {
          one: '# unread notification',
          other: '# unread notifications',
        })}`
      : null;
  const overflowActionsLabel = unreadNotificationsLabel
    ? t`More actions (${unreadNotificationsLabel})`
    : t`More actions`;

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger
        render={
          <Button
            ref={triggerRef}
            variant="ghost"
            size="icon-sm"
            aria-label={overflowActionsLabel}
            data-testid="header-overflow-actions-trigger"
            className="relative shrink-0 text-muted-foreground"
          />
        }
      >
        <MoreHorizontalIcon aria-hidden="true" />
        <NotificationCountBadge unread={unreadNotifications} />
      </PopoverTrigger>
      <PopoverContent
        align="end"
        aria-label={t`More actions`}
        data-header-overflow-actions=""
        className="flex w-auto max-w-[calc(100vw-1rem)] flex-row flex-wrap items-center justify-end gap-2 p-2"
      >
        {children}
      </PopoverContent>
    </Popover>
  );
}
