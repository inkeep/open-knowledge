import {
  createContext,
  type ReactNode,
  use,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { noticeLinkProps } from '@/components/notice-card';
import { toast, toastId } from '@/lib/toast';

export type HeaderBannerSeverity = 'destructive' | 'warning' | 'info';

export const HEADER_BANNER_CODE_CLASS = 'rounded bg-background/60 px-1';

export const HEADER_BANNER_LINK_PROPS = noticeLinkProps('outline');

interface HeaderBannerAreaValue {
  readonly onFocusLost: (() => void) | undefined;
}

const HeaderBannerAreaContext = createContext<HeaderBannerAreaValue | null>(null);

export function useInsideHeaderBannerArea(): boolean {
  return use(HeaderBannerAreaContext) !== null;
}

export function HeaderBannerArea({
  children,
  onFocusLost,
}: {
  children: ReactNode;
  onFocusLost?: () => void;
}) {
  return <HeaderBannerAreaContext value={{ onFocusLost }}>{children}</HeaderBannerAreaContext>;
}

export interface HeaderBannerProps {
  readonly severity: HeaderBannerSeverity;
  readonly children: ReactNode;
  readonly detail?: ReactNode;
  readonly leading?: 'lock';
  readonly actions?: ReactNode;
  readonly onDismiss?: () => void;
  readonly dismissDisabled?: boolean;
  readonly testId?: string;
}

const BANNER_TOAST_TYPE = {
  destructive: 'error',
  warning: 'warning',
  info: 'info',
} as const satisfies Record<HeaderBannerSeverity, 'error' | 'warning' | 'info'>;

export function HeaderBanner({
  severity,
  children,
  detail,
  actions,
  leading,
  onDismiss,
  dismissDisabled,
  testId,
}: HeaderBannerProps) {
  const id = toastId(useId());
  const area = use(HeaderBannerAreaContext);
  const [titleHost, setTitleHost] = useState<HTMLSpanElement | null>(null);
  const [detailHost, setDetailHost] = useState<HTMLDivElement | null>(null);
  const [actionsHost, setActionsHost] = useState<HTMLDivElement | null>(null);
  const hasDetail = detail !== undefined;
  const hasActions = actions !== undefined;

  const dismissible = onDismiss !== undefined && !dismissDisabled;
  const dismiss = useEffectEvent(() => {
    const card = titleHost?.closest('[data-slot="notice-card"]');
    const heldFocus = card?.contains(document.activeElement);
    onDismiss?.();
    if (heldFocus)
      queueMicrotask(() => {
        if (document.activeElement === document.body || card?.contains(document.activeElement))
          area?.onFocusLost?.();
      });
  });
  useLayoutEffect(() => {
    toast.show({
      id,
      tone: BANNER_TOAST_TYPE[severity],
      lifetime: { kind: dismissible ? 'until-closed' : 'until-cleared' },
      leading,
      testId,
      onDismiss: dismissible ? () => dismiss() : undefined,
      title: <span ref={setTitleHost} />,
      description: hasDetail ? <div ref={setDetailHost} /> : undefined,
      actions: hasActions
        ? { main: { kind: 'owned', control: <div ref={setActionsHost} className="contents" /> } }
        : undefined,
    });
  }, [id, severity, hasDetail, hasActions, leading, testId, dismissible]);

  const clear = useEffectEvent(() => {
    const card = titleHost?.closest('[data-slot="notice-card"]');
    const heldFocus = card?.contains(document.activeElement);
    toast.clear(id);
    if (
      heldFocus &&
      (document.activeElement === document.body || card?.contains(document.activeElement))
    ) {
      area?.onFocusLost?.();
    }
  });
  useLayoutEffect(() => () => clear(), []);

  return (
    <>
      {titleHost && createPortal(children, titleHost)}
      {detailHost && createPortal(detail, detailHost)}
      {actionsHost && createPortal(actions, actionsHost)}
    </>
  );
}
