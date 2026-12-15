import { cloudBrainBaseUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import {
  type CloudFolderPauseReason,
  type CloudFolderPhase,
  type CloudFolderSafetyExpectation,
  type CloudFolderState,
  type CloudFolderUnbindResult,
  cloudFolderRecoveryIsAutomatic,
  cloudFolderRestartAction,
  isCloudFolderSyncStateProblem,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { msg, t } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { Link, useParams, useRouter } from '@tanstack/react-router';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { accountReturnState, useAccountReturn } from '@/cloud-web/account-return';
import { isPlainActivation, openShellPage } from '@/cloud-web/brain-switch';
import { DEVICE_BACKGROUND_PROCESS_SECTION } from '@/cloud-web/settings-sections';
import { CloudFolderBranchRequestHost } from '@/components/cloud/CloudFolderBranchDialog';
import { CloudFolderOutcomes, outcomesWorthShowing } from '@/components/cloud/CloudFolderOutcomes';
import { CloudFolderRecordsNotice } from '@/components/cloud/CloudFolderRecordsNotice';
import {
  CloudFolderReplaceDialog,
  checkFolderAgain,
} from '@/components/cloud/CloudFolderRootDialogs';
import { CloudFolderSafetyPanel } from '@/components/cloud/CloudFolderSafetyPanel';
import { ConfirmationDialog } from '@/components/confirmation/confirmation';
import { renderEntityName } from '@/components/entity-name';
import { Button } from '@/components/ui/base-button';
import { Spinner } from '@/components/ui/spinner';
import { appliedWindowView, subscribeAppliedWindowView } from '@/lib/applied-window-report';
import { useBackgroundHostIconPlace } from '@/lib/background-host-status';
import { getCloudBrain } from '@/lib/brain-capabilities';
import { withoutDismissed } from '@/lib/cloud-folder-attention';
import { useDismissedCloudFolderIncidents } from '@/lib/cloud-folder-dismissals';
import { folderRemovalChanges, safetyNoticeHolds } from '@/lib/cloud-folder-safety';
import {
  repairCloudFolder,
  retryCloudFolder,
  useReadableCloudFolderState,
} from '@/lib/cloud-folder-state';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import {
  type FolderLinkStatus,
  type FolderNotFoundCause,
  folderLinkOfCloud,
  folderStatusLabel,
} from '@/lib/folder-link';
import { pauseReasonLabel } from '@/lib/folder-pause';
import { isolatePath } from '@/lib/path-utils';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { toast } from '@/lib/toast';
import { useCloudFolderOpener } from '@/lib/use-cloud-folder-opener';
import {
  SettingsActionGroup,
  SettingsActionRow,
  SettingsRowLabel,
} from '@/settings/kit/settings-action-row';
import { SettingsNavButton } from '@/settings/kit/settings-nav-button';
import { SETTINGS_ROW_DESCRIPTION_CLASS } from '@/settings/kit/settings-row-classes';
import type { SettingsFieldStatus } from '@/settings/kit/settings-row-write';
import {
  SettingsSectionLayout,
  SettingsSectionStack,
} from '@/settings/kit/settings-section-layout';
import {
  type DesktopOperationWrite,
  useDesktopOperationWrite,
} from '@/settings/kit/use-desktop-operation-write';
import { useSetting } from '@/settings/root/use-setting';
import { useSettingsSearchScoped } from '@/settings/search/settings-search';
import { BrainFolderSyncPlaceholder } from './BrainSectionPlaceholders';
import { CloudFolderBranchesRow } from './CloudFolderBranchesRow';
import { CloudFolderRemoval } from './CloudFolderRemoval';
import {
  CloudFolderSetupStep,
  folderChoiceAnswer,
  folderChoiceRefusal,
  useFolderSetupWrite,
} from './CloudFolderSetupStep';
import {
  FolderNotFoundNotice,
  FolderNotLinked,
  FolderPathRow,
  FolderRowActions,
  FolderStatusLine,
} from './FolderLinkRow';
import {
  FolderLossNotices,
  FolderNotices,
  FolderStuckFiles,
  useFolderCommands,
  useFolderNoticesSeen,
} from './FolderSyncIssues';
import {
  type FolderLinkHold,
  type FolderView,
  linkedOutcome,
  SETTLED,
  UNLINKED,
  useFolderLinkHold,
} from './folder-link-hold';

type RowAction = 'locate' | 'change' | 'check';

type CheckState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'pending' }
  | { readonly kind: 'refused'; readonly message: string };

type StopRefusal = Extract<CloudFolderUnbindResult, { ok: false }>['reason'];

const PHASE_SAYS_STARTED: Readonly<Record<CloudFolderPhase, boolean>> = {
  starting: true,
  downloading: true,
  'up-to-date': true,
  syncing: true,
  repairing: true,
  offline: false,
  paused: false,
  'needs-attention': false,
  error: false,
};

export function BrainFolderSyncSection({ brainName }: { readonly brainName: string }) {
  const brainUrl = getCloudBrain()?.projectUrl;
  const bridge = window.okDesktop;
  if (brainUrl === undefined || bridge === undefined) return null;
  return <FolderSync key={brainUrl} projectUrl={brainUrl} bridge={bridge} brainName={brainName} />;
}

function BackgroundSyncGroup({ brainName }: { readonly brainName: string }) {
  const { t } = useLingui();
  const router = useRouter();
  const icon = useSetting('background.showIcon');
  const iconPlace = useBackgroundHostIconPlace();
  const { workspace, brain } = useParams({ strict: false });
  const origin = useAccountReturn({
    workspaceAlias: workspace ?? null,
    workspaceName: null,
    brainAlias: brain ?? null,
    brainName,
  });
  if (iconPlace === null || icon.answeredEntry === undefined || icon.readFailed || icon.value)
    return null;
  const path = DEVICE_BACKGROUND_PROCESS_SECTION.home.path;
  return (
    <SettingsSectionLayout entry="folderSync.backgroundSync" searchUnit="whole">
      <SettingsActionGroup>
        <SettingsActionRow
          entry={null}
          action={
            <SettingsNavButton
              render={
                <Link
                  to={path}
                  state={accountReturnState(origin)}
                  onClick={(event) => {
                    if (!isPlainActivation(event)) return;
                    event.preventDefault();
                    void openShellPage(router, {
                      name: t(DEVICE_BACKGROUND_PROCESS_SECTION.label),
                      arrivalPath: path,
                      focus: 'heading',
                      navigate: () =>
                        router.navigate({ to: path, state: accountReturnState(origin) }),
                    });
                  }}
                />
              }
            >
              <Trans>Manage</Trans>
            </SettingsNavButton>
          }
        >
          <SettingsRowLabel
            label={t`Enable background sync`}
            description={t`This folder syncs only while the app is open`}
          />
        </SettingsActionRow>
      </SettingsActionGroup>
    </SettingsSectionLayout>
  );
}

function useStopSyncingWrite(
  bridge: OkDesktopBridge,
  brainUrl: string,
  hold: FolderLinkHold,
): DesktopOperationWrite<string> {
  const { t } = useLingui();
  const refusalCopy = (reason: StopRefusal): string => {
    switch (reason) {
      case 'signed-out':
        return t`Sign in to this brain to stop syncing its folder.`;
      case 'stop-refused':
        return t`Couldn't stop syncing this folder because OpenKnowledge can't save some edits yet. Keep OpenKnowledge open and try again.`;
      case 'error':
        return t`Couldn't stop syncing this folder. Try again.`;
    }
  };
  return useDesktopOperationWrite(async (folder: string) => {
    const result = await hold.track(
      () => bridge.cloud.unbindFolder({ projectUrl: brainUrl }),
      (answer) => (answer.ok ? UNLINKED : SETTLED),
    );
    if (!result.ok) {
      console.warn('[folder-sync] stop syncing refused:', result.reason, result.message);
      return { kind: 'refused', reason: result.reason };
    }
    const target = (
      <code className="font-mono" translate="no">
        {isolatePath(folder)}
      </code>
    );
    toast.show({
      title: renderLocalizedMessage(msg({ message: 'Stopped syncing {target}' }), { target }),
      tone: 'success',
    });
    return { kind: 'succeeded' };
  }, refusalCopy);
}

function stopReason(
  status: FolderLinkStatus,
  reason: CloudFolderPauseReason | null,
  explained: boolean,
): CloudFolderPauseReason | null {
  if (explained || (status.kind !== 'paused' && status.kind !== 'error')) return null;
  return reason;
}

function shownStatus(status: SettingsFieldStatus, attempted: boolean): SettingsFieldStatus {
  return status === 'saved' || attempted ? status : 'idle';
}

function startRetryText(state: CloudFolderState): string | null {
  switch (state.startRetry) {
    case 'waiting':
      return t`OpenKnowledge keeps trying on its own`;
    case 'starting':
      return t`Trying again now`;
    case 'stopped':
      return t`Could not sync, and automatic retries stopped`;
    case null:
    case undefined:
      return null;
  }
}

function useRetryOutcome(state: CloudFolderState | null | undefined): string {
  const { t } = useLingui();
  const startRetry = state?.startRetry ?? null;
  const phase = state?.phase ?? null;
  const lastStartRetry = useRef(startRetry);
  const [outcome, setOutcome] = useState('');
  useEffect(() => {
    const previous = lastStartRetry.current;
    lastStartRetry.current = startRetry;
    if (startRetry !== null || phase === null || !PHASE_SAYS_STARTED[phase]) {
      setOutcome('');
      return;
    }
    if (previous === 'starting') setOutcome(t`Folder sync started again`);
  }, [startRetry, phase, t]);
  return outcome;
}

function FolderSync({
  projectUrl: brainUrl,
  bridge,
  brainName,
}: {
  readonly brainName: string;
  readonly projectUrl: string;
  readonly bridge: OkDesktopBridge;
}) {
  const { t, i18n } = useLingui();
  const applied = useSyncExternalStore(subscribeAppliedWindowView, appliedWindowView, () => null);
  const folderState = useReadableCloudFolderState(brainUrl);
  const dismissed = useDismissedCloudFolderIncidents(brainUrl);
  const windowShowsBrain =
    bridge.windowKind !== 'main' ||
    (applied?.kind === 'brain' &&
      applied.brain.host === 'cloud' &&
      cloudBrainBaseUrl(applied.brain.account.server, applied.brain.brainId) === brainUrl);
  const live = windowShowsBrain ? folderState : undefined;
  const liveView: FolderView | undefined = live === undefined ? undefined : { state: live };
  const { view, hold } = useFolderLinkHold(brainUrl, liveView);
  const reported = view === undefined ? undefined : view.state;
  const state = reported == null ? reported : withoutDismissed(reported, dismissed);
  const link = state === undefined ? undefined : folderLinkOfCloud(state);
  const currentFolder = link?.folder ?? null;
  const safety = state?.safety ?? null;
  const expect: CloudFolderSafetyExpectation | null =
    safety === null || safety.bindingId === null
      ? null
      : { bindingId: safety.bindingId, generation: safety.generation };
  const notFound: FolderNotFoundCause | null =
    link !== undefined && link.folder !== null && link.status.kind === 'not-found'
      ? link.status.cause
      : null;

  const pauseReason = state?.pauseReason ?? null;
  const recordsProblem = isCloudFolderSyncStateProblem(pauseReason) ? pauseReason : null;

  const [setupOpen, setSetupOpen] = useState(false);
  const [stopping, setStopping] = useState<{
    readonly folder: string;
    readonly unsynced: boolean;
    readonly tried: boolean;
    readonly open: boolean;
  } | null>(null);
  const [replacing, setReplacing] = useState(false);
  const [check, setCheck] = useState<CheckState>({ kind: 'idle' });
  const [restarting, setRestarting] = useState(false);
  const [confirmingRepair, setConfirmingRepair] = useState(false);
  const rowKey =
    link === undefined
      ? 'loading'
      : link.folder === null
        ? 'not-linked'
        : `${notFound ?? 'linked'}:${link.folder}`;
  const [attempt, setAttempt] = useState<{
    readonly action: RowAction;
    readonly row: string;
  } | null>(null);
  if (attempt !== null && attempt.row !== rowKey) setAttempt(null);
  if (setupOpen && state != null) setSetupOpen(false);

  const folderAction = useRef<HTMLButtonElement>(null);
  const stopTrigger = useRef<HTMLButtonElement>(null);
  const replaceTrigger = useRef<HTMLButtonElement>(null);
  const checkTrigger = useRef<HTMLButtonElement>(null);
  const restartFocused = useRef(false);
  const noticeFocused = useRef(false);

  const setup = useFolderSetupWrite(bridge.cloud, brainUrl, hold);
  const pick = useDesktopOperationWrite(
    async () =>
      folderChoiceAnswer(
        await hold.track(() => bridge.cloud.changeFolder({ projectUrl: brainUrl }), linkedOutcome),
      ),
    folderChoiceRefusal,
  );
  const stopSyncing = useStopSyncingWrite(bridge, brainUrl, hold);
  const commands = useFolderCommands();
  const opener = useCloudFolderOpener(brainUrl, rowKey);
  const retryOutcome = useRetryOutcome(state);
  const searched = useSettingsSearchScoped();
  useFolderNoticesSeen(brainUrl, searched ? null : (state ?? null));

  if (stopping?.open === true && !stopSyncing.saving && stopping.folder !== currentFolder)
    setStopping({ ...stopping, open: false });

  const busy =
    setupOpen || pick.saving || stopSyncing.saving || check.kind === 'pending' || hold.holding;
  const attempted = attempt?.action ?? null;
  const inFlight = (action: RowAction, saving: boolean) =>
    attempted === action && (saving || hold.holding);
  const changing = inFlight('change', pick.saving);
  const locating = inFlight('locate', pick.saving);
  const pickStatus = shownStatus(pick.status, attempted === 'locate' || attempted === 'change');
  const checkStatus: SettingsFieldStatus =
    attempted === 'check' && check.kind === 'refused' ? { message: check.message } : 'idle';
  const linkedRowStatus =
    pickStatus === 'idle' && setup.write.status === 'saved' ? 'saved' : pickStatus;
  const notLinkedRowStatus = stopSyncing.status === 'saved' ? 'saved' : 'idle';
  const noticeStatus = attempted === 'check' ? checkStatus : pickStatus;
  const restart = state == null ? null : cloudFolderRestartAction(state);
  const offersRestart = restart !== null;

  useEffect(() => {
    if (offersRestart || !restartFocused.current) return;
    restartFocused.current = false;
    folderAction.current?.focus();
  }, [offersRestart]);

  useEffect(() => {
    if (notFound !== null || busy || !noticeFocused.current) return;
    noticeFocused.current = false;
    if (document.activeElement === document.body) folderAction.current?.focus();
  }, [notFound, busy]);

  const noticeFocus = {
    onFocus: () => {
      noticeFocused.current = true;
    },
    onBlur: () => {
      noticeFocused.current = false;
    },
  };

  const choose = (action: 'locate' | 'change') => {
    hold.start();
    if (pick.commit(undefined)) setAttempt({ action, row: rowKey });
  };
  const checkAgain = (shown: CloudFolderSafetyExpectation) => {
    if (check.kind === 'pending') return;
    hold.start();
    setAttempt({ action: 'check', row: rowKey });
    setCheck({ kind: 'pending' });
    void hold
      .track(
        () => checkFolderAgain(brainUrl, shown),
        () => SETTLED,
      )
      .then((answer) => {
        switch (answer.kind) {
          case 'refused':
            setCheck({ kind: 'refused', message: answer.message });
            return;
          case 'replace':
            setCheck({ kind: 'idle' });
            setReplacing(true);
            return;
          case 'reconnected':
            setCheck({ kind: 'idle' });
            return;
        }
      });
  };
  const askStopSyncing = (folder: string) =>
    setStopping({
      folder,
      unsynced: reported != null && folderRemovalChanges(reported) === 'may-have-changes',
      tried: false,
      open: true,
    });
  const settlingDetail = (status: FolderLinkStatus): string | null => {
    const settling = state?.safety?.settling ?? null;
    if (status.kind !== 'working' || status.work !== 'settling' || settling == null) return null;
    const path = settling.activePath;
    if (path !== null) return t`Still changing: ${path}`;
    if (settling.waitingSinceMs === null) return null;
    const since = new Intl.DateTimeFormat(i18n.locale || undefined, { timeStyle: 'short' }).format(
      new Date(settling.waitingSinceMs),
    );
    return t`Waiting since ${since}`;
  };
  const rowStatusLabel = (status: FolderLinkStatus): string => {
    const head = folderStatusLabel(status);
    const detail = settlingDetail(status);
    if (detail !== null) {
      const why = detail;
      return t`${head} · ${why}`;
    }
    const reason = stopReason(
      status,
      pauseReason,
      recordsProblem !== null || safetyNoticeHolds(safety).length > 0,
    );
    if (reason === null) return head;
    const why = pauseReasonLabel(reason);
    return status.kind === 'error' && reason === 'crashed' ? why : t`${head} · ${why}`;
  };
  const restartFolder = () => {
    if (restarting || (restart !== 'restart' && restart !== 'retry-now')) return;
    commands.clear();
    setRestarting(true);
    void retryCloudFolder(brainUrl).then(() => setRestarting(false));
  };
  const repairFolder = () => {
    setConfirmingRepair(false);
    commands.run(() => repairCloudFolder(brainUrl));
  };
  const retrying = restarting || restart === 'retrying-now';
  const restartButton =
    restart === null ? null : (
      <Button
        variant="outline-mono"
        size="sm"
        disabled={busy || retrying}
        focusableWhenDisabled={retrying}
        aria-busy={retrying}
        data-testid="cloud-folder-retry"
        onClick={restartFolder}
        onFocus={() => {
          restartFocused.current = true;
        }}
        onBlur={() => {
          restartFocused.current = false;
        }}
      >
        {retrying ? <Spinner aria-hidden="true" /> : null}
        <span>
          {restart === 'retry-now' ? (
            <Trans>Retry now</Trans>
          ) : restart === 'retrying-now' ? (
            <Trans>Retrying</Trans>
          ) : (
            <Trans>Restart folder sync</Trans>
          )}
        </span>
      </Button>
    );
  const offersRepair = state != null && notFound === null && !cloudFolderRecoveryIsAutomatic(state);
  const outdatedHost =
    state != null && state.automaticRecovery === undefined && state.phase !== 'starting';
  const retryText = state == null ? null : startRetryText(state);

  return (
    <SettingsSectionStack>
      <SettingsSectionLayout
        entry="folderSync.folder"
        searchUnit="whole"
        hideTitle
        description={
          <Trans>Keep this brain as files on this device, with changes syncing both ways.</Trans>
        }
      >
        {link === undefined ? (
          <BrainFolderSyncPlaceholder />
        ) : (
          <>
            {state == null ? null : (
              <>
                <CloudFolderSafetyPanel key={state.folder} projectUrl={brainUrl} safety={safety} />
                {recordsProblem === null ? null : (
                  <CloudFolderRecordsNotice
                    problem={recordsProblem}
                    backup={state.syncStateBackup ?? null}
                    status={pickStatus}
                    action={
                      <Button
                        ref={folderAction}
                        size="sm"
                        disabled={busy}
                        focusableWhenDisabled={changing}
                        aria-busy={changing}
                        onClick={() => choose('change')}
                      >
                        {changing ? <Spinner aria-hidden="true" /> : null}
                        <span>
                          <Trans>Choose new folder</Trans>
                        </span>
                      </Button>
                    }
                  />
                )}
                {safety !== null && outcomesWorthShowing(safety) ? (
                  <CloudFolderOutcomes safety={safety} />
                ) : null}
                <FolderLossNotices
                  projectUrl={brainUrl}
                  state={state}
                  onDismissed={() => folderAction.current?.focus()}
                  onDismissRefused={commands.fail}
                />
              </>
            )}
            <SettingsActionGroup>
              {link.folder === null || state == null ? (
                <SettingsActionRow
                  entry={null}
                  action={
                    <FolderRowActions status={notLinkedRowStatus}>
                      <Button
                        ref={folderAction}
                        variant="outline-mono"
                        size="sm"
                        disabled={busy}
                        onClick={() => setSetupOpen(true)}
                      >
                        <Trans>Choose folder</Trans>
                      </Button>
                    </FolderRowActions>
                  }
                >
                  <SettingsRowLabel label={<Trans>Folder</Trans>} />
                  <FolderNotLinked />
                </SettingsActionRow>
              ) : (
                <>
                  <FolderPathRow
                    folder={link.folder}
                    open={notFound === null ? { label: t`Open folder`, run: opener.open } : null}
                    openError={opener.error}
                  >
                    {notFound === null ? (
                      <FolderStatusLine label={rowStatusLabel(link.status)} />
                    ) : null}
                    {retryText === null ? null : (
                      <span
                        className={SETTINGS_ROW_DESCRIPTION_CLASS}
                        aria-hidden="true"
                        data-testid="cloud-folder-retrying-hint"
                      >
                        {retryText}
                      </span>
                    )}
                    {state.lastError === null ? null : (
                      <span className="text-1sm leading-snug text-destructive">
                        {escapeNameForDisplay(state.lastError)}
                      </span>
                    )}
                    {outdatedHost ? (
                      <span
                        className={SETTINGS_ROW_DESCRIPTION_CLASS}
                        data-testid="cloud-folder-outdated-host"
                      >
                        {t`Restart OpenKnowledge to finish updating folder sync. Until then, files that fail to sync won't recover on their own.`}
                      </span>
                    ) : null}
                  </FolderPathRow>
                  {recordsProblem !== null ? null : notFound === null ? (
                    <SettingsActionRow
                      entry={null}
                      action={
                        <FolderRowActions status={linkedRowStatus}>
                          {restartButton}
                          <Button
                            ref={folderAction}
                            variant="outline-mono"
                            size="sm"
                            disabled={busy}
                            focusableWhenDisabled={changing}
                            aria-busy={changing}
                            onClick={() => choose('change')}
                          >
                            {changing ? <Spinner aria-hidden="true" /> : null}
                            <span>
                              <Trans>Change folder</Trans>
                            </span>
                          </Button>
                        </FolderRowActions>
                      }
                    >
                      <SettingsRowLabel label={<Trans>Folder</Trans>} />
                    </SettingsActionRow>
                  ) : (
                    <FolderNotFoundNotice cause={notFound} status={noticeStatus}>
                      {notFound === 'replaced' ? (
                        expect === null ? null : (
                          <Button
                            ref={replaceTrigger}
                            size="sm"
                            disabled={busy}
                            onClick={() => setReplacing(true)}
                          >
                            <Trans>Use this folder</Trans>
                          </Button>
                        )
                      ) : expect === null ? null : (
                        <Button
                          ref={checkTrigger}
                          size="sm"
                          disabled={busy}
                          focusableWhenDisabled={check.kind === 'pending'}
                          aria-busy={check.kind === 'pending'}
                          onClick={() => checkAgain(expect)}
                          {...noticeFocus}
                        >
                          {check.kind === 'pending' ? <Spinner aria-hidden="true" /> : null}
                          <span>
                            <Trans>Check again</Trans>
                          </span>
                        </Button>
                      )}
                      <Button
                        ref={folderAction}
                        variant={expect === null ? 'default' : 'outline-mono'}
                        size="sm"
                        disabled={busy}
                        focusableWhenDisabled={locating}
                        aria-busy={locating}
                        onClick={() => choose('locate')}
                        {...noticeFocus}
                      >
                        {locating ? <Spinner aria-hidden="true" /> : null}
                        <span>
                          <Trans>Locate folder</Trans>
                        </span>
                      </Button>
                      {restartButton}
                    </FolderNotFoundNotice>
                  )}
                  {offersRepair ? (
                    <SettingsActionRow
                      entry={null}
                      action={
                        confirmingRepair ? (
                          <div className="flex flex-wrap items-center justify-end gap-2">
                            <Button
                              size="sm"
                              disabled={commands.busy}
                              data-testid="cloud-folder-repair-confirm"
                              onClick={repairFolder}
                            >
                              <Trans>Confirm</Trans>
                            </Button>
                            <Button
                              variant="ghost-mono"
                              size="sm"
                              data-testid="cloud-folder-repair-cancel"
                              onClick={() => setConfirmingRepair(false)}
                            >
                              <Trans>Cancel</Trans>
                            </Button>
                          </div>
                        ) : (
                          <Button
                            variant="outline-mono"
                            size="sm"
                            disabled={busy}
                            data-testid="cloud-folder-repair"
                            onClick={() => setConfirmingRepair(true)}
                          >
                            <Trans>Repair folder sync</Trans>
                          </Button>
                        )
                      }
                    >
                      <SettingsRowLabel label={<Trans>Repair folder sync</Trans>} />
                      {confirmingRepair ? (
                        <span
                          className={SETTINGS_ROW_DESCRIPTION_CLASS}
                          data-testid="cloud-folder-repair-confirm-text"
                        >
                          {t`Rescans the folder and reconnects every file that isn't syncing. Nothing is deleted; if a file differs from its cloud copy you'll be asked which to keep.`}
                        </span>
                      ) : null}
                    </SettingsActionRow>
                  ) : null}
                  <SettingsActionRow
                    entry={null}
                    action={
                      <Button
                        ref={stopTrigger}
                        variant="outline-mono"
                        size="sm"
                        disabled={busy}
                        onClick={() => askStopSyncing(link.folder)}
                      >
                        <Trans>Stop syncing</Trans>
                      </Button>
                    }
                  >
                    <SettingsRowLabel label={<Trans>Stop syncing</Trans>} />
                  </SettingsActionRow>
                  {notFound !== null ? null : (
                    <CloudFolderBranchesRow
                      key={link.folder}
                      projectUrl={brainUrl}
                      busy={busy}
                      safety={safety}
                    />
                  )}
                </>
              )}
            </SettingsActionGroup>
            {commands.error === null ? null : (
              <p
                role="alert"
                className="text-1sm leading-snug text-destructive"
                data-testid="cloud-folder-command-error"
              >
                {commands.error}
              </p>
            )}
            <p className="sr-only" role="status" data-testid="cloud-folder-start-retry-status">
              {retryText ?? retryOutcome}
            </p>
          </>
        )}
      </SettingsSectionLayout>
      {state == null || link === undefined || link.folder === null ? null : (
        <>
          <BackgroundSyncGroup brainName={brainName} />
          <FolderStuckFiles
            projectUrl={brainUrl}
            state={state}
            commands={commands}
            onOpenFolder={opener.open}
            onLastDismissed={() => folderAction.current?.focus()}
          />
          <FolderNotices state={state} />
        </>
      )}
      <CloudFolderRemoval
        unlink={stopSyncing}
        hold={hold}
        state={reported}
        unavailable={notFound !== null || recordsProblem !== null}
        brainName={brainName}
        bridge={bridge}
        projectUrl={brainUrl}
        busy={busy}
        folderAction={folderAction}
      />
      {setupOpen ? (
        <CloudFolderSetupStep
          projectUrl={brainUrl}
          cloud={bridge.cloud}
          write={setup.write}
          refusal={setup.refusal}
          settling={hold.holding}
          onStart={hold.start}
          returnFocus={folderAction}
          onClose={() => setSetupOpen(false)}
        />
      ) : null}
      <ConfirmationDialog
        open={stopping?.open === true}
        onOpenChange={(open) => {
          if (!open && stopping !== null) setStopping({ ...stopping, open: false });
        }}
        title={t`Stop syncing this folder?`}
        description={
          stopping === null ? undefined : (
            <StopSyncingConsequence
              folder={stopping.folder}
              brainName={brainName}
              unsynced={stopping.unsynced}
              canRelink={recordsProblem === null}
            />
          )
        }
        action={t`Stop syncing`}
        pendingAction={t`Stopping`}
        destructive={false}
        pending={stopSyncing.saving || hold.holding}
        failure={
          stopping?.tried === true && typeof stopSyncing.status === 'object'
            ? stopSyncing.status.message
            : null
        }
        onConfirm={() => {
          if (stopping === null || !stopping.open) return;
          hold.start();
          if (stopSyncing.commit(stopping.folder)) setStopping({ ...stopping, tried: true });
        }}
        finalFocus={() => stopTrigger.current ?? folderAction.current}
      />
      {link !== undefined && link.folder !== null && notFound !== null && expect !== null ? (
        <CloudFolderReplaceDialog
          projectUrl={brainUrl}
          folder={link.folder}
          expect={expect}
          open={replacing}
          onOpenChange={setReplacing}
          onStart={hold.start}
          onAnswer={hold.settle}
          finalFocus={() => replaceTrigger.current ?? checkTrigger.current ?? folderAction.current}
        />
      ) : null}
      <CloudFolderBranchRequestHost />
    </SettingsSectionStack>
  );
}

function StopSyncingConsequence({
  folder,
  brainName,
  unsynced,
  canRelink,
}: {
  readonly folder: string;
  readonly brainName: string;
  readonly unsynced: boolean;
  readonly canRelink: boolean;
}) {
  if (!canRelink)
    return (
      <Trans>
        <bdi dir="ltr" translate="no" className="font-mono break-all">
          {folder}
        </bdi>{' '}
        stops syncing and keeps its files. {renderEntityName(brainName)} stays in the cloud. To sync
        it again, choose a new, empty folder.
      </Trans>
    );
  return (
    <>
      <Trans>
        <bdi dir="ltr" translate="no" className="font-mono break-all">
          {folder}
        </bdi>{' '}
        stops syncing and keeps its files. {renderEntityName(brainName)} stays in the cloud, and you
        can choose this folder again later.
      </Trans>
      {unsynced ? (
        <span className="mt-3 block">
          <Trans>
            Changes that haven't synced yet stay in the folder and sync when you choose it again.
          </Trans>
        </span>
      ) : null}
    </>
  );
}
