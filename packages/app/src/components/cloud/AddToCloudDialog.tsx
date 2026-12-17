import { cloudConvertWaitingFileCount } from '@inkeep/openknowledge-core/desktop-bridge';
import type { BrainAudience } from '@inkeep/openknowledge-core/public-api';
import type { MessageDescriptor } from '@lingui/core';
import { msg, plural } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { Building2, Lock } from 'lucide-react';
import { use, useEffect, useEffectEvent, useId, useReducer, useRef, useState } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { useFailureToast } from '@/components/failure-toast';
import {
  type AliasLookup,
  BrainUrlAnnouncement,
  BrainUrlPreview,
  URL_LINE_HEIGHT,
  useBrainAliasPreview,
} from '@/components/launcher/brain-url-preview';
import { DialogFailureMessage } from '@/components/notice-message';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/base-alert-dialog';
import { Button } from '@/components/ui/base-button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/base-dialog';
import { Field, FieldControl, FieldError, FieldLabel } from '@/components/ui/base-field';
import { Label } from '@/components/ui/base-label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/base-select';
import { Spinner } from '@/components/ui/spinner';
import { subscribeEditingResumed, useBrainOpenState } from '@/lib/brain-open-store';
import {
  CLOUD_CONVERT_INCLUDE_ALL,
  type CloudBrainNameProblem,
  type CloudConvertReadyPreview,
  CONVERT_STATUS_POLL_MS,
  cloudBrainNameProblem,
  isConvertStageTerminal,
} from '@/lib/cloud-convert';
import { reportCloudConvertStatus } from '@/lib/cloud-convert-running';
import type {
  CloudConvertPlanLimitBilling,
  CloudConvertPreview,
  CloudConvertStartResult,
  CloudConvertStatus,
  OkDesktopBridge,
} from '@/lib/desktop-bridge-types';
import { useDialogFocusReturn } from '@/lib/focus-return';
import { thisComputerLabel } from '@/lib/platform-labels';
import { desktopUpdateGuidance } from '@/lib/public-api-guidance';
import { REASON_COPY } from '@/lib/reason-copy';
import { AddToCloudProgress } from './AddToCloudProgress';
import { AddToCloudReview, branchProblemsBlock, convertNeedsBranches } from './AddToCloudReview';
import { AddToCloudWaiting } from './AddToCloudWaiting';
import {
  PREVIEW_FAILURE_COPY,
  PROBLEM_COPY,
  planLimitRemedy,
  previewFailure,
  STAGE_LABELS,
  START_FAILURE_COPY,
} from './add-to-cloud-copy';
import { forgetAddToCloudResume, noteAddToCloudResume } from './add-to-cloud-resume';
import {
  type AddToCloudPreview,
  addToCloudStateLabel,
  canResume,
  canStart,
  dismissesOnClose,
  IDLE_ADD_TO_CLOUD,
  isHandoffPending,
  isPreviewBusy,
  isRunActive,
  previewOf,
  type SetupStep,
  type StartFailure,
  showsFolderStage,
  transitionAddToCloud,
} from './add-to-cloud-state';
import { branchSelections, initialBranchChoices } from './CloudFolderBranchPicker';
import { MoveStartAcceptedContext } from './move-failure-arrival';

export type AddToCloudBridge = {
  readonly cloud: Pick<
    OkDesktopBridge['cloud'],
    | 'convertPreview'
    | 'convertAliasPreview'
    | 'convertStart'
    | 'convertStatus'
    | 'convertStop'
    | 'convertDismiss'
    | 'convertResume'
  >;
};

type AddToCloudStep = SetupStep | 'progress';

interface Destination {
  readonly workspaceId: string | null;
  readonly name: string;
  readonly audience: BrainAudience;
}

const EMPTY_DESTINATION: Destination = { workspaceId: null, name: '', audience: 'team' };

const NO_PREVIEW_YET: AddToCloudPreview = { kind: 'loading', previous: null };

function seedDestination(preview: CloudConvertReadyPreview, current: Destination): Destination {
  const creatable = preview.workspaces.filter((workspace) => workspace.canCreate);
  const keepWorkspace = creatable.some(
    (workspace) => workspace.workspaceId === current.workspaceId,
  );
  return {
    workspaceId: keepWorkspace ? current.workspaceId : (creatable[0]?.workspaceId ?? null),
    name: current.name.trim() === '' ? preview.projectName : current.name,
    audience: current.audience,
  };
}

function audienceOf(value: string): BrainAudience {
  return value === 'restricted' ? 'restricted' : 'team';
}

async function readStatus(bridge: AddToCloudBridge): Promise<CloudConvertStatus | null> {
  try {
    const status = await bridge.cloud.convertStatus();
    reportCloudConvertStatus(status);
    return status;
  } catch (error) {
    console.warn('[AddToCloudDialog] convertStatus failed:', error);
    return null;
  }
}

async function readPreview(
  bridge: AddToCloudBridge,
  interactive: boolean,
): Promise<CloudConvertPreview> {
  try {
    return await bridge.cloud.convertPreview({ interactive });
  } catch (error) {
    console.warn('[AddToCloudDialog] convertPreview failed:', error);
    return { ok: false, reason: 'unavailable' };
  }
}

const NAME_PROBLEM_COPY: Record<CloudBrainNameProblem, MessageDescriptor> = {
  empty: msg`Enter a brain name.`,
  'too-long': msg`Use 120 characters or fewer.`,
};

interface AddToCloudDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  bridge: AddToCloudBridge;
  runFound?: CloudConvertStatus | null;
  signInOnOpen?: boolean;
}

export function AddToCloudDialog({
  open,
  onOpenChange,
  bridge,
  runFound = null,
  signInOnOpen = true,
}: AddToCloudDialogProps) {
  const { t } = useLingui();
  const recordMoveStartAccepted = use(MoveStartAcceptedContext);
  const idPrefix = useId();
  const workspaceTriggerId = `${idPrefix}-workspace`;
  const updateNoteId = `${idPrefix}-workspace-update`;
  const workspaceErrorId = `${idPrefix}-workspace-error`;
  const audienceTriggerId = `${idPrefix}-audience`;
  const urlId = `${idPrefix}-url`;
  const blockersHeadingId = `${idPrefix}-blockers`;
  const branchProblemsId = `${idPrefix}-branch-problems`;
  const waitingIntroId = `${idPrefix}-waiting-intro`;
  const startErrorId = `${idPrefix}-start-error`;
  const stopErrorId = `${idPrefix}-stop-error`;
  const resumeErrorId = `${idPrefix}-resume-error`;
  const closeErrorId = `${idPrefix}-close-error`;

  const [state, send] = useReducer(transitionAddToCloud, IDLE_ADD_TO_CLOUD);
  const [destination, setDestination] = useState<Destination>(EMPTY_DESTINATION);
  const [nameTouched, setNameTouched] = useState(false);
  const [destinationSubmitted, setDestinationSubmitted] = useState(false);
  const [reviewWhenChecked, setReviewWhenChecked] = useState(false);
  const [closing, setClosing] = useState<'idle' | 'pending' | 'failed'>('idle');
  const openPhase = useBrainOpenState().phase;

  const titleRef = useRef<HTMLHeadingElement | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const workspaceTriggerRef = useRef<HTMLButtonElement | null>(null);
  const focusNameOnReadyRef = useRef(false);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const startButtonRef = useRef<HTMLButtonElement | null>(null);
  const checkingAgainRef = useRef(false);
  const timesLeftRef = useRef(0);
  const focusReturn = useDialogFocusReturn(open, popupRef);
  const signedInOnOpenRef = useRef(false);

  const [openedFor, setOpenedFor] = useState(false);
  if (open !== openedFor) {
    setOpenedFor(open);
    if (open) {
      send({ kind: 'opened' });
      if (runFound !== null) send({ kind: 'run-found', status: runFound });
      setDestination(EMPTY_DESTINATION);
      setNameTouched(false);
      setDestinationSubmitted(false);
      setReviewWhenChecked(false);
      setClosing('idle');
    }
  }

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    focusNameOnReadyRef.current = true;
    signedInOnOpenRef.current = false;
    void readStatus(bridge).then((current) => {
      if (cancelled) return;
      send(current === null ? { kind: 'no-run-found' } : { kind: 'run-found', status: current });
    });
    return () => {
      cancelled = true;
    };
  }, [open, bridge]);

  const setup = state.kind === 'setup' ? state : null;
  const run = state.kind === 'running' ? state : null;
  const previewRequest = setup?.request ?? null;

  const signInRightAway = useEffectEvent((): boolean => {
    if (!signInOnOpen || signedInOnOpenRef.current) return false;
    signedInOnOpenRef.current = true;
    noteAddToCloudResume();
    send({ kind: 'preview-requested', interactive: true });
    return true;
  });

  useEffect(() => {
    if (!open || previewRequest === null) return;
    let cancelled = false;
    const { seq, interactive } = previewRequest;
    void readPreview(bridge, interactive).then(async (result) => {
      if (cancelled) return;
      if (result.ok) {
        send({ kind: 'preview-loaded', seq, preview: result });
        setDestination((current) => seedDestination(result, current));
        if (focusNameOnReadyRef.current) {
          focusNameOnReadyRef.current = false;
          requestAnimationFrame(() => nameInputRef.current?.focus());
        }
        return;
      }
      if (result.reason === 'converting') {
        const current = await readStatus(bridge);
        if (cancelled) return;
        if (current !== null) {
          send({ kind: 'run-found', status: current });
          return;
        }
      }
      if (!interactive && result.reason === 'sign-in-required' && signInRightAway()) return;
      send({ kind: 'preview-failed', seq, reason: result.reason });
    });
    return () => {
      cancelled = true;
    };
  }, [open, previewRequest, bridge]);

  const runActive = isRunActive(state);

  useEffect(() => {
    if (!runActive) return;
    let cancelled = false;
    let inFlight = false;
    const tick = () => {
      if (inFlight) return;
      inFlight = true;
      void readStatus(bridge).then((next) => {
        inFlight = false;
        if (cancelled || next === null) return;
        send({ kind: 'status-read', status: next });
      });
    };
    tick();
    const timer = setInterval(tick, CONVERT_STATUS_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [runActive, bridge]);

  const step: AddToCloudStep = run !== null ? 'progress' : (setup?.step ?? 'destination');
  const previewState = setup?.preview ?? NO_PREVIEW_YET;
  const status = run?.status ?? null;
  const starting = setup?.start.kind === 'starting';
  const startError = setup?.start.kind === 'refused' ? setup.start.reason : null;
  const stop = run?.stop ?? null;
  const stopConfirmOpen = stop?.kind === 'confirming' || stop?.kind === 'stopping';
  const stopping = stop?.kind === 'stopping';
  const stopFailed = stop !== null && stop.kind !== 'stopping' && stop.failed;
  const resuming = run?.handoff.kind === 'resuming';
  const resumeFailed = run?.handoff.kind === 'failed';
  const canStop = status?.canStop === true;
  const closePending = closing === 'pending';
  const closeFailed = closing === 'failed';

  const preview = setup !== null ? previewOf(setup.preview) : null;
  const workspaces = preview?.workspaces ?? [];
  const creatableWorkspaces = workspaces.filter((workspace) => workspace.canCreate);
  const hasUnfamiliarWorkspace = workspaces.some((workspace) => workspace.kind === null);
  const needsWorkspaceUpdate = creatableWorkspaces.length === 0 && hasUnfamiliarWorkspace;
  const creationBlocked = creatableWorkspaces.length === 0 && !hasUnfamiliarWorkspace;
  const closedByRole = workspaces.some(
    (workspace) =>
      workspace.kind !== null &&
      !workspace.canCreate &&
      !workspace.readOnly &&
      workspace.brainLimit === undefined,
  );
  const atBrainLimit = workspaces.some((workspace) => workspace.brainLimit !== undefined);
  const brainLimitNote = (billing: CloudConvertPlanLimitBilling): string =>
    `${t`This workspace has reached its plan's brain limit.`} ${planLimitRemedy(billing)}`;
  const selectedWorkspace =
    creatableWorkspaces.find((workspace) => workspace.workspaceId === destination.workspaceId) ??
    null;
  const nameProblem = cloudBrainNameProblem(destination.name);
  const trimmedName = destination.name.trim();
  const showWorkspaceError =
    destinationSubmitted && selectedWorkspace === null && workspaces.length > 0;
  const showNameError = nameProblem !== null && (nameTouched || destinationSubmitted);
  const audience: BrainAudience =
    selectedWorkspace?.kind === 'team' ? destination.audience : 'restricted';
  const lookupAlias: AliasLookup = async (input) => {
    try {
      const result = await bridge.cloud.convertAliasPreview(input);
      if (result.ok) return result;
      return {
        ok: false,
        reason: result.reason === 'sign-in-required' ? 'signed-out' : result.reason,
      };
    } catch (error) {
      console.warn('[AddToCloudDialog] convertAliasPreview failed:', error);
      return { ok: false, reason: 'failed' };
    }
  };
  const pending = preview?.pendingCreations?.find(
    (entry) =>
      entry.workspaceId === selectedWorkspace?.workspaceId &&
      entry.name === trimmedName &&
      entry.audience === audience,
  );
  const aliasPreview = useBrainAliasPreview(
    lookupAlias,
    open && preview !== null && selectedWorkspace !== null ? selectedWorkspace.workspaceId : null,
    nameProblem === null ? trimmedName : '',
    pending?.alias ?? null,
    () => send({ kind: 'preview-requested', interactive: false }),
    () => {},
  );
  const alias =
    aliasPreview.preview.status === 'ready' || aliasPreview.preview.status === 'resumed'
      ? aliasPreview.preview.alias
      : null;
  const urlPrefix =
    preview !== null && selectedWorkspace !== null
      ? `${new URL(preview.account.origin).host}/${selectedWorkspace.alias}/`
      : null;
  const branchProposal = preview?.branches ?? null;
  const branchesNeeded = preview !== null && convertNeedsBranches(preview);
  const branchesBlocked = branchesNeeded && branchProposal?.confirmable !== true;
  const waiting = preview?.waiting ?? [];
  const blocked = preview !== null && (preview.blockers.length > 0 || branchesBlocked);
  const branchProblemsFirst = preview !== null && branchProblemsBlock(preview);
  const blockersDescriptionId = branchProblemsFirst
    ? `${blockersHeadingId} ${branchProblemsId}`
    : preview !== null && preview.blockers.length > 0
      ? blockersHeadingId
      : null;

  const previewBusy = isPreviewBusy(previewState);
  const previewFailureKind =
    previewState.kind === 'failed' ? previewFailure(previewState.reason, openPhase) : null;
  const terminalStage =
    status !== null && isConvertStageTerminal(status.stage) ? status.stage : null;
  const handoffPending = isHandoffPending(status);
  const cloudWindowFailed = status?.problem === 'cloud-open-failed';
  const resumeFailedCopy = cloudWindowFailed
    ? msg`Couldn't open the cloud brain. Try again.`
    : PROBLEM_COPY.unexpected;

  const focusAfterStep = (next: AddToCloudStep) => {
    requestAnimationFrame(() => {
      if (next === 'destination' && nameInputRef.current !== null) {
        nameInputRef.current.focus();
        return;
      }
      titleRef.current?.focus();
    });
  };

  const requestPreview = (interactive: boolean) => {
    if (interactive) noteAddToCloudResume();
    send({ kind: 'preview-requested', interactive });
  };

  const checkAgain = () => {
    checkingAgainRef.current = true;
    requestPreview(false);
  };

  useEffect(() => {
    if (previewBusy || !checkingAgainRef.current) return;
    checkingAgainRef.current = false;
    requestAnimationFrame(() => {
      const popup = popupRef.current;
      if (popup === null) return;
      const focused = document.activeElement;
      const focusLost =
        focused === null ||
        focused === document.body ||
        focused === popup ||
        !popup.contains(focused);
      if (!focusLost) return;
      const start = startButtonRef.current;
      (start !== null && !start.disabled ? start : titleRef.current)?.focus();
    });
  }, [previewBusy]);

  const askAgainOnceOpen = useEffectEvent(() => {
    if (open) send({ kind: 'editing-resumed' });
  });
  useEffect(() => subscribeEditingResumed(askAgainOnceOpen), []);

  const leave = () => {
    timesLeftRef.current += 1;
    forgetAddToCloudResume();
    send({ kind: 'closed' });
    onOpenChange(false);
  };

  const closeDialog = async (leaveIfRefused = false) => {
    if (dismissesOnClose(state)) {
      const timesLeft = timesLeftRef.current;
      let refused = false;
      setClosing('pending');
      try {
        await bridge.cloud.convertDismiss();
      } catch (error) {
        console.warn('[AddToCloudDialog] convertDismiss failed:', error);
        refused = true;
      }
      if (timesLeftRef.current !== timesLeft) return;
      if (refused && !leaveIfRefused) {
        setClosing('failed');
        return;
      }
    }
    leave();
  };

  const onDialogOpenChange = (next: boolean) => {
    if (next) {
      onOpenChange(true);
      return;
    }
    if (starting || runActive) return;
    if (closePending) leave();
    else void closeDialog(closeFailed);
  };

  const onReview = () => {
    setDestinationSubmitted(true);
    if (preview === null) return;
    if (selectedWorkspace === null) {
      workspaceTriggerRef.current?.focus();
      return;
    }
    if (aliasPreview.preview.status === 'unavailable') {
      (workspaceTriggerRef.current ?? titleRef.current)?.focus();
      return;
    }
    if (
      nameProblem !== null ||
      aliasPreview.preview.status === 'failed' ||
      aliasPreview.preview.status === 'forbidden'
    ) {
      nameInputRef.current?.focus();
      return;
    }
    if (alias === null) {
      setReviewWhenChecked(true);
      return;
    }
    send({ kind: 'review-chosen' });
    focusAfterStep('review');
  };

  const aliasStatus = aliasPreview.preview.status;
  const reviewOnceChecked = useEffectEvent(() => {
    setReviewWhenChecked(false);
    if (alias === null) {
      nameInputRef.current?.focus();
      return;
    }
    send({ kind: 'review-chosen' });
    focusAfterStep('review');
  });
  useEffect(() => {
    if (reviewWhenChecked && aliasStatus !== 'checking') reviewOnceChecked();
  }, [reviewWhenChecked, aliasStatus]);

  const onBack = () => {
    send({ kind: 'back-chosen' });
    focusAfterStep('destination');
  };

  const startable =
    setup !== null &&
    canStart(setup) &&
    selectedWorkspace !== null &&
    alias !== null &&
    !blocked &&
    !closePending;

  const onStart = async () => {
    if (!startable || preview === null || selectedWorkspace === null || alias === null) return;
    send({ kind: 'start-chosen' });
    setClosing('idle');
    let result: CloudConvertStartResult | null = null;
    try {
      const branches =
        branchesNeeded && branchProposal !== null
          ? branchSelections(branchProposal, initialBranchChoices(branchProposal))
          : null;
      result = await bridge.cloud.convertStart({
        workspaceId: selectedWorkspace.workspaceId,
        name: trimmedName,
        alias,
        audience,
        include: CLOUD_CONVERT_INCLUDE_ALL,
        ...(branches === null ? {} : { branches }),
        maxFileBytes: preview.maxFileBytes,
      });
    } catch (error) {
      console.warn('[AddToCloudDialog] convertStart failed:', error);
    }
    if (result?.ok) {
      recordMoveStartAccepted?.(result.attemptId);
      forgetAddToCloudResume();
      send({ kind: 'start-accepted' });
      focusAfterStep('progress');
      return;
    }
    const reason: StartFailure = result === null ? 'unexpected' : result.reason;
    send({ kind: 'start-refused', reason });
    if (reason === 'sign-in-required' || reason === 'invalid') focusAfterStep('destination');
  };

  const onRetry = () => {
    setClosing('idle');
    setDestinationSubmitted(false);
    focusNameOnReadyRef.current = true;
    aliasPreview.refresh();
    send({ kind: 'retry-chosen' });
  };

  const resumable = run !== null && canResume(run) && !closePending;

  const onResume = async () => {
    if (!resumable) return;
    send({ kind: 'resume-chosen' });
    try {
      await bridge.cloud.convertResume();
    } catch (error) {
      console.warn('[AddToCloudDialog] convertResume failed:', error);
      send({ kind: 'resume-failed' });
      return;
    }
    send({ kind: 'resume-sent' });
    focusAfterStep('progress');
  };

  const onConfirmStop = async () => {
    send({ kind: 'stop-confirmed' });
    try {
      await bridge.cloud.convertStop();
    } catch (error) {
      console.warn('[AddToCloudDialog] convertStop failed:', error);
      send({ kind: 'stop-failed' });
      return;
    }
    send({ kind: 'stop-sent' });
  };

  const waitingFilesAtReady =
    status?.stage === 'ready' ? cloudConvertWaitingFileCount(status.waiting) : 0;
  const announcement =
    step === 'progress'
      ? status === null
        ? t`Starting setup`
        : waitingFilesAtReady > 0
          ? t`Ready. ${plural(waitingFilesAtReady, {
              one: '# file still needs attention.',
              other: '# files still need attention.',
            })}`
          : t(STAGE_LABELS[status.stage])
      : step === 'review'
        ? t`Review what moves to the cloud`
        : t`Choose the workspace this brain moves into`;

  const title =
    step === 'progress'
      ? t`Moving this brain to the cloud`
      : step === 'review'
        ? t`Review what moves to the cloud`
        : t`Move this brain to a cloud workspace`;

  const workspacePickerShown = workspaces.length > 1 || selectedWorkspace === null;
  const namedWorkspace = workspacePickerShown ? null : selectedWorkspace;
  const workspaceName = namedWorkspace?.name ?? '';
  const thisComputer = thisComputerLabel(globalThis.window?.okDesktop?.platform, t);
  const destinationDescription =
    namedWorkspace !== null ? (
      preview?.projectKind === 'folder' ? (
        <Trans>
          It will appear in the {renderEntityName(workspaceName)} workspace instead of under{' '}
          {thisComputer}. Its folder stays where it is and syncs both ways.
        </Trans>
      ) : (
        <Trans>
          It will appear in the {renderEntityName(workspaceName)} workspace instead of under{' '}
          {thisComputer}.
        </Trans>
      )
    ) : preview?.projectKind === 'folder' ? (
      t`It will appear in the workspace instead of under ${thisComputer}. Its folder stays where it is and syncs both ways.`
    ) : (
      t`It will appear in the workspace instead of under ${thisComputer}.`
    );

  const reviewWorkspaceName = selectedWorkspace?.name ?? '';
  const reviewDescription =
    reviewWorkspaceName.length === 0 ? (
      t`Check what moves to the cloud before you start.`
    ) : preview?.projectKind === 'folder' ? (
      <Trans>
        Check what moves to the {renderEntityName(reviewWorkspaceName)} workspace. Its folder keeps
        syncing, and turning off folder sync later won't make it a local brain again.
      </Trans>
    ) : (
      <Trans>
        Check what moves to the {renderEntityName(reviewWorkspaceName)} workspace. It will no longer
        appear under {thisComputer}.
      </Trans>
    );

  const description =
    step === 'progress'
      ? runActive || status === null
        ? t`Setup keeps going if you hide this window.`
        : t(STAGE_LABELS[status.stage])
      : step === 'review'
        ? reviewDescription
        : destinationDescription;

  const previewPanel =
    preview !== null ? null : (
      <div
        className="flex items-start gap-3 rounded-md border border-border bg-muted/40 px-3 py-3 text-sm"
        data-testid="add-to-cloud-preview-state"
        data-state={previewState.kind}
      >
        {previewBusy ? <Spinner aria-hidden="true" role="presentation" className="mt-0.5" /> : null}
        <p>
          {previewState.kind === 'loading' ? (
            <span>
              <Trans>Checking this brain</Trans>
            </span>
          ) : previewState.kind === 'signing-in' ? (
            <span>
              <Trans>Finish signing in using your browser.</Trans>
            </span>
          ) : previewFailureKind !== null ? (
            t(PREVIEW_FAILURE_COPY[previewFailureKind])
          ) : null}
        </p>
      </div>
    );

  useFailureToast(startError === null ? null : t(START_FAILURE_COPY[startError]));
  useFailureToast(stopFailed ? t`Couldn't stop setup. Try again.` : null);
  useFailureToast(resumeFailed ? t(resumeFailedCopy) : null);
  const closeFailure = closeFailed
    ? t`Couldn't reopen this brain on this computer. Close any other app or tool using it, then close this dialog again.`
    : null;
  useFailureToast(closeFailure);
  const startErrorBox =
    startError === null ? null : (
      <DialogFailureMessage>
        <div
          id={startErrorId}
          role="alert"
          className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
          data-testid="add-to-cloud-start-error"
        >
          {t(START_FAILURE_COPY[startError])}
        </div>
      </DialogFailureMessage>
    );

  const workspaceUpdateNote = desktopUpdateGuidance(
    t`Update OpenKnowledge to see where you can create a brain.`,
  );
  const workspaceNote = (workspace: (typeof workspaces)[number]): string => {
    if (workspace.kind === null) return workspaceUpdateNote;
    if (workspace.readOnly) return t(REASON_COPY.workspace_read_only());
    if (workspace.brainLimit !== undefined) return brainLimitNote(workspace.brainLimit.billing);
    return t`You can't create brains in this workspace. Ask one of its admins for access.`;
  };
  const targetName = selectedWorkspace?.name ?? '';
  const audienceChoices = {
    team: {
      value: 'team',
      label: t`Everyone in ${targetName}`,
      icon: Building2,
    },
    restricted: { value: 'restricted', label: t`Only people added`, icon: Lock },
  } as const;
  const audienceItems = Object.values(audienceChoices);
  const selectedAudience = audienceChoices[audience];
  const previewUrl = alias === null || urlPrefix === null ? null : urlPrefix + alias;

  const destinationBody =
    preview === null ? null : (
      <div className="flex flex-col gap-6" data-testid="add-to-cloud-destination">
        {workspaces.length === 0 ? (
          <p className="text-1sm text-muted-foreground" data-testid="add-to-cloud-no-workspaces">
            <Trans>
              Your account isn't in any workspace yet. Ask a workspace admin to invite you, then try
              again.
            </Trans>
          </p>
        ) : workspacePickerShown ? (
          <div className="flex flex-col gap-2">
            <Label htmlFor={workspaceTriggerId}>
              <Trans>Workspace</Trans>
            </Label>
            <Select
              items={workspaces.map((workspace) => ({
                value: workspace.workspaceId,
                label: workspace.name,
              }))}
              value={selectedWorkspace?.workspaceId ?? null}
              onValueChange={(next) => {
                if (next !== null) setDestination((current) => ({ ...current, workspaceId: next }));
              }}
            >
              <SelectTrigger
                id={workspaceTriggerId}
                ref={workspaceTriggerRef}
                aria-invalid={showWorkspaceError || undefined}
                aria-describedby={
                  needsWorkspaceUpdate
                    ? updateNoteId
                    : showWorkspaceError
                      ? workspaceErrorId
                      : undefined
                }
                data-testid="add-to-cloud-workspaces"
              >
                <SelectValue placeholder={t`Choose a workspace`} />
              </SelectTrigger>
              <SelectContent>
                {workspaces.map((workspace) => (
                  <SelectItem
                    key={workspace.workspaceId}
                    value={workspace.workspaceId}
                    disabled={!workspace.canCreate}
                    aria-describedby={
                      workspace.canCreate
                        ? undefined
                        : `${idPrefix}-workspace-${workspace.workspaceId}-note`
                    }
                    data-testid={`add-to-cloud-workspace-${workspace.workspaceId}`}
                  >
                    <span className="flex min-w-0 flex-col">
                      <span className="break-words">{workspace.name}</span>
                      {workspace.canCreate ? null : (
                        <span
                          id={`${idPrefix}-workspace-${workspace.workspaceId}-note`}
                          className="text-1sm text-muted-foreground"
                        >
                          {workspaceNote(workspace)}
                        </span>
                      )}
                    </span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {needsWorkspaceUpdate ? (
              <p id={updateNoteId} className="text-1sm text-muted-foreground">
                {workspaceUpdateNote}
              </p>
            ) : null}
            {creationBlocked && closedByRole && !atBrainLimit ? (
              <p className="text-1sm text-muted-foreground" data-testid="add-to-cloud-no-creatable">
                <Trans>
                  You can't create brains in any of your workspaces. Ask a workspace admin for
                  access.
                </Trans>
              </p>
            ) : null}
            {creationBlocked && atBrainLimit && !closedByRole ? (
              <p className="text-1sm text-muted-foreground" data-testid="add-to-cloud-no-creatable">
                <Trans>
                  Every workspace you can create brains in has reached its plan's brain limit.
                </Trans>
              </p>
            ) : null}
            {showWorkspaceError && creatableWorkspaces.length > 0 ? (
              <p id={workspaceErrorId} role="alert" className="text-1sm text-destructive">
                <Trans>Choose a workspace.</Trans>
              </p>
            ) : null}
          </div>
        ) : null}

        <Field invalid={showNameError}>
          <FieldLabel>
            <Trans>Brain name</Trans>
          </FieldLabel>
          <FieldControl
            ref={nameInputRef}
            value={destination.name}
            onValueChange={(name) => {
              setNameTouched(true);
              setDestination((current) => ({ ...current, name }));
            }}
            autoComplete="off"
            data-testid="add-to-cloud-name"
          />
          {showNameError && nameProblem !== null ? (
            <FieldError match className={URL_LINE_HEIGHT} data-testid="add-to-cloud-name-error">
              {t(NAME_PROBLEM_COPY[nameProblem])}
            </FieldError>
          ) : urlPrefix !== null ? (
            <BrainUrlPreview
              id={urlId}
              testId="add-to-cloud-url"
              status={aliasPreview.preview.status}
              prefix={urlPrefix}
              alias={alias}
              retry={() => {
                aliasPreview.refresh();
                nameInputRef.current?.focus();
              }}
            />
          ) : null}
        </Field>
        <BrainUrlAnnouncement
          testId="add-to-cloud-url-announcement"
          text={
            nameProblem !== null || urlPrefix === null
              ? null
              : previewUrl !== null
                ? t`URL: ${previewUrl}`
                : aliasPreview.preview.status === 'unavailable'
                  ? t`This workspace is no longer available.`
                  : aliasPreview.preview.status === 'forbidden'
                    ? t`You don't have permission to create brains in this workspace.`
                    : aliasPreview.preview.status === 'failed'
                      ? t`Couldn't check the URL.`
                      : null
          }
        />

        {selectedWorkspace?.kind === 'team' ? (
          <div className="flex flex-col gap-2">
            <Label htmlFor={audienceTriggerId}>
              <Trans>Who has access</Trans>
            </Label>
            <Select
              items={audienceItems}
              value={audience}
              onValueChange={(next) => {
                if (next !== null)
                  setDestination((current) => ({ ...current, audience: audienceOf(next) }));
              }}
            >
              <SelectTrigger id={audienceTriggerId} data-testid="add-to-cloud-audience">
                <SelectValue>
                  <span className="flex min-w-0 items-center gap-2">
                    <selectedAudience.icon aria-hidden="true" className="text-muted-foreground" />
                    <span className="truncate">{selectedAudience.label}</span>
                  </span>
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                {audienceItems.map((choice) => (
                  <SelectItem key={choice.value} value={choice.value}>
                    <span className="flex items-center gap-2">
                      <choice.icon aria-hidden="true" className="text-muted-foreground" />
                      {choice.label}
                    </span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ) : null}
      </div>
    );

  const signInOffered =
    previewState.kind === 'signing-in' ||
    previewFailureKind === 'sign-in-required' ||
    previewFailureKind === 'sign-in-failed' ||
    previewFailureKind === 'account-deactivated';
  const retryPreviewOffered = previewFailureKind === 'unavailable';

  return (
    <Dialog open={open} onOpenChange={onDialogOpenChange}>
      <DialogContent
        className="sm:max-w-lg"
        showCloseButton={!runActive && !starting}
        data-add-to-cloud-state={addToCloudStateLabel(state)}
        ref={popupRef}
        initialFocus={() => {
          focusReturn.remember();
          return titleRef.current ?? true;
        }}
        finalFocus={() => focusReturn.restore()}
        data-testid="add-to-cloud-dialog"
      >
        <span aria-live="polite" className="sr-only" data-testid="add-to-cloud-announcer">
          {announcement}
        </span>
        <DialogHeader>
          <DialogTitle ref={titleRef} tabIndex={-1} className="outline-none">
            {title}
          </DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>

        <DialogBody className="flex flex-col gap-4">
          {step === 'progress' ? (
            status === null ? (
              <div className="flex items-center gap-3 text-sm" data-testid="add-to-cloud-starting">
                <Spinner aria-hidden="true" role="presentation" />
                <Trans>Starting setup</Trans>
              </div>
            ) : (
              <>
                <AddToCloudProgress
                  status={status}
                  showFolderStage={showsFolderStage(run?.lastPreview ?? null)}
                />
                {status.stage === 'ready' ? (
                  <AddToCloudWaiting waiting={status.waiting} when="done" />
                ) : null}
              </>
            )
          ) : (
            <>
              {startErrorBox}
              {previewPanel}
              {step === 'destination' ? destinationBody : null}
              {step === 'review' && preview !== null ? (
                <AddToCloudReview
                  preview={preview}
                  blockersHeadingId={blockersHeadingId}
                  branchProblemsId={branchProblemsId}
                  checking={previewBusy}
                  onCheckAgain={checkAgain}
                  waitingSection={
                    <AddToCloudWaiting waiting={waiting} when="review" introId={waitingIntroId} />
                  }
                />
              ) : null}
            </>
          )}
          {stopFailed ? (
            <DialogFailureMessage>
              <p
                id={stopErrorId}
                role="alert"
                className="text-1sm text-destructive"
                data-testid="add-to-cloud-stop-error"
              >
                <Trans>Couldn't stop setup. Try again.</Trans>
              </p>
            </DialogFailureMessage>
          ) : null}
          {resumeFailed ? (
            <DialogFailureMessage>
              <p
                id={resumeErrorId}
                role="alert"
                className="text-1sm text-destructive"
                data-testid="add-to-cloud-resume-error"
              >
                {t(resumeFailedCopy)}
              </p>
            </DialogFailureMessage>
          ) : null}
          {closeFailure !== null ? (
            <DialogFailureMessage>
              <p
                id={closeErrorId}
                role="alert"
                className="text-1sm text-destructive"
                data-testid="add-to-cloud-close-error"
              >
                {closeFailure}
              </p>
            </DialogFailureMessage>
          ) : null}
        </DialogBody>

        <DialogFooter>
          {step === 'destination' ? (
            <>
              <Button
                type="button"
                variant="outline"
                onClick={() => void closeDialog()}
                disabled={closePending}
                focusableWhenDisabled
                aria-describedby={closeFailed ? closeErrorId : undefined}
                aria-busy={closePending || undefined}
                data-testid="add-to-cloud-cancel"
              >
                {closePending ? <Spinner aria-hidden="true" role="presentation" /> : null}
                <span>
                  <Trans>Cancel</Trans>
                </span>
              </Button>
              {signInOffered ? (
                <Button
                  type="button"
                  onClick={() => requestPreview(true)}
                  disabled={previewState.kind === 'signing-in'}
                  data-testid="add-to-cloud-sign-in"
                >
                  <Trans>Sign in</Trans>
                </Button>
              ) : retryPreviewOffered ? (
                <Button
                  type="button"
                  onClick={() => requestPreview(false)}
                  data-testid="add-to-cloud-preview-retry"
                >
                  <Trans>Try again</Trans>
                </Button>
              ) : (
                <Button
                  type="button"
                  onClick={onReview}
                  disabled={preview === null || previewBusy || creatableWorkspaces.length === 0}
                  aria-describedby={needsWorkspaceUpdate ? updateNoteId : undefined}
                  aria-busy={reviewWhenChecked || undefined}
                  data-testid="add-to-cloud-review-button"
                >
                  <Trans>Review</Trans>
                </Button>
              )}
            </>
          ) : null}
          {step === 'review' ? (
            <>
              <Button
                type="button"
                variant="outline"
                onClick={onBack}
                disabled={starting}
                data-testid="add-to-cloud-back"
              >
                <Trans>Back</Trans>
              </Button>
              <Button
                ref={startButtonRef}
                type="button"
                onClick={() => void onStart()}
                disabled={!startable}
                aria-describedby={
                  blockersDescriptionId ??
                  (startError !== null
                    ? startErrorId
                    : waiting.length > 0
                      ? waitingIntroId
                      : undefined)
                }
                data-testid="add-to-cloud-start"
              >
                {starting ? <Trans>Starting</Trans> : <Trans>Move to cloud</Trans>}
              </Button>
            </>
          ) : null}
          {step === 'progress' ? (
            <>
              {canStop ? (
                <Button
                  type="button"
                  variant="destructive"
                  className="sm:me-auto"
                  onClick={() => send({ kind: 'stop-chosen' })}
                  aria-describedby={stopFailed ? stopErrorId : undefined}
                  data-testid="add-to-cloud-stop"
                >
                  <Trans>Stop setup</Trans>
                </Button>
              ) : null}
              {runActive ? (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => onOpenChange(false)}
                  data-testid="add-to-cloud-hide"
                >
                  <Trans>Hide</Trans>
                </Button>
              ) : (
                <Button
                  type="button"
                  variant={terminalStage === 'ready' ? 'default' : 'outline'}
                  onClick={() => void closeDialog()}
                  disabled={closePending}
                  focusableWhenDisabled
                  aria-describedby={closeFailed ? closeErrorId : undefined}
                  aria-busy={closePending || undefined}
                  data-testid="add-to-cloud-close"
                >
                  {closePending ? <Spinner aria-hidden="true" role="presentation" /> : null}
                  <span>
                    <Trans>Close</Trans>
                  </span>
                </Button>
              )}
              {handoffPending ? (
                <Button
                  onClick={() => void onResume()}
                  disabled={!resumable}
                  focusableWhenDisabled
                  aria-describedby={resumeFailed ? resumeErrorId : undefined}
                  aria-busy={resuming || undefined}
                  data-testid="add-to-cloud-resume"
                >
                  {resuming ? <Spinner aria-hidden="true" role="presentation" /> : null}
                  <span>
                    {cloudWindowFailed ? <Trans>Open cloud brain</Trans> : <Trans>Try again</Trans>}
                  </span>
                </Button>
              ) : terminalStage === 'needs-attention' || terminalStage === 'failed' ? (
                <Button
                  type="button"
                  onClick={onRetry}
                  disabled={closePending}
                  data-testid="add-to-cloud-retry"
                >
                  <Trans>Try again</Trans>
                </Button>
              ) : null}
              {terminalStage === 'stopped' ? (
                <Button
                  type="button"
                  onClick={onRetry}
                  disabled={closePending}
                  data-testid="add-to-cloud-start-again"
                >
                  <Trans>Start again</Trans>
                </Button>
              ) : null}
            </>
          ) : null}
        </DialogFooter>
      </DialogContent>

      <AlertDialog
        open={stopConfirmOpen}
        onOpenChange={(next) => {
          if (!next) send({ kind: 'stop-dismissed' });
        }}
      >
        <AlertDialogContent data-testid="add-to-cloud-stop-confirm">
          <AlertDialogHeader>
            <AlertDialogTitle>
              <Trans>Stop setup?</Trans>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <Trans>
                Anything already uploaded is removed from cloud before anyone can open it. This
                brain stays a local brain on this computer.
              </Trans>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={stopping} data-testid="add-to-cloud-stop-cancel">
              <Trans>Keep going</Trans>
            </AlertDialogCancel>
            <Button
              type="button"
              variant="destructive"
              disabled={stopping}
              onClick={() => void onConfirmStop()}
              data-testid="add-to-cloud-stop-confirm-button"
            >
              {stopping ? <Trans>Stopping</Trans> : <Trans>Stop setup</Trans>}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Dialog>
  );
}
