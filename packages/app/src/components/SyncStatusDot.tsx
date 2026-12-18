import { Popover as BasePopover } from '@base-ui/react/popover';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { msg, plural } from '@lingui/core/macro';
import { Trans as LocalizedTrans, useLingui as useLinguiContext } from '@lingui/react';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { CloudOffIcon } from 'lucide-react';
import {
  type ReactNode,
  type Ref,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { createPortal } from 'react-dom';
import {
  AppUpdateRequiredMessage,
  RequiredUpdateNoticeActions,
} from '@/components/AppUpdateRequiredBanner';
import { EntityName } from '@/components/entity-name';
import { useAnnouncement } from '@/components/LiveAnnouncement';
import {
  NoticeActionControl,
  NoticeActionRow,
  NoticeActions,
  NoticeCard,
  NoticeDescription,
  NoticeFocusAfterRemoval,
  NoticeIcon,
  NoticeTitle,
} from '@/components/notice-card';
import { NoticeMessage } from '@/components/notice-message';
import { RecoveryVersionDetail, recoveredEditActions } from '@/components/RecoveredEditActions';
import { RestartServerButton } from '@/components/RestartServerButton';
import { Button } from '@/components/ui/base-button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/base-popover';
import { welcomeHref } from '@/components/welcome/welcome';
import { useDocumentContext } from '@/editor/DocumentContext';
import {
  hostSyncStatus,
  recoveryCopyOffers,
  subscribeRecoveryCopyOffers,
} from '@/editor/recovery-copy-offers';
import {
  RECOVERY_FAILURE_TITLE,
  recoveryFailureMessage,
  useRecoveryFailure,
} from '@/editor/recovery-failure';
import { focusEditorWithin } from '@/editor/utils/focus-editor-within';
import { useBrainSyncStatus } from '@/hooks/use-brain-sync-status';
import { recheckBrainAccess } from '@/lib/brain-admission';
import { resolveStorageNamespace } from '@/lib/brain-capabilities';
import { getBrainScopeSignal, registerBrainScopeReset } from '@/lib/brain-scope';
import {
  leaveDocumentAfterBrainSave,
  retryBrainLogin,
  useBrainNavigationState,
} from '@/lib/brain-session-ended';
import { isCloudBrain } from '@/lib/cloud-connection-copy';
import { deviceSaveFailedMessage, useDeviceSaveFailure } from '@/lib/device-save-failure';
import {
  hostLeaveRequests,
  type LeaveRequest,
  stayOnEveryLeaveRequest,
  useLeaveRequests,
} from '@/lib/leave-requests';
import { pageLabelOf, pageTitleOf } from '@/lib/listed-entry';
import { messageContent, messageText } from '@/lib/named-message';
import {
  type CreateAttempt,
  isPageCreateRetrying,
  retryPageCreate,
} from '@/lib/page-create-refusals';
import {
  isRetryingStuckSave,
  retryStuckSave,
  type StuckSaveRetryPool,
  useStuckSaveRetry,
} from '@/lib/stuck-save-retry';
import { hostSyncDotAccountProblems } from '@/lib/sync-dot-shown-status';
import {
  isToastedSyncStatus,
  type ShownSyncStatus,
  type SyncAccountProblem,
  type SyncBrainKind,
  type SyncTone,
  syncAlerts,
  syncStatusKey,
  syncStatusTone,
} from '@/lib/sync-status';
import { type Notice, type ToastId, toast, toastId } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { useOpenBrainSettings } from '@/settings/open-brain-settings';

type SyncPool = StuckSaveRetryPool;

const ENTERING_CLASS =
  'transition-[opacity,scale] duration-180 ease-(--ease-out-strong) starting:opacity-0 motion-safe:starting:scale-50';

const TONE_CLASS: Record<SyncTone, string> = {
  none: 'bg-transparent',
  gray: 'bg-muted-foreground',
  green: 'bg-success',
  red: 'bg-destructive outline-(length:--ok-sync-dot-ring-width) outline-offset-(--ok-sync-dot-ring-offset) outline-(color:--ok-sync-dot-ring-color)',
};

function pageName(documentPath: string): string {
  return escapeNameForDisplay(pageTitleOf(documentPath));
}

function createFailedTitle(attempt: CreateAttempt) {
  switch (attempt) {
    case 'refused':
    case 'retrying':
      return msg({ message: "Couldn't create {name}" });
    case 'refused-again':
    case 'retrying-again':
      return msg({ message: "Still couldn't create {name}" });
  }
}

function reloadAfterSaving(): void {
  leaveDocumentAfterBrainSave(() => window.location.reload(), 'reload');
}

function signInAgain(signInUrl: string | null): void {
  if (signInUrl !== null) {
    retryBrainLogin();
    return;
  }
  const { pathname, search, hash } = window.location;
  const href = welcomeHref({ mode: 'login', next: `${pathname}${search}${hash}` });
  leaveDocumentAfterBrainSave(() => window.location.assign(href), 'sign-in');
}

function namedStatusTitle(status: ShownSyncStatus) {
  if (
    status.kind !== 'creating' &&
    status.kind !== 'save-refused' &&
    status.kind !== 'edits-kept'
  ) {
    return undefined;
  }
  const [documentPath] = status.documentPaths;
  if (status.documentPaths.length !== 1 || documentPath === undefined) return undefined;
  switch (status.kind) {
    case 'creating':
      return { documentPath, message: msg({ message: 'Creating {name}' }) };
    case 'save-refused':
      return { documentPath, message: msg({ message: "Couldn't save {name}" }) };
    case 'edits-kept':
      return { documentPath, message: msg({ message: 'Kept unsent edits to {name}' }) };
  }
}

function useStatusTitle(status: ShownSyncStatus | null, brain: SyncBrainKind): string {
  const { t, i18n } = useLingui();
  if (status === null) return '';
  const named = namedStatusTitle(status);
  if (named !== undefined) {
    return i18n._({ ...named.message, values: { name: pageName(named.documentPath) } });
  }
  switch (status.kind) {
    case 'connecting':
      return t`Connecting…`;
    case 'reconnecting':
      return t`Reconnecting · ${plural(status.pages.length + status.creating.length, { one: '# page waiting', other: '# pages waiting' })}`;
    case 'offline':
      if (status.pages.length + status.creating.length === 0) return t`Working offline`;
      return t`Working offline · ${plural(status.pages.length + status.creating.length, { one: '# page waiting', other: '# pages waiting' })}`;
    case 'saving-slow':
      return t`Saving…`;
    case 'creating':
      return t`Creating ${plural(status.documentPaths.length, { one: '# page', other: '# pages' })}`;
    case 'setting-up':
      return t`Setting up this brain`;
    case 'moving-to-cloud':
      return t`Moving this brain to the cloud`;
    case 'restarting':
      return t`Reconnecting to this brain…`;
    case 'back-online':
      return t`Back online · ${plural(status.pages, { one: '# page saved', other: '# pages saved' })}`;
    case 'brain-ready':
      return t`Brain ready`;
    case 'fixed':
      return t`All edits saved`;
    case 'stuck':
      return t`Edits not saved yet`;
    case 'access-paused':
      return t`Sync paused`;
    case 'access-paused-unsaved':
      return t`Edits not saved yet`;
    case 'server-stopped':
      return t`This brain's server stopped`;
    case 'update-required':
      return window.okDesktop === undefined
        ? t`Reload to keep saving`
        : t`This version can't save to the cloud anymore`;
    case 'recovery-failed':
      return t(RECOVERY_FAILURE_TITLE);
    case 'device-save-failed':
      return t`Couldn't save your edits on this device`;
    case 'storage-full':
      return brain === 'cloud' ? t`This brain is full` : t`This computer's disk is full`;
    case 'create-failed':
      return i18n._({
        ...createFailedTitle(status.attempt),
        values: { name: pageName(status.documentPath) },
      });
    case 'no-edit-access':
      return t`Can't save to this brain`;
    case 'save-refused':
      return t`Couldn't save ${plural(status.documentPaths.length, { one: '# page', other: '# pages' })}`;
    case 'edits-kept':
      return t`Kept unsent edits to ${plural(status.documentPaths.length, { one: '# page', other: '# pages' })}`;
  }
}

function useAccountTitle(account: SyncAccountProblem): string {
  const { t } = useLingui();
  switch (account) {
    case 'signed-out':
      return t`Signed out`;
    case 'other-account':
      return t`Signed in as someone else`;
  }
}

function LastSynced({ at }: { at: number | null }) {
  const { t, i18n } = useLingui();
  const [shownAt] = useState(() => Date.now());
  if (at === null) return null;
  const locale = i18n.locale || undefined;
  const time = new Intl.DateTimeFormat(locale, { timeStyle: 'short' }).format(at);
  const today = new Date(at).toDateString() === new Date(shownAt).toDateString();
  if (today) return <p className="mt-1">{t`Last synced at ${time}`}</p>;
  const date = new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(at);
  return <p className="mt-1">{t`Last synced on ${date} at ${time}`}</p>;
}

const WAITING_PAGES_SHOWN = 5;

function PageRows({ documentPaths }: { documentPaths: readonly string[] }) {
  return (
    <ul className="mt-1 list-disc ps-4 text-popover-foreground">
      {documentPaths.map((documentPath) => (
        <li key={documentPath} className="break-words">
          <code dir="auto" translate="no">
            {escapeNameForDisplay(documentPath)}
          </code>
        </li>
      ))}
    </ul>
  );
}

function WaitingPages({ documentPaths }: { documentPaths: readonly string[] }) {
  const hidden = documentPaths.length - WAITING_PAGES_SHOWN;
  return (
    <>
      <PageRows documentPaths={documentPaths.slice(0, WAITING_PAGES_SHOWN)} />
      {hidden > 0 ? (
        <p>
          <Plural value={hidden} one="and # more" other="and # more" />
        </p>
      ) : null}
    </>
  );
}

function StatusBody({ status, brain }: { status: ShownSyncStatus; brain: SyncBrainKind }) {
  const { t } = useLingui();
  const recoveryFailure = useRecoveryFailure();
  const copyFailed = recoveryFailure !== null;
  const stuckRetry = useStuckSaveRetry();
  switch (status.kind) {
    case 'connecting':
      return (
        <Trans>
          Showing the copy saved on this device. Keep editing; your edits sync once connected.
        </Trans>
      );
    case 'reconnecting':
      return (
        <>
          {status.pages.length > 0 ? (
            <span>
              <Trans>
                Your edits are saved on this device and sync when the connection is back.
              </Trans>
            </span>
          ) : null}
          <PagesBeingCreated documentPaths={status.creating} after={status.pages.length > 0} />
          <LastSynced at={status.lastSyncedAt} />
        </>
      );
    case 'offline':
      return (
        <>
          {status.pages.length > 0 ? (
            <>
              <span>
                <Trans>These edits are saved on this device and sync when you reconnect:</Trans>
              </span>
              <PageRows documentPaths={status.pages} />
            </>
          ) : status.creating.length === 0 ? (
            <span>
              <Trans>
                Your edits are saved on this device and sync when the connection is back.
              </Trans>
            </span>
          ) : null}
          <PagesBeingCreated documentPaths={status.creating} after={status.pages.length > 0} />
          <LastSynced at={status.lastSyncedAt} />
        </>
      );
    case 'creating':
      return <PagesBeingCreated documentPaths={status.documentPaths} after={false} />;
    case 'saving-slow':
      return brain === 'cloud' ? (
        <Trans>
          Your latest edits are saved on this device and still on their way to the brain.
        </Trans>
      ) : (
        <Trans>
          Your latest edits are saved in this window and still being written to the brain.
        </Trans>
      );
    case 'setting-up':
      return (
        <Trans>
          Pages you write now are saved on this device and move to the brain when setup finishes.
        </Trans>
      );
    case 'moving-to-cloud':
      return <Trans>Editing is paused while this brain moves to the cloud.</Trans>;
    case 'restarting':
      return (
        <Trans>
          Your edits are saved in this window and are written to the brain when it is back.
        </Trans>
      );
    case 'back-online':
      return <Trans>Edits made offline are in the brain.</Trans>;
    case 'brain-ready':
      return <Trans>Setup finished and your pages are in the brain.</Trans>;
    case 'fixed':
      return brain === 'cloud' ? (
        <Trans>Everything kept on this device is in the brain again.</Trans>
      ) : (
        <Trans>Everything kept in this window is in the brain again.</Trans>
      );
    case 'stuck':
      return (
        <>
          <span>
            <Trans>Waiting to be saved to the brain:</Trans>
          </span>
          <WaitingPages documentPaths={status.pages} />
          <p className="mt-1">
            {status.unreadable ? (
              <Trans>
                This window can't check right now whether these edits are saved. It keeps checking,
                so you can wait.
              </Trans>
            ) : stuckRetry.kind === 'still-waiting' ? (
              <Trans>Still not saved after trying again. They are kept on this device.</Trans>
            ) : (
              <Trans>They are kept on this device. Trying again usually fixes this.</Trans>
            )}
          </p>
        </>
      );
    case 'access-paused':
    case 'access-paused-unsaved':
      return (
        <>
          <span>
            <Trans>
              Couldn't check your access to this brain, so new edits haven't reached the cloud. They
              are kept on this device.
            </Trans>
          </span>
          {status.pages.length > 0 ? <WaitingPages documentPaths={status.pages} /> : null}
        </>
      );
    case 'server-stopped':
      return <Trans>Your edits are kept in this window. Restart the server to keep saving.</Trans>;
    case 'update-required':
      return window.okDesktop === undefined ? (
        <AppUpdateRequiredMessage desktop={false} />
      ) : window.okDesktop.config?.updateEligibility === 'self-managed' ? (
        <Trans>Rebuild from newer source and reopen the app</Trans>
      ) : (
        <Trans>Update to keep working.</Trans>
      );
    case 'recovery-failed':
      return recoveryFailureMessage(recoveryFailure?.retryFailed === true);
    case 'device-save-failed':
      return t(deviceSaveFailedMessage());
    case 'storage-full':
      return brain === 'cloud' ? (
        <Trans>New edits are kept on this device and saved once the brain has room.</Trans>
      ) : (
        <Trans>New edits are kept in this window and saved once there is space on the disk.</Trans>
      );
    case 'create-failed':
      return (
        <>
          {status.keptIn === 'window' ? (
            copyFailed ? null : (
              <>
                <span>
                  <Trans>
                    Its text is kept on this device as you type, and offered as a recovery copy if
                    you close the window or leave the brain.
                  </Trans>
                </span>
                <p className="mt-1">
                  <Trans>
                    Closing its tab keeps its text as a recovery copy you can save as a new
                    document.
                  </Trans>
                </p>
              </>
            )
          ) : (
            <span>
              <Trans>It exists only on this device so far.</Trans>
            </span>
          )}
          {status.detail === null ? null : <p className="mt-1">{status.detail}</p>}
        </>
      );
    case 'no-edit-access':
      return (
        <Trans>You no longer have edit access. Your unsaved text is kept on this device.</Trans>
      );
    case 'save-refused':
      return <Trans>Your text is kept in a recovery copy on this device.</Trans>;
    case 'edits-kept':
      return (
        <Trans>They are in a recovery copy on this device, which says why they were kept.</Trans>
      );
    default:
      return assertNeverSyncDotStatus(status);
  }
}

function assertNeverSyncDotStatus(status: never): never {
  throw new Error(`Unhandled sync dot status: ${JSON.stringify(status)}`);
}

function ManageStorageAction() {
  const { t } = useLingui();
  const openBrainSettings = useOpenBrainSettings();
  return (
    <NoticeActionControl
      variant="outline"
      action={{
        kind: 'page',
        label: t`Manage storage`,
        onSelect: () => openBrainSettings('trash'),
      }}
    />
  );
}

function RecoveryCopies() {
  const recoveries = useSyncExternalStore(
    subscribeRecoveryCopyOffers,
    recoveryCopyOffers,
    recoveryCopyOffers,
  );
  const namespace = resolveStorageNamespace();
  const shown = recoveries.filter((recovery) => recovery.namespace === namespace);
  if (shown.length === 0) return null;
  return (
    <ul className="flex w-full flex-col gap-2" data-testid="sync-status-recovery-copies">
      {shown.map((recovery) => {
        const basename = pageTitleOf(recovery.documentPath);
        const sharedName = shown.some(
          (other) =>
            other.documentPath !== recovery.documentPath &&
            pageTitleOf(other.documentPath) === basename,
        );
        const name = escapeNameForDisplay(
          sharedName ? pageLabelOf(recovery.documentPath) : basename,
        );
        return (
          <li key={recovery.id} className="flex flex-col gap-1">
            <span className="wrap-anywhere">
              {sharedName && recovery.documentPath !== basename ? (
                <code dir="auto" translate="no">
                  {name}
                </code>
              ) : (
                <EntityName>{basename}</EntityName>
              )}
            </span>
            {recovery.version && <RecoveryVersionDetail version={recovery.version} />}
            {recovery.detail === undefined ? null : (
              <span className="text-muted-foreground">{recovery.detail}</span>
            )}
            <NoticeActions {...recoveredEditActions(recovery, name)} />
          </li>
        );
      })}
    </ul>
  );
}

function PagesBeingCreated({
  documentPaths,
  after,
}: {
  documentPaths: readonly string[];
  after: boolean;
}) {
  const copyFailed = useRecoveryFailure() !== null;
  if (documentPaths.length === 0) return null;
  return (
    <div className={after ? 'mt-1' : undefined}>
      {copyFailed ? (
        <Trans>These new pages aren't created yet:</Trans>
      ) : (
        <Trans>
          These new pages aren't created yet. Their text is kept on this device as you type:
        </Trans>
      )}
      <ul className="mt-1 list-disc ps-4 text-popover-foreground">
        {documentPaths.map((documentPath) => (
          <li key={documentPath} className="break-words">
            <EntityName>{pageTitleOf(documentPath)}</EntityName>
          </li>
        ))}
      </ul>
    </div>
  );
}

function DeviceSaveTryAgainAction() {
  const { t } = useLingui();
  const failure = useDeviceSaveFailure();
  if (failure === null) return null;
  return (
    <NoticeActionControl
      variant="outline"
      action={{
        kind: 'retry',
        busy: failure.retrying,
        label: failure.retrying ? t`Saving` : undefined,
        onSelect: failure.retry,
      }}
    />
  );
}

function RecoveryFailureTryAgainAction() {
  const failure = useRecoveryFailure();
  if (failure === null || failure.keepAgain === undefined) return null;
  return <SyncNoticeRetry busy={failure.retrying} onClick={failure.keepAgain} />;
}

function StuckSaveTryAgainAction({
  pool,
  pages,
}: {
  pool: SyncPool | null;
  pages: readonly string[];
}) {
  const retry = useStuckSaveRetry();
  return (
    <SyncNoticeRetry
      busy={isRetryingStuckSave(retry, pool)}
      onClick={() => {
        if (pool !== null) retryStuckSave(pool, pages);
      }}
    />
  );
}

function ReloadAction({ variant = 'outline' }: { variant?: 'outline' | 'ghost' }) {
  return (
    <Button size="sm" variant={variant} onClick={reloadAfterSaving}>
      <Trans>Reload</Trans>
    </Button>
  );
}

function StatusActions({
  status,
  brain,
  pool,
  retryCreate,
}: {
  status: ShownSyncStatus;
  brain: SyncBrainKind;
  pool: SyncPool | null;
  retryCreate: (documentPath: string) => void;
}): ReactNode {
  switch (status.kind) {
    case 'stuck':
      return (
        <>
          <ReloadAction variant="ghost" />
          <StuckSaveTryAgainAction pool={pool} pages={status.pages} />
        </>
      );
    case 'access-paused':
    case 'access-paused-unsaved':
      return <AccessRecheckTryAgainAction />;
    case 'server-stopped':
      return <RestartServerButton className="font-sans normal-case" />;
    case 'update-required': {
      const bridge = window.okDesktop;
      return bridge === undefined ? (
        <ReloadAction />
      ) : (
        <RequiredUpdateNoticeActions bridge={bridge} />
      );
    }
    case 'storage-full':
      return brain === 'cloud' ? <ManageStorageAction /> : null;
    case 'device-save-failed':
      return <DeviceSaveTryAgainAction />;
    case 'recovery-failed':
      return <RecoveryFailureTryAgainAction />;
    case 'moving-to-cloud':
      return null;
    case 'create-failed':
      return (
        <SyncNoticeRetry
          busy={isPageCreateRetrying(status.attempt)}
          onClick={() => retryCreate(status.documentPath)}
        />
      );
    case 'no-edit-access':
    case 'save-refused':
    case 'edits-kept':
    case 'connecting':
    case 'reconnecting':
    case 'offline':
    case 'saving-slow':
    case 'creating':
    case 'setting-up':
    case 'restarting':
    case 'back-online':
    case 'brain-ready':
    case 'fixed':
      return null;
    default:
      return assertNeverSyncDotStatus(status);
  }
}

function AccountBody({ account }: { account: SyncAccountProblem }) {
  switch (account) {
    case 'signed-out':
      return <Trans>Sign in again to save. Your edits are kept on this device until then.</Trans>;
    case 'other-account':
      return (
        <Trans>
          Reload to continue with the account now signed in. Your edits stay saved on this device
          for the original account.
        </Trans>
      );
  }
}

function AccountAction({
  account,
  signInUrl,
}: {
  account: SyncAccountProblem;
  signInUrl: string | null;
}) {
  const { t } = useLingui();
  switch (account) {
    case 'signed-out':
      return (
        <NoticeActionControl
          variant="outline"
          action={{ kind: 'page', label: t`Sign in`, onSelect: () => signInAgain(signInUrl) }}
        />
      );
    case 'other-account':
      return <ReloadAction />;
  }
}

const popoverOpeners = new Set<() => void>();

function openSyncStatusPopover(): void {
  for (const open of popoverOpeners) open();
}

function ShowPopoverAction() {
  return (
    <Button size="sm" variant="outline" onClick={openSyncStatusPopover}>
      <Trans>Show</Trans>
    </Button>
  );
}

function AccountToastTitle({ account }: { account: SyncAccountProblem }) {
  return useAccountTitle(account);
}

interface SyncToastRequest extends Pick<Notice, 'title' | 'description' | 'actions'> {
  readonly key: string;
  readonly content: string;
  readonly pool: SyncPool | null;
  readonly dismissible: boolean;
}

interface ShownSyncToast {
  readonly id: ToastId;
  content: string;
  pool: SyncPool | null;
  dismissed: boolean;
  changedSinceDismissed: boolean;
}

const shownSyncToasts = new Map<string, ShownSyncToast>();
const syncToastListeners = new Set<() => void>();

function subscribeSyncToasts(listener: () => void): () => void {
  syncToastListeners.add(listener);
  return () => {
    syncToastListeners.delete(listener);
  };
}

function notifySyncToasts(): void {
  for (const listener of syncToastListeners) listener();
}

function syncToastVoices(key: string, content: string): boolean {
  const shown = shownSyncToasts.get(key);
  return shown?.dismissed !== true || (!shown.changedSinceDismissed && shown.content === content);
}

function statusToastContent(status: ShownSyncStatus, brain: SyncBrainKind): string {
  return JSON.stringify([status, brain]);
}
// precedent #project-scope-as-one-unit app-wide: counts mounted dots, which unmount with their project.
let syncToastHosts = 0;

function closeSyncToast(key: string): void {
  const shown = shownSyncToasts.get(key);
  if (shown === undefined) return;
  shownSyncToasts.delete(key);
  toast.clear(shown.id);
  notifySyncToasts();
}

function closeAllSyncToasts(): void {
  for (const key of shownSyncToasts.keys()) closeSyncToast(key);
}

registerBrainScopeReset(closeAllSyncToasts);

function showSyncToasts(requests: readonly SyncToastRequest[]): void {
  const active = new Set(requests.map((request) => request.key));
  for (const key of shownSyncToasts.keys()) if (!active.has(key)) closeSyncToast(key);
  for (const request of requests) {
    const { key, content, pool, title, description } = request;
    const shown = shownSyncToasts.get(key);
    if (shown?.dismissed === true) {
      if (!shown.changedSinceDismissed && shown.content !== content) {
        shown.changedSinceDismissed = true;
        notifySyncToasts();
      }
      continue;
    }
    if (shown !== undefined && shown.content === content && shown.pool === pool) continue;
    const entry = shown ?? {
      id: toastId(`sync-status:${key}:${crypto.randomUUID()}`),
      content,
      pool,
      dismissed: false,
      changedSinceDismissed: false,
    };
    entry.content = content;
    entry.pool = pool;
    shownSyncToasts.set(key, entry);
    const onDismiss = () => {
      if (shownSyncToasts.get(key) !== entry) return;
      entry.dismissed = true;
      notifySyncToasts();
    };
    toast.show({
      id: entry.id,
      title,
      description,
      tone: 'error',
      lifetime: { kind: request.dismissible ? 'until-closed' : 'until-cleared' },
      actions: request.actions,
      onDismiss,
    });
  }
}

function accountToast(account: SyncAccountProblem, signInUrl: string | null): SyncToastRequest {
  return {
    key: account,
    dismissible: false,
    content: JSON.stringify([account, signInUrl]),
    pool: null,
    title: <AccountToastTitle account={account} />,
    description: <AccountBody account={account} />,
    actions: {
      main: { kind: 'owned', control: <AccountAction account={account} signInUrl={signInUrl} /> },
    },
  };
}

function AccessRecheckTryAgainAction() {
  const [busy, setBusy] = useState(false);
  return (
    <SyncNoticeRetry
      busy={busy}
      onClick={() => {
        setBusy(true);
        void recheckBrainAccess().finally(() => setBusy(false));
      }}
    />
  );
}

function SyncNoticeRetry({ onClick, busy = false }: { onClick: () => void; busy?: boolean }) {
  const { t } = useLingui();
  return (
    <NoticeActionControl
      variant="outline"
      action={{ kind: 'retry', onSelect: onClick, busy, label: busy ? t`Trying again` : undefined }}
    />
  );
}

function statusToast(
  status: ShownSyncStatus,
  dismissible: boolean,
  brain: SyncBrainKind,
  pool: SyncPool | null,
  retryCreate: (documentPath: string) => void,
): SyncToastRequest {
  const opensPopover =
    status.kind === 'save-refused' ||
    status.kind === 'no-edit-access' ||
    status.kind === 'edits-kept';
  return {
    key: syncStatusKey(status),
    content: statusToastContent(status, brain),
    pool,
    title: <StatusTitle status={status} brain={brain} />,
    description: <StatusBody status={status} brain={brain} />,
    dismissible,
    actions: {
      main: {
        kind: 'owned',
        control: opensPopover ? (
          <ShowPopoverAction />
        ) : (
          <StatusActions status={status} brain={brain} pool={pool} retryCreate={retryCreate} />
        ),
      },
    },
  };
}

function useSyncStatusToasts(
  issues: readonly ShownSyncStatus[],
  account: SyncAccountProblem | null,
  brain: SyncBrainKind,
  signInUrl: string | null,
  pool: SyncPool | null,
  retryCreate: (documentPath: string) => void,
): void {
  useEffect(() => {
    syncToastHosts += 1;
    return () => {
      syncToastHosts -= 1;
      queueMicrotask(() => {
        if (syncToastHosts === 0) closeAllSyncToasts();
      });
    };
  }, []);
  useEffect(() => {
    showSyncToasts(
      syncAlerts(issues, account).map((alert) =>
        'account' in alert
          ? accountToast(alert.account, signInUrl)
          : statusToast(alert.status, alert.dismissible, brain, pool, retryCreate),
      ),
    );
  });
}

export function SyncStatusIndicator({
  issues,
  brain,
  account = null,
  signInUrl = null,
  pool = null,
  onShownChange,
}: {
  issues: readonly ShownSyncStatus[];
  brain: SyncBrainKind;
  account?: SyncAccountProblem | null;
  signInUrl?: string | null;
  pool?: SyncPool | null;
  onShownChange?: (shown: boolean) => void;
}) {
  const { t } = useLingui();
  const [retryResult, announceRetryResult] = useAnnouncement();
  const lead = issues.at(0);
  const currentLead = useRef(lead);
  useLayoutEffect(() => {
    currentLead.current = lead;
  }, [lead]);
  const retryCreate = async (documentPath: string) => {
    const leading = currentLead.current;
    const secondary =
      leading !== undefined &&
      !(leading.kind === 'create-failed' && leading.documentPath === documentPath);
    const scope = getBrainScopeSignal();
    const created = await retryPageCreate(documentPath);
    if (created && secondary && !scope.aborted) announceRetryResult(t`Page created`);
  };
  const requests = useLeaveRequests();
  const shown = lead !== undefined || requests.length > 0;
  useLayoutEffect(() => {
    onShownChange?.(shown);
  }, [onShownChange, shown]);
  useEffect(() => hostSyncStatus(resolveStorageNamespace()), []);
  useLayoutEffect(() => hostLeaveRequests(), []);
  useSyncStatusToasts(issues, account, brain, signInUrl, pool, retryCreate);
  return (
    <>
      {shown ? (
        <ShownSyncDot
          status={lead ?? null}
          retryCreate={retryCreate}
          issues={issues}
          requests={requests}
          brain={brain}
          pool={pool}
        />
      ) : null}
      {createPortal(
        <span
          role="status"
          aria-atomic="false"
          className="sr-only"
          data-testid="sync-status-announcer"
        >
          {issues.map((issue, index) =>
            index === 0 || (issue.kind === 'create-failed' && issue.attempt !== 'refused') ? (
              <SyncStatusAnnouncement key={syncStatusKey(issue)} status={issue} brain={brain} />
            ) : null,
          )}
          {retryResult && <span key={retryResult.id}>{retryResult.text}</span>}
        </span>,
        document.body,
      )}
    </>
  );
}

function SyncStatusAnnouncement({
  status,
  brain,
}: {
  status: ShownSyncStatus;
  brain: SyncBrainKind;
}) {
  const { i18n } = useLingui();
  const readVoiced = () =>
    syncToastVoices(syncStatusKey(status), statusToastContent(status, brain));
  const toastVoices = useSyncExternalStore(subscribeSyncToasts, readVoiced, readVoiced);
  const toastAnnounces =
    status.kind === 'device-save-failed' || (isToastedSyncStatus(status) && toastVoices);
  const title = useStatusTitle(status, brain);
  const announcement =
    status.kind === 'create-failed' && isPageCreateRetrying(status.attempt)
      ? i18n._({
          ...msg({ message: 'Trying again to create {name}' }),
          values: { name: pageName(status.documentPath) },
        })
      : title;
  return toastAnnounces ? null : <span>{announcement}</span>;
}

function StatusTitle({ status, brain }: { status: ShownSyncStatus; brain: SyncBrainKind }) {
  const title = useStatusTitle(status, brain);
  const named =
    status.kind === 'create-failed'
      ? { documentPath: status.documentPath, message: createFailedTitle(status.attempt) }
      : namedStatusTitle(status);
  if (named !== undefined) {
    const name = <EntityName>{pageTitleOf(named.documentPath)}</EntityName>;
    return (
      <LocalizedTrans id={named.message.id} message={named.message.message} values={{ name }} />
    );
  }
  return title;
}

function focusSurvivingTarget(): void {
  const active = document.activeElement;
  if (active !== null && active !== document.body) return;
  for (const region of document.querySelectorAll<HTMLElement>('[data-editor-region]')) {
    if (focusEditorWithin(region)) return;
  }
  document.querySelector<HTMLElement>('[data-slot="shell-content"]')?.focus();
}

function StatusIcon({ status }: { status: ShownSyncStatus }) {
  if (status.kind === 'offline') return <NoticeIcon kind="offline" />;
  switch (syncStatusTone(status.kind)) {
    case 'red':
      return <NoticeIcon kind="error" />;
    case 'green':
      return <NoticeIcon kind="success" />;
    case 'gray':
      return <NoticeIcon kind="progress" />;
    case 'none':
      return null;
  }
}

function StatusCard({
  testId,
  lead,
  icon,
  title,
  description,
  copyable,
  children,
}: {
  testId: string;
  lead: boolean;
  icon?: ReactNode;
  title: ReactNode;
  description: ReactNode;
  copyable: boolean;
  children: ReactNode;
}) {
  const titleId = useId();
  return (
    <NoticeCard
      role="region"
      aria-labelledby={titleId}
      data-testid={testId}
      className="gap-y-2.5 rounded-none border-0 p-0 shadow-none"
    >
      {icon && (
        <div aria-hidden="true" className="col-start-1 row-start-1">
          {icon}
        </div>
      )}
      <NoticeMessage copyable={copyable}>
        {lead ? (
          <BasePopover.Title id={titleId} render={<NoticeTitle />}>
            {title}
          </BasePopover.Title>
        ) : (
          <NoticeTitle id={titleId}>{title}</NoticeTitle>
        )}
        {lead ? (
          <BasePopover.Description render={<NoticeDescription />}>
            {description}
          </BasePopover.Description>
        ) : (
          <NoticeDescription>{description}</NoticeDescription>
        )}
      </NoticeMessage>
      <NoticeActionRow>{children}</NoticeActionRow>
    </NoticeCard>
  );
}

function LeaveRequestCard({
  request,
  lead,
  stayRef,
  onChoose,
}: {
  request: LeaveRequest;
  lead: boolean;
  stayRef: Ref<HTMLButtonElement> | undefined;
  onChoose: () => void;
}) {
  const choose = (answer: () => void) => {
    onChoose();
    answer();
  };
  return (
    <StatusCard
      testId="sync-status-leave-request"
      lead={lead}
      title={messageContent(request.title)}
      description={request.description}
      copyable={false}
    >
      <Button
        ref={stayRef}
        size="sm"
        variant="ghost"
        className="h-auto min-h-7 max-w-full whitespace-normal wrap-anywhere"
        onClick={() => choose(request.stay.run)}
      >
        {request.stay.label}
      </Button>
      {request.actions.map((action) => (
        <NoticeActionControl
          key={action.label}
          variant="ghost"
          action={{
            kind: action.kind ?? 'act',
            label: action.label,
            onSelect: () => choose(action.run),
          }}
        />
      ))}
      <Button
        size="sm"
        variant="outline"
        className={cn(
          'h-auto min-h-7 max-w-full whitespace-normal wrap-anywhere',
          request.leave.destructive && 'text-destructive hover:text-destructive',
        )}
        onClick={() => choose(request.leave.run)}
      >
        {request.leave.label}
      </Button>
    </StatusCard>
  );
}

function SyncIssueCards({
  requests,
  issues,
  brain,
  pool,
  stayRef,
  onChoose,
  retryCreate,
}: {
  requests: readonly LeaveRequest[];
  issues: readonly ShownSyncStatus[];
  brain: SyncBrainKind;
  pool: SyncPool | null;
  stayRef: Ref<HTMLButtonElement>;
  onChoose: () => void;
  retryCreate: (documentPath: string) => void;
}) {
  const { t } = useLingui();
  return (
    <ul
      aria-label={t`Sync status`}
      data-testid="sync-status-issues"
      className="flex flex-col gap-2.5"
    >
      {requests.map((request, index) => (
        <li key={request.id} className="border-border not-first:border-t not-first:pt-2.5">
          <LeaveRequestCard
            request={request}
            lead={index === 0}
            stayRef={index === 0 ? stayRef : undefined}
            onChoose={onChoose}
          />
        </li>
      ))}
      {issues.map((issue, index) => (
        <li
          key={syncStatusKey(issue)}
          className="border-border not-first:border-t not-first:pt-2.5"
        >
          <StatusCard
            testId="sync-status-issue"
            lead={index === 0 && requests.length === 0}
            icon={<StatusIcon status={issue} />}
            title={<StatusTitle status={issue} brain={brain} />}
            description={<StatusBody status={issue} brain={brain} />}
            copyable={syncStatusTone(issue.kind) === 'red'}
          >
            <StatusActions status={issue} brain={brain} pool={pool} retryCreate={retryCreate} />
          </StatusCard>
        </li>
      ))}
    </ul>
  );
}

const QUESTION_KEEPING_CLOSES: ReadonlySet<BasePopover.Root.ChangeEventReason> = new Set([
  'trigger-hover',
  'focus-out',
]);

function ShownSyncDot({
  status,
  issues,
  requests,
  brain,
  pool,
  retryCreate,
}: {
  status: ShownSyncStatus | null;
  issues: readonly ShownSyncStatus[];
  requests: readonly LeaveRequest[];
  brain: SyncBrainKind;
  pool: SyncPool | null;
  retryCreate: (documentPath: string) => void;
}) {
  const { _ } = useLinguiContext();
  const { t } = useLingui();
  const statusTitle = useStatusTitle(status, brain);
  const asked = requests.toReversed();
  const leadRequest = asked.at(0);
  const title = leadRequest === undefined ? statusTitle : messageText(leadRequest.title, _);
  const shown = leadRequest === undefined ? status : null;
  const tone: SyncTone = shown === null ? 'red' : syncStatusTone(shown.kind);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const stayRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [popover] = useState(BasePopover.createHandle);
  const triggerId = useId();
  const leadRequestId = leadRequest?.id;
  useLayoutEffect(() => {
    if (leadRequestId === undefined) return;
    if (popover.isOpen) popover.open(triggerId);
    else setOpen(true);
    stayRef.current?.focus();
  }, [leadRequestId, popover, triggerId]);
  const changeOpen = (next: boolean, details: BasePopover.Root.ChangeEventDetails) => {
    if (next || requests.length === 0) {
      setOpen(next);
      return;
    }
    if (QUESTION_KEEPING_CLOSES.has(details.reason)) {
      details.cancel();
      return;
    }
    setOpen(false);
    stayOnEveryLeaveRequest();
  };
  useEffect(() => {
    const show = () => setOpen(true);
    popoverOpeners.add(show);
    return () => {
      popoverOpeners.delete(show);
    };
  }, []);
  useLayoutEffect(() => {
    const trigger = triggerRef.current;
    const popup = popupRef;
    return () => {
      const active = document.activeElement;
      if (active === null) return;
      if (!trigger?.contains(active) && !popup.current?.contains(active)) return;
      queueMicrotask(focusSurvivingTarget);
    };
  }, []);
  return (
    <Popover
      open={open}
      onOpenChange={changeOpen}
      handle={popover}
      modal={requests.length > 0 ? 'trap-focus' : false}
    >
      <PopoverTrigger
        id={triggerId}
        openOnHover
        delay={200}
        render={
          <Button
            ref={triggerRef}
            variant="ghost"
            size="icon-xs"
            aria-label={title}
            data-testid="sync-status-dot"
            data-tone={tone}
            className="ms-0.5 [-webkit-app-region:no-drag]"
          />
        }
      >
        {shown?.kind === 'offline' ? (
          <CloudOffIcon
            key={shown.kind}
            aria-hidden="true"
            className={cn(ENTERING_CLASS, 'size-3.5 text-muted-foreground')}
          />
        ) : (
          <span
            key={shown?.kind ?? 'leave-request'}
            aria-hidden="true"
            className={cn(
              ENTERING_CLASS,
              'size-(--ok-sync-dot-size) rounded-full',
              TONE_CLASS[tone],
            )}
          />
        )}
      </PopoverTrigger>
      <PopoverContent
        ref={popupRef}
        align="center"
        data-testid="sync-status-popover"
        aria-modal={requests.length > 0 || undefined}
        className="max-h-(--available-height) w-[356px] p-3"
        initialFocus={leadRequest === undefined ? undefined : () => stayRef.current ?? true}
      >
        {/* biome-ignore lint/a11y/useSemanticElements: <fieldset> groups form controls; this scroll area of status cards needs a named group role for its keyboard stop. */}
        <div
          data-testid="sync-status-scroll"
          role="group"
          aria-label={t`Sync status`}
          // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- keyboard-focusable scroll container — a card can hold no control, such as an offline card listing many waiting pages, and Safari leaves overflow:auto elements out of the tab order.
          tabIndex={0}
          className="subtle-scrollbar -my-1 -ms-1 -me-2.5 flex min-h-0 flex-col gap-2.5 overflow-y-auto overscroll-contain py-1 ps-1 pe-2.5 outline-none focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          <SyncIssueCards
            requests={asked}
            issues={issues}
            brain={brain}
            pool={pool}
            stayRef={stayRef}
            retryCreate={retryCreate}
            onChoose={() => {
              if (requests.length < 2) setOpen(false);
            }}
          />
          <NoticeFocusAfterRemoval value={() => popupRef.current ?? triggerRef.current}>
            <RecoveryCopies />
          </NoticeFocusAfterRemoval>
        </div>
        {leadRequest === undefined ? null : (
          <BasePopover.Close tabIndex={-1} className="sr-only">
            <Trans>Close</Trans>
          </BasePopover.Close>
        )}
      </PopoverContent>
    </Popover>
  );
}

export function SyncStatusDot({
  onShownChange,
}: {
  readonly onShownChange?: (shown: boolean) => void;
} = {}) {
  const { issues, account, showsAccountProblems } = useBrainSyncStatus();
  useLayoutEffect(() => {
    if (showsAccountProblems) return hostSyncDotAccountProblems();
  }, [showsAccountProblems]);
  const { providerPool } = useDocumentContext();
  const brain: SyncBrainKind = isCloudBrain() ? 'cloud' : 'local';
  const { loginUrl } = useBrainNavigationState();
  return (
    <SyncStatusIndicator
      issues={issues}
      brain={brain}
      account={account}
      signInUrl={loginUrl}
      pool={providerPool}
      onShownChange={onShownChange}
    />
  );
}
