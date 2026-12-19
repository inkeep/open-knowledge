import { useLingui } from '@lingui/react';
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { isAppUpdateRequired, useAppUpdateRequired } from '@/lib/app-update-required';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { type ToastAction, type ToastId, toast } from '@/lib/toast';
import {
  dismissNotice,
  getNoticesSnapshot,
  hostUpdateNoticeToasts,
  subscribeToNotices,
  useDownloadProgress,
} from '@/lib/update-notices-store';
import { UpdateBlob } from './UpdateBlob';
import { UpdateDownloadPercent, UpdateDownloadTrack } from './UpdateDownloadTrack';
import { pickActiveNotice, type UpdateNotice, updateNoticeText } from './UpdateNotices.shared';

function pickToastedNotice(
  notices: readonly UpdateNotice[],
  updateRequired: boolean,
): UpdateNotice | null {
  if (!updateRequired) return pickActiveNotice(notices);
  return pickActiveNotice(notices.filter((notice) => notice.readyToInstall !== true));
}

function toastKind(notice: UpdateNotice): string {
  return notice.dismissible === false ? 'progress' : (notice.variant ?? 'info');
}

type ShownToast = { notice: UpdateNotice; toastId: ToastId };

function updatesInPlace(previous: UpdateNotice, next: UpdateNotice): boolean {
  return previous.id === next.id && toastKind(previous) === toastKind(next);
}

function isShowing(notice: UpdateNotice): boolean {
  return getNoticesSnapshot().includes(notice);
}

function closeNotice(notice: UpdateNotice): void {
  if (!isShowing(notice)) return;
  notice.onDismiss?.();
  dismissNotice(notice.id);
}

function updateToastAction(
  action: NonNullable<UpdateNotice['action']>,
  notice: UpdateNotice,
): ToastAction {
  if (action.kind === 'external') {
    const link = { kind: action.kind, href: action.href, label: action.label };
    const onFailure = action.onOpenFailure;
    if (action.keepOpen) return { ...link, completion: 'keep' };
    if (!onFailure) return { ...link, onActivate: () => closeNotice(notice) };
    return {
      ...link,
      completion: 'keep',
      onFollow: (accepted) => {
        if (accepted) closeNotice(notice);
        else if (isShowing(notice)) onFailure();
      },
    };
  }
  return {
    kind: action.kind,
    label: action.label,
    onSelect: () => {
      action.onClick();
      closeNotice(notice);
    },
  };
}

function UpdateNoticeTitle({ notice }: { notice: UpdateNotice }) {
  const { _ } = useLingui();
  return updateNoticeText(notice, _);
}

function DownloadTitle({ notice }: { notice: UpdateNotice }) {
  const progress = useDownloadProgress();
  return (
    <span className="flex items-baseline justify-between gap-3">
      <span className="min-w-0">
        <UpdateNoticeTitle notice={notice} />
      </span>
      <UpdateDownloadPercent percent={Math.floor(progress?.percent ?? 0)} />
    </span>
  );
}

function DownloadDescription() {
  const progress = useDownloadProgress();
  return <UpdateDownloadTrack percent={Math.floor(progress?.percent ?? 0)} />;
}

function noticeMood(notice: UpdateNotice) {
  return notice.mood ?? (notice.variant === 'error' ? 'worried' : 'idle');
}

function noticeDescription(notice: UpdateNotice) {
  if (notice.showsDownloadProgress) return <DownloadDescription />;
  return notice.description && renderLocalizedMessage(notice.description);
}

function showUpdateToast(notice: UpdateNotice, id?: ToastId): ToastId {
  const close = () => closeNotice(notice);
  return toast.show({
    id,
    title: notice.showsDownloadProgress ? (
      <DownloadTitle notice={notice} />
    ) : (
      <UpdateNoticeTitle notice={notice} />
    ),
    description: noticeDescription(notice),
    leading: notice.showsDownloadProgress
      ? 'none'
      : { mascot: <UpdateBlob mood={noticeMood(notice)} /> },
    tone: notice.variant,
    lifetime:
      notice.dismissible === false
        ? { kind: 'loading' }
        : notice.persistent
          ? { kind: 'until-closed' }
          : undefined,
    actions: notice.action && {
      main: updateToastAction(notice.action, notice),
      others: notice.secondaryAction && [
        { ...updateToastAction(notice.secondaryAction, notice), key: 'secondary' },
      ],
    },
    onDismiss: close,
    onExpire: close,
  });
}

export function UpdateNoticeToasts(): null {
  const notices = useSyncExternalStore(subscribeToNotices, getNoticesSnapshot, getNoticesSnapshot);
  const updateRequired = useAppUpdateRequired();
  const active = pickToastedNotice(notices, updateRequired);
  const shown = useRef<ShownToast | null>(null);
  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled || pickToastedNotice(getNoticesSnapshot(), isAppUpdateRequired()) !== active)
        return;
      const toasted = active;
      const previous = shown.current;
      if ((previous?.notice ?? null) === toasted) return;
      const inPlace =
        previous !== null && toasted !== null && updatesInPlace(previous.notice, toasted);
      if (previous !== null && !inPlace) toast.clear(previous.toastId);
      shown.current =
        toasted === null
          ? null
          : {
              notice: toasted,
              toastId: showUpdateToast(toasted, inPlace ? previous.toastId : undefined),
            };
    });
    return () => {
      cancelled = true;
    };
  }, [active]);
  useEffect(() => hostUpdateNoticeToasts(), []);
  useEffect(
    () => () => {
      if (shown.current !== null) toast.clear(shown.current.toastId);
      shown.current = null;
    },
    [],
  );
  return null;
}
