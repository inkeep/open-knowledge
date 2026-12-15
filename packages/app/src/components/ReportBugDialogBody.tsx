import {
  BUG_REPORT_ITEMS,
  type BugReportConsentItemId,
  type BugReportHost,
  type BugReportItemId,
  type BugReportSelection,
  bugReportConsent,
  bugReportItemsFor,
  CLOUD_REPORT_MULTIPART_BYTES,
  CLOUD_REPORT_NOTE_CHARS,
  type CloudShakeControl,
  cloudDiagnosticsBridge,
  initialBugReportSelection,
} from '@inkeep/openknowledge-core/bug-report-consent';
import type {
  OkBugReportCrashDetectedEvent,
  OkBugReportScreenshot,
  ReportBundleSummary,
} from '@inkeep/openknowledge-core/logger-types';
import {
  BUG_REPORT_SCREENSHOT_ZIP_ENTRY,
  isBugReportAgentChatEntry,
  isBugReportAttachmentEntry,
  isBugReportCrashDumpEntry,
  isBugReportLocalDiagnosticsEntry,
  isBugReportRecordingEntry,
  MAX_BUG_REPORT_LOCAL_DIAGNOSTICS_BYTES,
} from '@inkeep/openknowledge-core/logger-types';
import { formatRelativeAge } from '@inkeep/openknowledge-core/utils/relative-time';
import { plural } from '@lingui/core/macro';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import {
  AlertCircleIcon,
  ArchiveIcon,
  ChevronRightIcon,
  MessageSquareIcon,
  ShieldIcon,
  TriangleAlertIcon,
} from 'lucide-react';
import {
  type ReactNode,
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useKnownSignedInEmail } from '@/cloud-web/shell-data';
import { RegisteredAgentIcon } from '@/components/acp/RegisteredAgentIcon';
import { BugReportPreviousReports } from '@/components/BugReportHistory';
import { useFailureToast } from '@/components/failure-toast';
import {
  AttachmentTile,
  ImageAttachmentTextarea,
  useImageAttachmentIntake,
} from '@/components/ImageAttachments';
import { DialogFailureMessage } from '@/components/notice-message';
import {
  AttachVideoButton,
  DESKTOP_SCREEN_RECORDING_LIMITS,
  RecordScreenButton,
  ScreenRecordingAttachment,
  ScreenRecordingPill,
  ScreenRecordingStatus,
  useScreenRecording,
} from '@/components/ReportBugScreenRecording';
import { Badge } from '@/components/ui/base-badge';
import { Button } from '@/components/ui/base-button';
import { Checkbox } from '@/components/ui/base-checkbox';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/base-collapsible';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/base-dialog';
import { Switch } from '@/components/ui/base-switch';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { TextLinkButton } from '@/components/ui/text-link';
import { useContactEmail } from '@/hooks/use-contact-email';
import { brainCapabilities, getBrowserBrainPrincipal } from '@/lib/brain-capabilities';
import { BUG_REPORT_ITEM_MESSAGES, bugReportItemMessages } from '@/lib/bug-report-consent-copy';
import { bugReportSendManager } from '@/lib/bug-report-send-manager';
import { formatBundleSize, zipBasename } from '@/lib/bug-report-support';
import { canCompressVideo } from '@/lib/bug-report-video-file';
import { okCliCommandName, okCliRunsFolderCommands } from '@/lib/channel-cli-copy';
import {
  CLOUD_APP_REPORT_OVERHEAD_BYTES,
  type CloudBugReportDraft,
  cloudDetailedDiagnosticsRoom,
  cloudOtherPartBytes,
  cloudRecordingLimits,
  cloudReportMetadataFits,
  screenshotBytes,
} from '@/lib/cloud-bug-report';
import { cloudBugReportSendManager } from '@/lib/cloud-bug-report-send';
import { startCloudRecordingInputLog } from '@/lib/cloud-recording-input-log';
import { startCloudRecordingPerformance } from '@/lib/cloud-recording-performance';
import { commitContactEmail } from '@/lib/contact-email-store';
import { useDetailedDiagnosticsProvider } from '@/lib/detailed-diagnostics-provider';
import {
  formatFileSize,
  isImageAttachmentType,
  MAX_IMAGE_ATTACHMENTS,
  MAX_IMAGE_ATTACHMENTS_TOTAL_BYTES,
  totalImageAttachmentBytes,
} from '@/lib/image-attachments';
import type { LocalDiagnosticEntry } from '@/lib/local-diagnostics/diagnostic-entry';
import type { LocalDiagnosticRecording } from '@/lib/local-diagnostics/recorder';
import type { RecordingSummary } from '@/lib/local-diagnostics/recording-store';
import { pageAccountId } from '@/lib/page-account';
import { revealInFileManagerLabel } from '@/lib/platform-labels';
import { useReportableDocument } from '@/lib/reportable-document';
import { isValidContactEmail } from '@/lib/validate-email';

export interface ReportBugCrashContext {
  source: string;
  docName?: string;
  errorMessage?: string;
  componentStack?: string;
}

interface CreatedReport {
  zipPath: string;
  zipSizeBytes: number;
  summary: ReportBundleSummary;
}

function composeNote(userNote: string, contextLines: string[] | undefined): string | undefined {
  const trimmed = userNote.trim();
  if (contextLines === undefined) return trimmed === '' ? undefined : trimmed;
  const context = contextLines.join('\n');
  return trimmed === '' ? context : `${trimmed}\n\n${context}`;
}

const COMPONENT_STACK_FRAME_LIMIT = 25;

function trimFrameLocation(frame: string): string {
  return frame.replace(/\(([^)]*)\)/, (whole, location: string) => {
    const leaf = location.split(/[/\\]/).pop();
    return leaf === undefined || leaf === '' ? whole : `(${leaf})`;
  });
}

function componentStackLines(componentStack: string): string[] {
  const frames = componentStack
    .split('\n')
    .map((line) => trimFrameLocation(line.trim()))
    .filter((line) => line !== '');
  if (frames.length === 0) return [];
  const kept = frames.slice(0, COMPONENT_STACK_FRAME_LIMIT);
  const omitted = frames.length - kept.length;
  return [
    'Component stack:',
    ...kept,
    ...(omitted > 0 ? [`... ${omitted} more frame(s) omitted`] : []),
  ];
}

function crashContextLines(
  crashContext: ReportBugCrashContext,
  withDocumentName: boolean,
): string[] {
  const lines = [`Crash source: ${crashContext.source}`];
  if (withDocumentName && crashContext.docName !== undefined)
    lines.push(`Document: ${crashContext.docName}`);
  if (crashContext.errorMessage !== undefined) lines.push(`Error: ${crashContext.errorMessage}`);
  if (crashContext.componentStack !== undefined) {
    lines.push(...componentStackLines(crashContext.componentStack));
  }
  return lines;
}

function crashInviteLines(invite: OkBugReportCrashDetectedEvent): string[] {
  const source =
    invite.kind === 'render-process-gone'
      ? `renderer process crash (reason: ${invite.context.reason})`
      : invite.kind === 'child-process-gone'
        ? `${invite.context.processType} process crash (reason: ${invite.context.reason})`
        : invite.context.dirtyShutdown
          ? 'previous session ended without a clean quit'
          : 'new crash dump found from the previous session';
  const lines = [`Crash source: ${source}`, `Crash event: ${invite.eventId}`];
  if (invite.kind === 'boot' && invite.crashedAppVersion !== undefined) {
    lines.push(`Crashed app version: ${invite.crashedAppVersion}`);
  }
  if (invite.kind === 'boot' && invite.crashedAt !== undefined) {
    lines.push(`Crashed at: ${invite.crashedAt} (${formatRelativeAge(invite.crashedAt)})`);
  }
  return lines;
}

type Phase =
  | { step: 'compose'; creating: boolean; createError: string | null }
  | {
      step: 'review';
      report: CreatedReport;
      conversationMissing: boolean;
      crashDumpMissing: boolean;
      localDiagnosticsMissing: boolean;
    };

const COMPOSE_IDLE: Phase = { step: 'compose', creating: false, createError: null };

function reportIncludesRawDump(report: CreatedReport): boolean {
  return report.summary.files.some(isBugReportCrashDumpEntry);
}

function reportIncludesAttachments(report: CreatedReport): boolean {
  return report.summary.files.some(isBugReportAttachmentEntry);
}

async function toAttachmentInputs(files: readonly File[]) {
  const inputs = [];
  for (const file of files) {
    if (!isImageAttachmentType(file.type)) continue;
    inputs.push({ contentType: file.type, bytes: new Uint8Array(await file.arrayBuffer()) });
  }
  return inputs;
}

async function exportedLocalDiagnostics(
  recording: LocalDiagnosticRecording | null,
): Promise<Uint8Array | null> {
  if (recording === null) return null;
  try {
    const bytes = new Uint8Array(await (await recording.export()).arrayBuffer());
    if (bytes.byteLength === 0) console.warn('[bug-report] the on-device recording was empty');
    else if (bytes.byteLength > MAX_BUG_REPORT_LOCAL_DIAGNOSTICS_BYTES)
      console.warn('[bug-report] the on-device recording is too large to attach', {
        bytes: bytes.byteLength,
      });
    else return bytes;
  } catch (error) {
    console.warn('[bug-report] the on-device recording could not be read', error);
  }
  return null;
}

function reportHost(): BugReportHost {
  return typeof window !== 'undefined' && window.okDesktop != null ? 'desktop' : 'cloud-web';
}

function signedInOnCloud(): boolean {
  return pageAccountId() !== null || getBrowserBrainPrincipal() !== null;
}

export interface ReportBugAgentChat {
  readonly threadId: string;
  readonly title?: string;
  readonly agent?: { readonly id: string; readonly iconUrl?: string };
}

export interface ReportBugDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  systemWide?: boolean;
  crashContext?: ReportBugCrashContext;
  crashInvite?: OkBugReportCrashDetectedEvent;
  screenshot?: OkBugReportScreenshot | null;
  pointerMarked?: boolean;
  crashDumpAvailable?: boolean;
  prefill?: string;
  agentChat?: ReportBugAgentChat;
}

function ReportBugDialog({
  open,
  onOpenChange,
  systemWide = false,
  crashContext,
  crashInvite,
  screenshot: capturedScreenshot = null,
  pointerMarked = false,
  crashDumpAvailable: probedCrashDumpAvailable = false,
  prefill,
  agentChat,
}: ReportBugDialogProps) {
  const { t } = useLingui();
  const host = reportHost();
  const desktop = host === 'desktop';
  const { desktopLogsOnly } = brainCapabilities();
  const cliCommand = okCliCommandName();
  const desktopPlatform = typeof window !== 'undefined' ? window.okDesktop?.platform : undefined;
  const [phase, setPhase] = useState<Phase>(COMPOSE_IDLE);
  useFailureToast(phase.step === 'compose' && desktop ? phase.createError : null);
  const [note, setNote] = useState('');
  const crashDumpAvailable =
    crashInvite !== undefined ? crashInvite.minidumpAvailable === true : probedCrashDumpAvailable;
  const [choices, setChoices] = useState<BugReportSelection>(initialBugReportSelection);
  const [shownScreenshot, setShownScreenshot] = useState(capturedScreenshot);
  const [shotLandedBesideTake, setShotLandedBesideTake] = useState(false);
  const [attachments, setAttachments] = useState<File[]>([]);
  const attachmentIntake = useImageAttachmentIntake({
    files: attachments,
    onChange: setAttachments,
    disabled: phase.step !== 'compose' || phase.creating,
  });
  const screenRecording = useScreenRecording({
    active: open,
    ...(desktop
      ? {}
      : {
          logInput: startCloudRecordingInputLog,
          capturePerformance: startCloudRecordingPerformance,
        }),
    limits: () =>
      desktop
        ? DESKTOP_SCREEN_RECORDING_LIMITS
        : cloudRecordingLimits(
            cloudOtherPartBytes({ consent, screenshot, images: attachments, recording: null }),
          ),
  });
  if (capturedScreenshot !== shownScreenshot) {
    setShownScreenshot(capturedScreenshot);
    setShotLandedBesideTake(
      screenRecording.state.activity !== 'idle' || screenRecording.state.accepted !== null,
    );
    setChoices((current) => ({ ...current, screenshot: true }));
  }
  const imageBytes = totalImageAttachmentBytes(attachments);
  const takeBytes = screenRecording.state.accepted?.recording.blob.size ?? 0;
  const screenshot =
    !desktop &&
    shotLandedBesideTake &&
    capturedScreenshot !== null &&
    imageBytes + screenshotBytes(capturedScreenshot) + takeBytes >
      CLOUD_REPORT_MULTIPART_BYTES - CLOUD_APP_REPORT_OVERHEAD_BYTES
      ? null
      : capturedScreenshot;
  const shotBytes = screenshot === null ? 0 : screenshotBytes(screenshot);
  const screenshotRoom =
    desktop ||
    (attachments.length < MAX_IMAGE_ATTACHMENTS &&
      imageBytes + shotBytes <= MAX_IMAGE_ATTACHMENTS_TOTAL_BYTES);
  const recordingActivity = screenRecording.state.activity;
  const videoFallback = !desktop && !screenRecording.supported && canCompressVideo();
  const reportableDocument = useReportableDocument();
  const detailedDiagnostics = useDetailedDiagnosticsProvider();
  const [email, setEmail] = useState('');
  const [emailError, setEmailError] = useState<string | null>(null);
  const opSeqRef = useRef(0);
  const noteId = useId();
  const emailId = useId();
  const emailErrorId = useId();
  const recordingHintId = useId();
  const recordingTakeId = useId();
  const cloudDiagnosticsStatusId = useId();
  const cloudDiagnosticsPreviewShown = !desktop && detailedDiagnostics !== null;
  const crashed = crashContext !== undefined || crashInvite !== undefined;
  const shake = desktop ? undefined : cloudDiagnosticsBridge(window)?.shake;

  const rememberedEmail = useContactEmail().email;
  const accountEmail = useKnownSignedInEmail({ load: desktop && open });

  const offered = bugReportItemsFor(host, {
    screenshotCaptured: screenshot !== null && screenshotRoom,
    screenCaptureSupported: screenRecording.supported || videoFallback,
    crashDumpFound: crashDumpAvailable,
    openedFromChat: agentChat !== undefined,
    documentOpen: reportableDocument !== null,
    detailedDiagnosticsProvider: detailedDiagnostics !== null,
    signedIn: desktop ? accountEmail !== null : signedInOnCloud(),
  });
  const recordingOffered = offered.includes('screenRecording');
  const consent = bugReportConsent(offered, {
    ...choices,
    screenRecording: screenRecording.state.accepted !== null,
  });
  const crashDumpRequested = consent.crashDump;
  const promptingDumpUnavailable =
    crashInvite?.kind === 'boot' &&
    !crashInvite.context.dirtyShutdown &&
    !crashInvite.minidumpAvailable;

  function choose(id: BugReportItemId, included: boolean) {
    setChoices((current) => ({ ...current, [id]: included }));
  }

  const startFresh = useEffectEvent(() => {
    setChoices((current) => ({ ...initialBugReportSelection(), screenshot: current.screenshot }));
    setEmail(rememberedEmail ?? '');
    setEmailError(null);
  });

  useEffect(() => {
    if (open) startFresh();
  }, [open]);

  useEffect(() => {
    if (!open || prefill === undefined) return;
    setNote(prefill);
  }, [open, prefill]);

  const noteContextLines =
    crashContext !== undefined
      ? crashContextLines(crashContext, consent.detailedDiagnostics)
      : crashInvite !== undefined
        ? crashInviteLines(crashInvite)
        : undefined;

  function handleOpenChange(nextOpen: boolean) {
    if (!nextOpen) {
      opSeqRef.current += 1;
      setPhase(COMPOSE_IDLE);
      screenRecording.discard();
    }
    onOpenChange(nextOpen);
  }

  function spendDraft() {
    setNote('');
    setChoices(initialBugReportSelection());
    setAttachments([]);
    handleOpenChange(false);
  }

  function contactEmail(): string | null {
    const trimmed = email.trim();
    return consent.contactEmail && isValidContactEmail(trimmed) ? trimmed : null;
  }

  function emailIsValid(): boolean {
    if (consent.contactEmail && !isValidContactEmail(email.trim())) {
      setEmailError(t`Please enter a valid email.`);
      return false;
    }
    setEmailError(null);
    return true;
  }

  function handleSend(report: CreatedReport) {
    const typed = contactEmail();
    if (typed !== null) commitContactEmail(true, typed);
    const shared = offered.includes('accountEmail') ? accountEmail : typed;
    bugReportSendManager.startBugReportSend({
      kind: 'created-report',
      report,
      note: composeNote(note, noteContextLines),
      includeScreenshot: report.summary.files.includes(BUG_REPORT_SCREENSHOT_ZIP_ENTRY),
      includeAttachments: reportIncludesAttachments(report),
      ...(report.summary.files.some(isBugReportRecordingEntry) ? { includeRecording: true } : {}),
      ...(shared !== null ? { email: shared } : {}),
    });
    spendDraft();
  }

  function cloudDraft(shared: string | null): CloudBugReportDraft {
    return {
      note: composeNote(note, noteContextLines) ?? '',
      consent,
      screenshot,
      images: attachments,
      recording: screenRecording.state.accepted?.recording ?? null,
      email: shared,
      document: reportableDocument,
      detailedDiagnostics,
    };
  }

  function cloudDraftProblem(draft: CloudBugReportDraft): string | null {
    if (!cloudReportMetadataFits(draft, cloudDiagnosticsBridge(window)))
      return t`Your description is too long to send. Shorten it and try again.`;
    if (cloudOtherPartBytes(draft) > CLOUD_REPORT_MULTIPART_BYTES - CLOUD_APP_REPORT_OVERHEAD_BYTES)
      return t`The screen recording and images together are too large to send. Remove one and try again.`;
    return null;
  }

  function handleCloudSend() {
    if (!emailIsValid()) return;
    const shared = contactEmail();
    const draft = cloudDraft(shared);
    const problem = cloudDraftProblem(draft);
    if (problem !== null) {
      setPhase({ step: 'compose', creating: false, createError: problem });
      return;
    }
    if (shared !== null) commitContactEmail(true, shared);
    cloudBugReportSendManager.start(draft);
    spendDraft();
  }

  async function handleCreate() {
    const bugReport = window.okDesktop?.bugReport;
    if (!bugReport) {
      setPhase({
        step: 'compose',
        creating: false,
        createError: t`Bug reporting needs the OpenKnowledge desktop app.`,
      });
      return;
    }
    if (!emailIsValid()) return;
    const seq = ++opSeqRef.current;
    setPhase({ step: 'compose', creating: true, createError: null });
    const attachmentInputs = await toAttachmentInputs(attachments);
    const recordingInput = await screenRecording.toInput();
    const localDiagnosticsRequested = consent.detailedDiagnostics && detailedDiagnostics !== null;
    const localDiagnostics = localDiagnosticsRequested
      ? await exportedLocalDiagnostics(detailedDiagnostics)
      : null;
    if (opSeqRef.current !== seq) return;
    const conversationRequested = agentChat !== undefined && consent.agentConversation;
    const result = await bugReport.create({
      level: consent.detailedDiagnostics ? 'full' : 'standard',
      note: composeNote(note, noteContextLines),
      ...(crashDumpAvailable ? { includeCrashDump: consent.crashDump } : {}),
      ...(consent.crashDump && crashInvite !== undefined
        ? { crashEventId: crashInvite.eventId }
        : {}),
      ...(screenshot !== null ? { includeScreenshot: consent.screenshot } : {}),
      ...(attachmentInputs.length > 0 ? { attachments: attachmentInputs } : {}),
      ...(recordingInput !== null ? { recording: recordingInput } : {}),
      ...(localDiagnostics !== null ? { localDiagnostics } : {}),
      ...(conversationRequested ? { agentChatThreadId: agentChat.threadId } : {}),
    });
    if (opSeqRef.current !== seq) return;
    if (result.ok) {
      attachmentIntake.clearProblem();
      const conversationMissing =
        conversationRequested && !result.summary.files.some(isBugReportAgentChatEntry);
      const crashDumpMissing =
        promptingDumpUnavailable ||
        (crashDumpRequested && !result.summary.files.some(isBugReportCrashDumpEntry));
      const localDiagnosticsMissing =
        localDiagnosticsRequested && !result.summary.files.some(isBugReportLocalDiagnosticsEntry);
      setPhase({
        step: 'review',
        report: {
          zipPath: result.zipPath,
          zipSizeBytes: result.zipSizeBytes,
          summary: result.summary,
        },
        conversationMissing,
        crashDumpMissing,
        localDiagnosticsMissing,
      });
    } else {
      setPhase({ step: 'compose', creating: false, createError: result.error });
    }
  }

  function revealZip(zipPath: string) {
    void window.okDesktop?.shell.showItemInFolder(zipPath);
  }

  const busy = phase.step === 'compose' && phase.creating;
  const included = offered.filter((id) => BUG_REPORT_ITEMS[id].control === 'included');
  const optional = offered.filter(
    (id): id is BugReportConsentItemId => BUG_REPORT_ITEMS[id].control === 'toggle',
  );

  return (
    <Dialog
      open={open && recordingActivity !== 'starting' && recordingActivity !== 'recording'}
      onOpenChange={handleOpenChange}
    >
      <DialogContent className="gap-2 sm:max-w-[46.25rem]" onPaste={attachmentIntake.onPaste}>
        {phase.step === 'compose' && (
          <>
            <DialogHeader
              // oxlint-disable-next-line ok/no-physical-direction-utility -- Matches the shared dialog close button's physical right-2 position, including RTL.
              className="gap-2 pr-6"
            >
              <DialogTitle>
                <Trans>Report a bug</Trans>
              </DialogTitle>
              {crashInvite === undefined && (
                <DialogDescription>
                  {!desktop ? (
                    <Trans>
                      Only what's listed here is sent, and only when you choose Send report.
                    </Trans>
                  ) : (
                    <Trans>
                      Nothing leaves your computer until you review and send the report.
                    </Trans>
                  )}
                </DialogDescription>
              )}
            </DialogHeader>
            <DialogBody className="flex flex-auto flex-col gap-3 pb-3 [&>*]:shrink-0">
              {crashInvite !== undefined && (
                <div
                  data-testid="report-bug-crash-invite"
                  className="flex items-start gap-2.5 rounded-md border border-chart-3/35 bg-chart-3/10 px-3 py-2.5 text-sm"
                >
                  <TriangleAlertIcon
                    className="mt-0.5 size-4 shrink-0 text-chart-3"
                    aria-hidden="true"
                  />
                  <div>
                    <p className="font-medium">
                      <Trans>OpenKnowledge quit unexpectedly last time.</Trans>
                    </p>
                    <DialogDescription className="mt-0.5 text-xs">
                      <Trans>
                        A report helps us find the cause. Nothing is sent until you review it.
                      </Trans>
                    </DialogDescription>
                  </div>
                </div>
              )}
              {phase.createError !== null && (
                <DialogFailureMessage copyable={desktop}>
                  <div
                    role="alert"
                    className="flex items-start gap-2.5 rounded-md border border-destructive/35 px-3 py-2.5 text-sm"
                  >
                    <AlertCircleIcon
                      className="mt-0.5 size-4 shrink-0 text-destructive"
                      aria-hidden="true"
                    />
                    <div>
                      <p className="font-medium">
                        {desktop ? (
                          <Trans>Couldn't create the report</Trans>
                        ) : (
                          <Trans>Couldn't send the report</Trans>
                        )}
                      </p>
                      <p className="mt-0.5 text-xs text-muted-foreground">{phase.createError}</p>
                      {desktop && okCliRunsFolderCommands() && (
                        <p className="mt-0.5 text-xs text-muted-foreground">
                          <Trans>
                            You can also create one from a terminal with{' '}
                            <code className="font-mono">{cliCommand} bug-report</code>.
                          </Trans>
                        </p>
                      )}
                    </div>
                  </div>
                </DialogFailureMessage>
              )}
              {crashContext !== undefined && (
                <p className="text-xs text-muted-foreground">
                  <Trans>
                    Error details are included in the report. The document's name is included only
                    with detailed diagnostics.
                  </Trans>
                </p>
              )}
              <div className="flex flex-col gap-2">
                <label htmlFor={noteId} className="text-sm font-medium">
                  {crashInvite !== undefined ? (
                    <Trans>What were you doing?</Trans>
                  ) : (
                    <Trans>What happened?</Trans>
                  )}{' '}
                  <span className="font-normal text-muted-foreground">
                    <Trans>(optional)</Trans>
                  </span>
                </label>
                <ImageAttachmentTextarea
                  id={noteId}
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder={
                    crashInvite !== undefined
                      ? t`e.g. Switching to another brain while a sync was running`
                      : t`e.g. The editor froze after I pasted a large table`
                  }
                  rows={2}
                  className="min-h-20"
                  maxLength={desktop ? undefined : CLOUD_REPORT_NOTE_CHARS}
                  intake={attachmentIntake}
                  layout="tiles"
                  intro={
                    recordingOffered ? (
                      <span id={recordingHintId}>
                        {videoFallback ? (
                          <Trans>
                            Drop, paste, or attach up to {MAX_IMAGE_ATTACHMENTS} images, or a video
                            of up to a minute. This browser can't record the screen, so use your
                            device's screen recorder and attach the video. Images and videos aren't
                            redacted.
                          </Trans>
                        ) : desktop ? (
                          <Trans>
                            Drop, paste, or attach up to {MAX_IMAGE_ATTACHMENTS} images, or record
                            up to a minute of your screen. Images and recordings aren't redacted.
                          </Trans>
                        ) : (
                          <Trans>
                            Drop, paste, or attach up to {MAX_IMAGE_ATTACHMENTS} images, or record
                            up to a minute of your screen. A recording also logs your keys and
                            clicks, never the text you type. It also measures how smoothly the page
                            runs. Images and recordings aren't redacted.
                          </Trans>
                        )}
                      </span>
                    ) : undefined
                  }
                  hint={recordingOffered ? undefined : <Trans>Images aren't redacted.</Trans>}
                  dropTileFooter={
                    !recordingOffered ? null : videoFallback ? (
                      <AttachVideoButton
                        capture={screenRecording}
                        disabled={busy}
                        hintId={recordingHintId}
                        takeId={recordingTakeId}
                      />
                    ) : (
                      <RecordScreenButton
                        capture={screenRecording}
                        disabled={busy}
                        hintId={recordingHintId}
                        takeId={recordingTakeId}
                      />
                    )
                  }
                  leadingAttachments={
                    (screenshot !== null && consent.screenshot) ||
                    screenRecording.state.accepted !== null ? (
                      <>
                        {screenshot !== null && consent.screenshot && (
                          <ScreenshotAttachment
                            screenshot={screenshot}
                            disabled={busy}
                            onRemove={() => choose('screenshot', false)}
                          />
                        )}
                        <ScreenRecordingAttachment
                          capture={screenRecording}
                          disabled={busy}
                          takeId={recordingTakeId}
                        />
                      </>
                    ) : null
                  }
                />
                {screenshot !== null && consent.screenshot && (
                  <p className="text-xs text-muted-foreground" data-consent-item="screenshot">
                    {pointerMarked ? (
                      <span key="pointer-marked">
                        {t(BUG_REPORT_ITEM_MESSAGES.screenshot.description)}{' '}
                        <Trans>The pointer's position is marked.</Trans>
                      </span>
                    ) : (
                      <span key="description">
                        {t(BUG_REPORT_ITEM_MESSAGES.screenshot.description)}
                      </span>
                    )}
                  </p>
                )}
                {screenshot !== null && !consent.screenshot && screenshotRoom && (
                  <p className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
                    <Trans>Automatic screenshot removed.</Trans>
                    <TextLinkButton disabled={busy} onClick={() => choose('screenshot', true)}>
                      <Trans>Add it back</Trans>
                    </TextLinkButton>
                  </p>
                )}
                {screenshot !== null && !screenshotRoom && (
                  <p className="text-xs text-muted-foreground">
                    <Trans>
                      The automatic screenshot was left out to make room for your images.
                    </Trans>
                  </p>
                )}
              </div>
              {recordingOffered && (
                <ScreenRecordingStatus capture={screenRecording} hintId={recordingHintId} />
              )}
              <section
                aria-labelledby={`${noteId}-included`}
                className="flex flex-col gap-1.5 border-t pt-3"
              >
                <h3 id={`${noteId}-included`} className="text-sm font-medium">
                  <Trans>Included with every report</Trans>
                </h3>
                <ul className="grid gap-x-6 gap-y-1.5 sm:grid-cols-2">
                  {included.map((id) => (
                    <li key={id} data-consent-item={id} data-tier="base" className="text-1sm">
                      <span className="font-medium">
                        {t(bugReportItemMessages(id, host).label)}
                      </span>
                      <span className="block text-muted-foreground">
                        {id === 'appLogs' && desktopLogsOnly ? (
                          <span key="desktop-logs-only">
                            {t(bugReportItemMessages(id, host).description)}{' '}
                            <Trans>
                              Desktop app logs only. This brain runs in the cloud, so its server
                              logs are not included.
                            </Trans>
                          </span>
                        ) : id === 'appLogs' && systemWide ? (
                          <span key="system-wide">
                            {t(bugReportItemMessages(id, host).description)}{' '}
                            <Trans>No brain is open, so brain server logs are not included.</Trans>
                          </span>
                        ) : (
                          <span key="description">
                            {t(bugReportItemMessages(id, host).description)}
                          </span>
                        )}
                        {id === 'accountEmail' && accountEmail !== null && (
                          <span className="block break-all text-foreground">{accountEmail}</span>
                        )}
                      </span>
                    </li>
                  ))}
                </ul>
              </section>
              {optional.length > 0 && (
                <fieldset className="flex min-w-0 flex-col gap-2.5 border-t pt-3">
                  <legend className="float-start mb-1 text-sm font-medium">
                    <Trans>Add more detail (optional)</Trans>
                  </legend>
                  <p className="-mt-1 text-xs text-muted-foreground">
                    <Trans>Each of these is sent only if you tick it.</Trans>
                  </p>
                  {optional.map((id) => (
                    <OptionalItem
                      key={id}
                      id={id}
                      host={host}
                      checked={consent[id]}
                      onCheckedChange={(value) => {
                        choose(id, value);
                        if (id === 'contactEmail') setEmailError(null);
                      }}
                      disabled={busy}
                      recommended={crashed && BUG_REPORT_ITEMS[id].recommendedAfterCrash}
                      agentChat={agentChat}
                      detailsId={
                        id === 'detailedDiagnostics' && cloudDiagnosticsPreviewShown
                          ? cloudDiagnosticsStatusId
                          : undefined
                      }
                    >
                      {id === 'detailedDiagnostics' && desktop && (
                        <DesktopDiagnosticsDetails
                          platform={desktopPlatform}
                          recording={detailedDiagnostics !== null}
                        />
                      )}
                      {id === 'detailedDiagnostics' && cloudDiagnosticsPreviewShown && (
                        <CloudDiagnosticsPreview
                          statusId={cloudDiagnosticsStatusId}
                          recording={detailedDiagnostics}
                          roomBytes={cloudDetailedDiagnosticsRoom(
                            cloudOtherPartBytes({
                              consent,
                              screenshot,
                              images: attachments,
                              recording: screenRecording.state.accepted?.recording ?? null,
                            }),
                          )}
                        />
                      )}
                      {id === 'contactEmail' && consent.contactEmail && (
                        <div className="flex flex-col gap-1.5 pt-1">
                          <Input
                            id={emailId}
                            aria-label={t`Email for followups`}
                            type="email"
                            value={email}
                            onChange={(e) => {
                              setEmail(e.target.value);
                              setEmailError(null);
                            }}
                            placeholder={t`you@company.com`}
                            disabled={busy}
                            aria-invalid={emailError !== null}
                            aria-describedby={emailError !== null ? emailErrorId : undefined}
                          />
                          {emailError !== null && (
                            <p id={emailErrorId} className="text-destructive text-sm">
                              {emailError}
                            </p>
                          )}
                        </div>
                      )}
                    </OptionalItem>
                  ))}
                </fieldset>
              )}
              {!desktop && shake !== undefined && <ShakeSetting control={shake} disabled={busy} />}
              {desktop && crashInvite === undefined && crashContext === undefined ? (
                <BugReportPreviousReports />
              ) : null}
            </DialogBody>
            <DialogFooter>
              <Button variant="ghost" onClick={() => handleOpenChange(false)}>
                {crashInvite !== undefined ? <Trans>Not now</Trans> : <Trans>Cancel</Trans>}
              </Button>
              <Button
                onClick={() => (desktop ? void handleCreate() : handleCloudSend())}
                disabled={busy || recordingActivity !== 'idle'}
              >
                {busy && <Spinner className="size-4" aria-hidden="true" />}
                <span>{desktop ? <Trans>Create report</Trans> : <Trans>Send report</Trans>}</span>
              </Button>
            </DialogFooter>
          </>
        )}

        {phase.step === 'review' && (
          <>
            <DialogHeader>
              <DialogTitle>
                <Trans>Review your report</Trans>
              </DialogTitle>
              <DialogDescription>
                <Trans>Take a look if you'd like. This exact file is what we receive.</Trans>
              </DialogDescription>
            </DialogHeader>
            <DialogBody className="flex flex-col gap-4">
              <ZipCard
                zipPath={phase.report.zipPath}
                zipSizeBytes={phase.report.zipSizeBytes}
                fileCount={phase.report.summary.files.length}
                rawDumpIncluded={reportIncludesRawDump(phase.report)}
                onReveal={revealZip}
              />
              {phase.conversationMissing ? (
                <p className="text-xs text-muted-foreground">
                  <Trans>The conversation couldn't be added to this report.</Trans>
                </p>
              ) : null}
              {phase.crashDumpMissing ? (
                <p className="text-xs text-muted-foreground">
                  <Trans>The crash dump couldn't be added to this report.</Trans>
                </p>
              ) : null}
              {phase.localDiagnosticsMissing ? (
                <p className="text-xs text-muted-foreground">
                  <Trans>
                    The app's recording for this brain couldn't be added to this report.
                  </Trans>
                </p>
              ) : null}
              <div className="flex items-start gap-2 rounded-md border bg-muted/50 px-3 py-2.5 text-xs text-muted-foreground">
                <ShieldIcon
                  className="size-3.5 shrink-0 text-muted-foreground"
                  aria-hidden="true"
                />
                <span>
                  <Trans>
                    Sent privately to the OpenKnowledge team, along with your note and app version.
                    Never posted publicly.
                  </Trans>
                </span>
              </div>
            </DialogBody>
            <DialogFooter className="sm:justify-between">
              <Button variant="ghost" onClick={() => setPhase(COMPOSE_IDLE)}>
                <Trans>Back</Trans>
              </Button>
              <Button onClick={() => handleSend(phase.report)}>
                <Trans>Send report</Trans>
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
      {open && recordingActivity === 'recording' && (
        <ScreenRecordingPill
          elapsedMs={screenRecording.elapsedMs}
          limitMs={screenRecording.limitMs}
          onStop={() => screenRecording.stop()}
          onCancel={() => screenRecording.cancel()}
        />
      )}
    </Dialog>
  );
}

function ScreenshotAttachment({
  screenshot,
  disabled,
  onRemove,
}: {
  screenshot: OkBugReportScreenshot;
  disabled: boolean;
  onRemove: () => void;
}) {
  const { t } = useLingui();
  return (
    <AttachmentTile
      data-attachment="screenshot"
      media={
        <img src={screenshot.dataUrl} alt={t`Preview of the screenshot`} className="size-full" />
      }
      title={t(BUG_REPORT_ITEM_MESSAGES.screenshot.label)}
      description={formatFileSize(screenshotBytes(screenshot))}
      previewLabel={t`Enlarge automatic screenshot`}
      preview={
        <DialogContent className="sm:max-w-5xl">
          <DialogHeader
            // oxlint-disable-next-line ok/no-physical-direction-utility -- Matches the shared dialog close button's physical right-2 position, including RTL.
            className="pr-6"
          >
            <DialogTitle>
              <Trans>Screenshot preview</Trans>
            </DialogTitle>
            <DialogDescription>
              <Trans>Not redacted. Check the image before sharing.</Trans>
            </DialogDescription>
          </DialogHeader>
          <DialogBody>
            <img
              src={screenshot.dataUrl}
              alt={t`Preview of the screenshot`}
              className="max-h-[70dvh] w-full object-contain"
            />
          </DialogBody>
        </DialogContent>
      }
      removeLabel={t`Remove automatic screenshot`}
      onRemove={onRemove}
      disabled={disabled}
    />
  );
}

function OptionalItem({
  id,
  host,
  checked,
  onCheckedChange,
  disabled,
  recommended,
  agentChat,
  detailsId,
  children,
}: {
  id: BugReportItemId;
  host: BugReportHost;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled: boolean;
  recommended: boolean;
  agentChat: ReportBugAgentChat | undefined;
  detailsId?: string;
  children?: ReactNode;
}) {
  const { t } = useLingui();
  const checkboxId = useId();
  const hintId = useId();
  const recommendedId = useId();
  const messages = bugReportItemMessages(id, host);
  const compactChat = id === 'agentConversation';
  const describedBy = [
    recommended ? recommendedId : null,
    compactChat && !checked ? null : hintId,
    detailsId ?? null,
  ]
    .filter((part) => part !== null)
    .join(' ');
  return (
    <div
      className="flex items-start gap-2.5"
      data-consent-item={id}
      data-tier={BUG_REPORT_ITEMS[id].tier}
    >
      <Checkbox
        id={checkboxId}
        checked={checked}
        onCheckedChange={(value) => onCheckedChange(value === true)}
        aria-describedby={describedBy === '' ? undefined : describedBy}
        disabled={disabled}
        className="mt-0.5"
      />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex flex-wrap items-center gap-2">
          <label
            htmlFor={checkboxId}
            className="flex min-w-0 items-center gap-1.5 text-sm font-medium"
          >
            {compactChat ? (
              <>
                <MessageSquareIcon
                  className="size-3.5 shrink-0 text-muted-foreground"
                  aria-hidden="true"
                />
                {agentChat?.agent !== undefined && (
                  <RegisteredAgentIcon
                    agentId={agentChat.agent.id}
                    iconUrl={agentChat.agent.iconUrl}
                    className="size-3.5"
                  />
                )}
                {agentChat?.title === undefined ? (
                  <span className="truncate">{t(messages.label)}</span>
                ) : (
                  <>
                    <span className="sr-only">{t(messages.label)}: </span>
                    <span className="truncate">{agentChat.title}</span>
                  </>
                )}
              </>
            ) : (
              t(messages.label)
            )}
          </label>
          {recommended && (
            <Badge id={recommendedId} variant="primary" className="text-2xs">
              <Trans>Recommended</Trans>
            </Badge>
          )}
        </div>
        {(!compactChat || checked) && (
          <p id={hintId} className="text-1sm text-muted-foreground">
            {t(messages.description)}
          </p>
        )}
        {messages.details !== undefined && (
          <WhatsIncluded>
            <p className="rounded-md bg-muted/50 p-3 text-1sm text-muted-foreground">
              {t(messages.details)}
            </p>
          </WhatsIncluded>
        )}
        {children}
      </div>
    </div>
  );
}

function DesktopDiagnosticsDetails({
  platform,
  recording,
}: {
  platform: string | undefined;
  recording: boolean;
}) {
  const isMacOS = platform === 'darwin';
  return (
    <WhatsIncluded>
      <p className="rounded-md bg-muted/50 p-3 text-1sm text-muted-foreground">
        <Trans>
          The report's README lists every file it adds, including logs that cover other brains on
          this computer.
        </Trans>{' '}
        {recording && (
          <span>
            <Trans>
              It also adds the recording this app keeps for this brain: the last half hour of
              console messages and errors, connection and sync events, timings, the kind of address
              each request went to, the edits made in pages, yours and other people's, by kind, size
              and position, never their text, and sudden scroll jumps, plus the last 10 minutes of
              shortcuts, the Home, End, Page Up and Page Down keys, arrow keys held with a modifier
              key, F or G held with Control or Command, clicks, copy and paste commands, and
              scrolling. Recognized secrets are removed and the names of pages opened in this window
              are replaced by labels where they are recognized, but page names and other text can
              still appear in messages and errors, and a label can sometimes confirm a guessed page
              name. Keys that type text, the labels of what you click and clipboard contents are
              never recorded.
            </Trans>{' '}
            <Trans>
              It also notes whether each Ask AI message was sent or held, never its text, and a
              short fingerprint of a block's source each time the editor switches it between raw
              source and its formatted view.
            </Trans>{' '}
            <Trans>
              Someone who guesses a block's exact source can check the guess against its
              fingerprint.
            </Trans>{' '}
            <Trans>
              To help tell a crash from a normal close, it also notes the window's health. Every 30
              seconds and when the window is hidden, it notes its memory use, element count and the
              editors it keeps in memory. It notes when the window is hidden or shown, frozen,
              resumed or restored, and when it closes, reloads or goes to another address. When the
              window loads, it notes how it was opened and whether it had been unloaded to save
              memory. It also notes whether the window's last load ended without closing, reloading
              or going elsewhere, and when that load started, was last seen and froze, its memory
              use when last seen, and the length, match count, document size and timing of its last
              Find in the visual editor. Each Find in the visual editor, the skill viewer or a
              skill's preview is noted by the length of the search and its match count, never what
              you searched for, with the document's size and, in the visual editor, whether Match
              case or Whole word was on.
            </Trans>
          </span>
        )}{' '}
        {isMacOS && (
          <span>
            <Trans>
              It also adds the low-memory reports macOS wrote in the past week that list
              OpenKnowledge's processes, with each one's memory use and whether macOS ended it.
            </Trans>
          </span>
        )}
        {platform === 'linux' && (
          <span>
            <Trans>
              It also adds the out-of-memory kills of OpenKnowledge that the system journal recorded
              in the past week, without the machine name, account id, or folder paths.
            </Trans>
          </span>
        )}{' '}
        {platform === 'linux' && (
          <span>
            <Trans>
              It also adds any display-connection errors OpenKnowledge wrote to your user journal in
              the past week, each message cut to 200 characters.
            </Trans>
          </span>
        )}
        {platform === 'win32' && (
          <span>
            <Trans>
              It also adds the crash and hang records Windows logged for OpenKnowledge in the past
              week, without file paths, and the times of every shutdown, restart, power loss, and
              low-memory warning on this computer in that week, whatever caused them.
            </Trans>
          </span>
        )}{' '}
        {isMacOS && (
          <span>
            <Trans>
              It also adds the crash reports macOS recorded for OpenKnowledge and its helper
              processes, never another app's report, though ours do name the processes they were
              running alongside. Each one carries machine details macOS puts in every report: your
              account uid, the Mac model, and the name of the process that launched the app. On a
              managed machine, that launching process can be internal tooling. The identifiers that
              would link the bug reports you file to each other are replaced first, so a collected
              report is not byte-identical to the one macOS wrote.
            </Trans>
          </span>
        )}
      </p>
    </WhatsIncluded>
  );
}

function WhatsIncluded({ children }: { children: ReactNode }) {
  return (
    <Collapsible>
      <CollapsibleTrigger
        render={
          <Button
            variant="ghost"
            size="sm"
            className="group -ms-2 h-7 w-fit justify-start px-2 text-1sm font-normal data-panel-open:bg-muted data-panel-open:text-foreground"
          />
        }
      >
        <ChevronRightIcon className="size-3.5 group-data-panel-open:rotate-90" aria-hidden="true" />
        <Trans>What's included</Trans>
      </CollapsibleTrigger>
      <CollapsibleContent>{children}</CollapsibleContent>
    </Collapsible>
  );
}

const CLOUD_DIAGNOSTICS_SAMPLE_SIZE = 20;

function describeDiagnosticEntry(entry: LocalDiagnosticEntry, time: Intl.DateTimeFormat): string {
  const { at, kind, ...fields } = entry;
  const details = Object.entries(fields).map(
    ([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`,
  );
  return [time.format(new Date(at)), kind, ...details].join('  ');
}

function CloudDiagnosticsPreview({
  recording,
  roomBytes,
  statusId,
}: {
  recording: LocalDiagnosticRecording;
  roomBytes: number;
  statusId: string;
}) {
  const { i18n, t } = useLingui();
  const [summary, setSummary] = useState<
    (RecordingSummary & { readAt: number }) | 'unreadable' | null
  >(null);
  const [sample, setSample] = useState<readonly LocalDiagnosticEntry[] | 'unreadable' | null>(null);
  const [sampleOpen, setSampleOpen] = useState(false);
  useEffect(() => {
    let current = true;
    recording.summary().then(
      (next) => {
        if (current) setSummary({ ...next, readAt: Date.now() });
      },
      (error: unknown) => {
        console.warn('[bug-report] the diagnostics summary failed:', error);
        if (current) setSummary('unreadable');
      },
    );
    return () => {
      current = false;
    };
  }, [recording]);
  useEffect(() => {
    if (!sampleOpen) return;
    let current = true;
    recording.preview(CLOUD_DIAGNOSTICS_SAMPLE_SIZE).then(
      (next) => {
        if (current) setSample(next);
      },
      (error: unknown) => {
        console.warn('[bug-report] the diagnostics sample failed:', error);
        if (current) setSample('unreadable');
      },
    );
    return () => {
      current = false;
    };
  }, [recording, sampleOpen]);
  const status = (children: ReactNode) => (
    <div id={statusId} role="status" className="flex flex-col gap-1">
      {children}
    </div>
  );
  if (summary === null)
    return status(<Spinner className="size-4" aria-label={t`Checking the recording`} />);
  if (summary === 'unreadable')
    return status(
      <p className="text-1sm text-muted-foreground">
        <Trans>The recording could not be read, so it may not be added.</Trans>
      </p>,
    );
  if (summary.entries === 0)
    return status(
      <p className="text-1sm text-muted-foreground">
        <Trans>Nothing is recorded in this browser yet, so nothing would be added.</Trans>
      </p>,
    );
  const size = formatBundleSize(summary.bytes);
  const minutes = Math.max(
    1,
    Math.round((summary.readAt - (summary.oldestAt ?? summary.readAt)) / 60_000),
  );
  const time = new Intl.DateTimeFormat(i18n.locale || undefined, { timeStyle: 'medium' });
  return (
    <div className="flex flex-col gap-1">
      {status(
        <>
          <p className="text-1sm text-muted-foreground">
            {t`${plural(summary.entries, { one: '# entry', other: '# entries' })}, ${size}, ${plural(minutes, { one: 'from the last minute', other: 'from the last # minutes' })}`}
          </p>
          {summary.bytes > roomBytes && (
            <p className="text-1sm text-muted-foreground">
              {roomBytes > 0 ? (
                <Trans>
                  That is more than this report has room for, so only the newest entries that fit,
                  up to {formatBundleSize(roomBytes)}, are sent.
                </Trans>
              ) : (
                <Trans>
                  This report has no room left for it. Remove the screenshot, an image or the screen
                  recording to include it.
                </Trans>
              )}
            </p>
          )}
        </>,
      )}
      <Collapsible open={sampleOpen} onOpenChange={setSampleOpen}>
        <CollapsibleTrigger
          render={
            <Button
              variant="ghost"
              size="sm"
              className="group -ms-2 h-7 w-fit justify-start px-2 text-1sm font-normal data-panel-open:bg-muted data-panel-open:text-foreground"
            />
          }
        >
          <ChevronRightIcon
            className="size-3.5 group-data-panel-open:rotate-90"
            aria-hidden="true"
          />
          <Trans>Show the newest entries</Trans>
        </CollapsibleTrigger>
        <CollapsibleContent>
          {sample === null ? (
            <Spinner className="size-4" aria-label={t`Checking the recording`} />
          ) : sample === 'unreadable' ? (
            <p className="text-1sm text-muted-foreground">
              <Trans>The recording could not be read, so it may not be added.</Trans>
            </p>
          ) : (
            <pre className="subtle-scrollbar max-h-48 overflow-auto rounded-md bg-muted/50 p-3 font-mono text-xs whitespace-pre-wrap break-all text-muted-foreground">
              {sample.map((entry) => describeDiagnosticEntry(entry, time)).join('\n')}
            </pre>
          )}
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}

interface ZipCardProps {
  zipPath: string;
  zipSizeBytes: number;
  fileCount: number;
  rawDumpIncluded: boolean;
  onReveal: (zipPath: string) => void;
}

function ZipCard({ zipPath, zipSizeBytes, fileCount, rawDumpIncluded, onReveal }: ZipCardProps) {
  const { t } = useLingui();
  const name = zipBasename(zipPath);
  const sizeText = formatBundleSize(zipSizeBytes);
  return (
    <div className="flex items-center gap-2.5 rounded-md border px-3 py-2.5">
      <div className="flex items-center justify-center size-8 rounded-md bg-muted">
        <ArchiveIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      </div>
      <div className="min-w-0 flex-1 space-y-0.5">
        <p className="truncate text-1sm" title={name}>
          {name}
        </p>
        <p className="text-xs text-muted-foreground">
          {rawDumpIncluded ? (
            <Trans>
              {sizeText} · secrets redacted ·{' '}
              <Plural value={fileCount} one="# file" other="# files" /> · crash dump not redacted
            </Trans>
          ) : (
            <Trans>
              {sizeText} · secrets redacted ·{' '}
              <Plural value={fileCount} one="# file" other="# files" />
            </Trans>
          )}
        </p>
      </div>
      <TextLinkButton
        className="shrink-0 text-xs text-muted-foreground"
        onClick={() => onReveal(zipPath)}
      >
        {revealInFileManagerLabel(
          typeof window !== 'undefined' ? window.okDesktop?.platform : undefined,
          t,
        )}
      </TextLinkButton>
    </div>
  );
}

export default ReportBugDialog;

function ShakeSetting({ control, disabled }: { control: CloudShakeControl; disabled: boolean }) {
  const switchId = useId();
  const statusId = useId();
  const state = useSyncExternalStore(control.subscribe, control.state, control.state);
  const persistent = useSyncExternalStore(
    control.subscribe,
    control.persistent,
    control.persistent,
  );
  const [pending, setPending] = useState(false);
  return (
    <div className="flex items-start justify-between gap-4 border-t pt-3">
      <div className="flex flex-col gap-0.5">
        <label htmlFor={switchId} className="text-sm">
          <Trans>Shake to report a bug</Trans>
        </label>
        <p id={statusId} role="status" className="text-1sm text-muted-foreground">
          {state === 'on' ? (
            <Trans>Shake your device to open this report from anywhere.</Trans>
          ) : state === 'denied' ? (
            <Trans>
              Motion access is blocked. Allow it in your browser settings, then try again.
            </Trans>
          ) : state === 'needs-permission' ? (
            <Trans>Turn on to allow motion access. Nothing is sent by shaking.</Trans>
          ) : (
            <Trans>Shake reporting is off.</Trans>
          )}
          {!persistent && (state === 'on' || state === 'off') && (
            <span>
              {' '}
              <Trans>For this visit only.</Trans>
            </span>
          )}
        </p>
      </div>
      <Switch
        id={switchId}
        checked={state === 'on'}
        aria-describedby={statusId}
        disabled={disabled || pending}
        onCheckedChange={(enabled) => {
          setPending(true);
          void control
            .setEnabled(enabled)
            .catch((error: unknown) => {
              console.warn('[bug-report] shake reporting could not be changed:', error);
            })
            .finally(() => setPending(false));
        }}
      />
    </div>
  );
}
