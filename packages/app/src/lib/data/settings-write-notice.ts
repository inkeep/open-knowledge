import { t } from '@lingui/core/macro';
import { showFailureToast } from '@/components/failure-toast';
import type {
  SettingsConfirmation,
  SettingsWriteError,
  SettingsWriteFailure,
} from '@/lib/data/settings-write';
import { isNoticeActive, type ToastId, toast, toastId } from '@/lib/toast';

export function settingsPageOpener(navigate: () => void) {
  return Object.assign(navigate, { kind: 'page' } as const);
}

export interface SettingsNoticePlace {
  readonly setting: string;
  readonly identity?: string;
  readonly location: string;
  readonly open: (() => void) & { readonly kind?: 'page' };
  readonly inlineOutcome?: { readonly shows: () => boolean };
  readonly completionNotice?: 'failure-only';
  readonly failureInPlace?: boolean;
  readonly describeFailure?: (failure: SettingsWriteFailure) => string | undefined;
}

export interface SettingsFeatureNoticePlace {
  readonly setting: string;
  readonly identity?: string;
  readonly completionNotice: 'feature';
}

export type SettingsWritePlace = SettingsNoticePlace | SettingsFeatureNoticePlace;

export function failureTitle(failure: SettingsWriteFailure): string {
  return failure.kind === 'unanswered' ? t`There was a problem` : t`Not saved`;
}

function showSettingsWriteFailureNotice(
  id: ToastId,
  place: SettingsNoticePlace,
  failure: SettingsWriteFailure,
  controlShown: boolean,
  onClosing: (id: ToastId) => void,
): ToastId | undefined {
  if (failure.kind === 'superseded') return;
  if (controlShown && (place.failureInPlace === true || place.inlineOutcome?.shows() === true))
    return;
  const { setting, location, open } = place;
  const paused = failure.kind === 'folder-sync-paused' ? failure.message : undefined;
  const title = failureTitle(failure);
  const description = controlShown
    ? (paused ?? place.describeFailure?.(failure) ?? setting)
    : paused === undefined
      ? t`${setting} in ${location}`
      : t`${setting} in ${location}: ${paused}`;
  const closed = () => onClosing(id);
  return toast.show({
    id,
    tone: 'error',
    title,
    description,
    lifetime: controlShown ? undefined : { kind: 'until-closed' },
    actions: controlShown
      ? undefined
      : {
          main: {
            kind: open.kind ?? 'act',
            label: t`Open`,
            onSelect: () => {
              closed();
              open();
            },
          },
        },
    onDismiss: closed,
    onExpire: closed,
  });
}

interface SavedNotice {
  readonly place: SettingsNoticePlace;
  readonly confirmation: SettingsConfirmation | undefined;
  readonly controlShown: boolean;
}

// precedent #project-scope-as-one-unit app-wide: live notices outlast their settings reporter and scope switch.
const savedNoticeIds = new Map<string, ToastId>();

export function createSettingsWriteNotice({
  failureId,
  savedId,
}: {
  readonly failureId: string;
  readonly savedId: string;
}) {
  const failureToastId = toastId(failureId);
  let openId: ToastId | undefined;
  let shownFailure: string | null = null;
  let reportedError: SettingsWriteError | undefined;

  const onClosing = (id: ToastId) => {
    if (openId === id) openId = undefined;
    if (savedNoticeIds.get(savedId) === id) savedNoticeIds.delete(savedId);
  };
  const showSaved = (
    id: ToastId | undefined,
    { place, confirmation, controlShown }: SavedNotice,
  ) => {
    if (id !== undefined && !isNoticeActive(id)) {
      onClosing(id);
      id = undefined;
    }
    if (id !== failureToastId && isNoticeActive(failureToastId, 'until-closed')) {
      if (id === undefined) id = failureToastId;
      else toast.clear(failureToastId);
    }
    if (
      place.completionNotice === 'failure-only' ||
      (controlShown && place.inlineOutcome?.shows())
    ) {
      if (id !== undefined) {
        toast.clear(id);
        onClosing(id);
      }
      return;
    }
    const { setting } = place;
    const title = confirmation ?? t`${setting} saved`;
    const publishedId = toast.show({
      id,
      title,
      tone: 'success',
      onExpire: () => onClosing(publishedId),
      onDismiss: () => onClosing(publishedId),
    });
    savedNoticeIds.set(savedId, publishedId);
  };

  return {
    begin: () => {
      openId = undefined;
      shownFailure = null;
    },
    failure: (place: SettingsNoticePlace, failure: SettingsWriteFailure, controlShown: boolean) => {
      const id = showSettingsWriteFailureNotice(
        failureToastId,
        place,
        failure,
        controlShown,
        onClosing,
      );
      if (id !== undefined) openId = id;
    },
    saved: (notice: SavedNotice) => showSaved(savedNoticeIds.get(savedId), notice),
    settled: ({
      error,
      place,
      confirmation,
      controlShown,
    }: SavedNotice & {
      readonly error: SettingsWriteError;
    }) => {
      if (reportedError === error) return;
      reportedError = error;
      const id = openId ?? savedNoticeIds.get(savedId);
      openId = undefined;
      shownFailure = null;
      showSaved(id, { place, confirmation, controlShown });
    },
    failureInPlace: (failure: string | null) => {
      if (failure === shownFailure) return;
      shownFailure = failure;
      if (failure === null) return;
      const id = showFailureToast(failure, undefined, {
        id: openId,
        onClosing: () => onClosing(id),
      });
      openId = id;
    },
  };
}
