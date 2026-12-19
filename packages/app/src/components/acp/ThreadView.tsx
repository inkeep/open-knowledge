// oxlint-disable ok/no-physical-direction-utility -- pre-rule backlog — physical margin/padding/inset utilities predate the rule; drain by swapping ml/mr → ms/me, pl/pr → ps/pe, left/right → start/end, then deleting this line. See https://github.com/inkeep/open-knowledge/blob/main/lint-plugins/ok-rules/README.md#no-physical-direction-utility

import { deriveAgentPosture } from '@inkeep/openknowledge-core/acp/agent-posture';
import {
  type AttachmentPart,
  exitStderrWindow,
  type QueuedMessage,
  type SessionConfigOption,
  type SteerMode,
  type ThreadAuthMethod,
  type ThreadConsentDecision,
  type ThreadEvent,
  type ThreadExitDiagnosis,
  type ThreadFailureDetail,
  type ThreadInfo,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { DocumentPathSchema } from '@inkeep/openknowledge-core/document-path';
import type { BrainTrustAnswer } from '@inkeep/openknowledge-core/settings';
import { isSameAgent, threadAgentSessionId } from '@inkeep/openknowledge-core/types/awareness';
import { plural } from '@lingui/core/macro';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import type { JSONContent } from '@tiptap/core';
import {
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Download,
  File as FileIcon,
  FileText,
  FolderInput,
  Globe,
  History,
  Link2,
  ListPlus,
  MousePointer2,
  Plus,
  RotateCcw,
  Search,
  ShieldAlert,
  Shuffle,
  Sparkles,
  Square,
  SquarePen,
  Terminal as TerminalIcon,
  Trash2,
  TriangleAlert,
  Wrench,
  X,
  Zap,
} from 'lucide-react';
import {
  type CSSProperties,
  Fragment,
  type ReactNode,
  type RefObject,
  use,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { Composer } from '@/components/Composer';
import {
  COMPOSER_SETTINGS_TONE_TEXT,
  ComposerSettingsSummary,
  ComposerSettingsTrigger,
} from '@/components/ComposerSettingsTrigger';
import { AGENT_DEFAULT_VALUE, composerSettingsParts } from '@/components/composer-settings-parts';
import { CopyButton } from '@/components/copy/CopyButton';
import { CopyContent } from '@/components/copy/CopyContent';
import { isExternalFileDrag } from '@/components/file-tree-adapter';
import { subscribeToSignInTerminalExits } from '@/components/handoff/sign-in-terminal-events';
import {
  requestTerminalCommandLaunch,
  requestTerminalLaunch,
} from '@/components/handoff/terminal-launch-events';
import {
  type ListedPageFilenames,
  ListedPageFilenamesContext,
  useOptionalPageList,
} from '@/components/PageListContext';
import { ReportBugDialog } from '@/components/ReportBugDialog';
import { RotatingComposerPlaceholder } from '@/components/RotatingComposerPlaceholder';
import { Badge } from '@/components/ui/base-badge';
import { Button } from '@/components/ui/base-button';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/base-dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { Progress } from '@/components/ui/base-progress';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
  useMessageScroller,
} from '@/components/ui/message-scroller';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import { Textarea } from '@/components/ui/textarea';
import { useListedDocExt } from '@/components/use-document-editor-kind';
import { WorkingAvatar } from '@/components/WorkingAvatar';
import type { ComposerMentionInputHandle } from '@/editor/ComposerMentionInput';
import { composerDocHasContent } from '@/editor/composer-mention/composer-doc';
import { type MentionRecency, OPEN_BRAIN_PAGES } from '@/editor/composer-mention/composer-mention';
import { useOptionalDocumentContext } from '@/editor/DocumentContext';
import { isAuthoritativeListing } from '@/editor/listed-file-targets';
import { currentDocumentIndex, subscribeDocumentIndex } from '@/editor/page-list-cache';
import {
  type RefusedComposerAttachment,
  useComposerAttachments,
} from '@/editor/use-composer-attachments';
import { agentDisplayName } from '@/lib/acp/agent-display';
import { launchChat } from '@/lib/acp/chat-launch';
import { chatOpenTimings, clickStamp } from '@/lib/acp/chat-open-timing';
import { exitSummary } from '@/lib/acp/exit-summary';
import { formatCompactTokens } from '@/lib/acp/format-compact-tokens';
import { terminalLaunchAvailable, useHarnessTerminalCli } from '@/lib/acp/harness-terminal-cli';
import { collectAllFiles, logAttachmentRejection } from '@/lib/acp/image-attachment';
import { computeDiffRows } from '@/lib/acp/inline-diff';
import {
  type BrainFileAttachment,
  isOpenPage,
  openFileAttachment,
  openFilePath,
  withOpenFile,
} from '@/lib/acp/open-file-attachment';
import { isPassageAttachment } from '@/lib/acp/passage-attachment';
import { formatShellCommand, revealHiddenCharacters } from '@/lib/acp/shell-command-format';
import { parseSignInOutput, shortenUrl } from '@/lib/acp/sign-in-output';
import { renderTerminalText } from '@/lib/acp/terminal-text';
import { thoughtPreview } from '@/lib/acp/thought-preview';
import { threadAttachmentPaths } from '@/lib/acp/thread-attachment-paths';
import {
  getAgentThreadClient,
  ThreadChannelUnavailableError,
  ThreadResumeError,
  ThreadRetryError,
  threadInstallFailureOf,
  threadRefusalOf,
  useAgentThread,
  useAgentThreadDeliversOpenFile,
  useAgentThreadModel,
} from '@/lib/acp/thread-client';
import {
  flushStagedThreadDraft,
  flushStagedThreadDraftContent,
  registerThreadDraftReader,
  subscribeStagedThreadDraft,
  subscribeStagedThreadDraftContent,
  subscribeThreadDraftSend,
} from '@/lib/acp/thread-draft-staging';
import { loadStoredThreadDraft, useThreadDraftAutosave } from '@/lib/acp/thread-draft-storage';
import {
  type EndedTurn,
  type ItemSpan,
  isUnfinishedToolStatus,
  type PermissionOutcome,
  type RenderedItem,
  type RenderedPermission,
  type RenderedTerminal,
  type RenderedToolCall,
  type RenderedTurn,
  resolvePermissionOutcome,
  threadHasUserMessage,
} from '@/lib/acp/thread-event-model';
import {
  sessionSetupExplanation,
  threadInstallFailureCopy,
  threadInstallFailureHeadline,
} from '@/lib/acp/thread-install-failure-copy';
import { threadMachineTelemetry } from '@/lib/acp/thread-machine-telemetry';
import {
  threadChannelDroppedCopy,
  threadChannelUnavailableCopy,
  threadRefusalCopy,
} from '@/lib/acp/thread-refusal-copy';
import {
  describeToolCall,
  describeToolPurpose,
  type ToolCallGlyph,
  toolRunKey,
  toolRunLabel,
} from '@/lib/acp/tool-call-display';
import { adjacentToolRuns } from '@/lib/acp/tool-call-groups';
import { toolFailureHint } from '@/lib/acp/tool-failure-hint';
import {
  jsonMarkdown,
  looksLikeMarkdown,
  prettyJson,
  type ToolOutputMode,
  toolOutputMode,
} from '@/lib/acp/tool-output-format';
import {
  dropFirstMessage,
  sendHeldFirstMessage,
  sendHeldFirstMessageInNewChat,
  useFirstMessageView,
} from '@/lib/acp/unsent-first-message';
import { currentRoute, routeHref } from '@/lib/app-route';
import { useShownBrain } from '@/lib/brain-scope';
import { useBugReport } from '@/lib/bug-report-capture';
import {
  documentPathFromHash,
  hashFromDocOrArtifactName,
  hashFromDocPath,
  pushPreviewHash,
} from '@/lib/doc-hash';
import { dispatchExternalLinkClick } from '@/lib/external-link';
import type { AgentSendOutcome } from '@/lib/local-diagnostics/diagnostic-entry';
import { recordAgentSend } from '@/lib/local-diagnostics/recorder';
import { recordOnboardingUsedAgents } from '@/lib/onboarding-signals';
import { isOverlayLayerOpen } from '@/lib/overlay-layers';
import { formatSpanDuration } from '@/lib/time-display';
import { toast } from '@/lib/toast';
import { formatToolList, formatUnitList } from '@/lib/tool-list-format';
import { useBrain } from '@/lib/use-brain';
import { cn } from '@/lib/utils';
import {
  followAgentForMessage,
  registerChatDrivenFollow,
  releaseMessageStartedFollow,
  stopFollowingAgent,
  useFollowedAgent,
} from '@/presence/follow-target-store';
import { useSetting } from '@/settings/root/use-setting';
import { AgentChoiceSub } from './AgentChoiceSub';
import { AgentMarkdown } from './AgentMarkdown';
import { AgentNoticeAnnouncer } from './AgentNoticeAnnouncer';
import { AgentReplyActions } from './AgentReplyActions';
import { type AgentTurnCopy, agentTurnCopies } from './agent-turn-copy';
import { BinaryConsentPrompt } from './BinaryConsentPrompt';
import { setChatFileLinkScope } from './chat-file-links';
import { CHAT_COLUMN_CLASS, CHAT_WIDTHS, useChatWidth } from './chat-width';
import {
  COMPOSER_SEND_MACHINE,
  composerSendBusy,
  composerSendLabel,
  isLatestDispatch,
  sentPayloadKey,
} from './composer-send-state';
import {
  ConfigOptionRows,
  deriveModeSurface,
  isShowableConfigOption,
  selectOptionHeaderText,
} from './config-menu-items';
import { buildDocPathResolver, setDocPathResolver } from './doc-path-links';
import { DocPathResolverReadyContext } from './doc-path-links-context';
import {
  decideFollowNavigation,
  type FollowNavState,
  INITIAL_FOLLOW_NAV_STATE,
  latestFollowTarget,
  loadFollowFilePref,
  saveFollowFilePref,
  useFollowFilePref,
} from './follow-file';
import { fileMentionLinks } from './mention-links';
import { MentionRecencyContext } from './mention-recency-context';
import { NewChatSettingsItems, StaleSettingsNotice, useNewChatSettings } from './new-chat-settings';
import { PassageCard } from './PassageCard';
import { type ImagePreview, ImagePreviewContext, PendingImageStrip } from './PendingImageStrip';
import { PlanChecklist } from './PlanChecklist';
import { appendPresenceWrite, latestThreadWrite, type PresenceWrite } from './presence-follow';
import { RegisteredAgentIcon } from './RegisteredAgentIcon';
import { useSteerCopy } from './steer-copy';
import { ThreadSavedLogNotice } from './ThreadSavedLogNotice';
import { TurnElapsed } from './TurnElapsed';
import { TurnEndLine } from './TurnEndLine';
import {
  clickableAuthMethods,
  isThreadResumable,
  manualAuthMethods,
  type ThreadAuthActionKind,
  type ThreadAuthOffer,
  type ThreadAuthOfferWithoutSignIn,
  terminalAuthMethods,
  threadAuthHistoryOffer,
  threadAuthOffer,
  threadAuthOfferWithoutSignInMethods,
} from './thread-auth-offer';
import {
  type RecoveryFailureCode,
  recoveryInFlight,
  runningRecoveryAction,
  THREAD_RECOVERY_MACHINE,
} from './thread-recovery-state';
import { claimSignInAnnouncement } from './thread-sign-in-announcement';
import {
  isSignInWaitingStatus,
  threadStartState,
  transitionThreadStart,
} from './thread-start-state';
import { type PlanAnswer, stopRequested, TURN_REQUEST_MACHINE } from './thread-turn-request-state';
import { transcriptItemId } from './transcript-item-id';
import { UnsentFirstMessageBar } from './UnsentFirstMessageBar';
import { type ResendTarget, UserMessageActions, UserMessageEditor } from './UserMessageActions';
import { useDelayedInstallStatus } from './use-delayed-install-status';
import { useThreadMachine } from './use-thread-machine';
import {
  runningToolDisplay,
  useThinkingLine,
  type WorkingStatus,
  workingStatus,
} from './working-status';

const CANCEL_STALL_MS = 10_000;

const COMPLETION_CHECK_MS = 1_400;

const TOOL_ICONS: Record<ToolCallGlyph, typeof Wrench> = {
  read: FileText,
  edit: SquarePen,
  delete: Trash2,
  move: FolderInput,
  search: Search,
  execute: TerminalIcon,
  think: Sparkles,
  fetch: Globe,
  switch_mode: Shuffle,
  link: Link2,
  history: History,
  install: Download,
  restore: RotateCcw,
  other: Wrench,
};

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function describeFailure(err: unknown, agentName: string): string {
  if (err instanceof ThreadChannelUnavailableError)
    return err.code === 'channel-dropped'
      ? threadChannelDroppedCopy()
      : threadChannelUnavailableCopy();
  const reason = threadRefusalOf(err);
  if (reason !== null) return threadRefusalCopy(reason, agentName);
  const installReason = threadInstallFailureOf(err);
  return installReason === null
    ? errorText(err)
    : `${threadInstallFailureCopy(installReason, agentName)} ${errorText(err)}`;
}

function isAgentExitedError(err: unknown): boolean {
  return err instanceof Error && 'code' in err && err.code === 'agent-exited';
}

function isRetryFailureShownInThread(err: unknown): boolean {
  return err instanceof ThreadRetryError && err.code === 'spawn-failed';
}

function channelFailureCode(err: unknown): RecoveryFailureCode {
  return err instanceof ThreadChannelUnavailableError ? err.code : 'internal';
}

function resumeFailureCode(err: unknown): RecoveryFailureCode {
  return err instanceof ThreadResumeError ? err.code : channelFailureCode(err);
}

function retryFailureCode(err: unknown): RecoveryFailureCode {
  return err instanceof ThreadRetryError ? err.code : channelFailureCode(err);
}

const RETRYABLE_FAILURE_REASONS: ReadonlySet<ThreadFailureDetail['reason']> = new Set([
  'connect',
  'session-setup',
  'auth-required',
]);

function isRetryableFailure(failure: ThreadFailureDetail): boolean {
  return RETRYABLE_FAILURE_REASONS.has(failure.reason);
}

const ROOT_CAUSE_PATTERN =
  /^\s*(?:npm\s+(?:error|ERR!)\s+\S|error:\s*\S|Error:\s*\S|fatal:\s*\S|panic:\s*\S)/;
function extractRootCauseLine(machineDetail: string): string | null {
  const lines = machineDetail.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]?.trim() ?? '';
    if (line !== '' && ROOT_CAUSE_PATTERN.test(line)) return line;
  }
  return null;
}

const STDERR_ERROR_PATTERN = /^\s*(?:npm\s+(?:error|ERR!)|error:|Error:|fatal:|panic:)/;
const STDERR_WARN_PATTERN = /^\s*(?:npm\s+warn|warning:|warn:)/;
function highlightStderr(machineDetail: string): ReactNode {
  const lines = machineDetail.split('\n');
  return lines.map((line, i) => {
    const key = `${i}:${line.slice(0, 32)}`;
    const cls = STDERR_ERROR_PATTERN.test(line)
      ? 'text-destructive'
      : STDERR_WARN_PATTERN.test(line)
        ? 'text-warning'
        : '';
    return (
      <span key={key} className={cls}>
        {line}
        {i < lines.length - 1 ? '\n' : ''}
      </span>
    );
  });
}

interface StrandedMessage {
  readonly text: string;
  readonly sentText?: string;
  readonly attachments: readonly AttachmentPart[];
  readonly seq: number;
}

function latestSignInNoticeIndex(items: readonly RenderedItem[]): number {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (
      item?.kind === 'notice' &&
      item.superseded !== true &&
      item.failure?.reason === 'auth-required'
    ) {
      return index;
    }
  }
  return -1;
}

function latestOfferNoticeIndex(
  items: readonly RenderedItem[],
  offerKind: ThreadAuthOfferWithoutSignIn['kind'],
): number {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item?.kind !== 'notice' || item.superseded === true) continue;
    const reason = item.failure?.reason;
    if (reason === 'auth-required') return index;
    if (reason === 'exited' && offerKind === 'new-chat') return index;
  }
  return -1;
}

type TranscriptRow =
  | { kind: 'entry'; item: RenderedItem; modelIndex: number; index: number }
  | { kind: 'turn-end'; turn: EndedTurn; turnIndex: number };

function transcriptRows(
  entries: readonly { item: RenderedItem; modelIndex: number }[],
  turns: readonly RenderedTurn[],
  revertedModelIndices: ReadonlySet<number>,
): TranscriptRow[] {
  const turnEnds: Extract<TranscriptRow, { kind: 'turn-end' }>[] = [];
  turns.forEach((turn, turnIndex) => {
    if (turn.outcome === undefined) return;
    if (turn.noticeIndex !== undefined && revertedModelIndices.has(turn.noticeIndex)) return;
    turnEnds.push({ kind: 'turn-end', turn, turnIndex });
  });
  const rows: TranscriptRow[] = [];
  let nextTurnEnd = 0;
  entries.forEach(({ item, modelIndex }, index) => {
    while (nextTurnEnd < turnEnds.length && turnEnds[nextTurnEnd].turn.itemsBefore <= modelIndex) {
      rows.push(turnEnds[nextTurnEnd]);
      nextTurnEnd += 1;
    }
    rows.push({ kind: 'entry', item, modelIndex, index });
  });
  rows.push(...turnEnds.slice(nextTurnEnd));
  return rows;
}

function latestStartFailureHeadline(
  items: readonly RenderedItem[],
  agentName: string,
): string | null {
  const notice = items.findLast(
    (item) => item.kind === 'notice' && item.superseded !== true && item.failure !== null,
  );
  return notice?.kind === 'notice' && notice.failure !== null
    ? (sessionSetupExplanation(notice.failure) ??
        threadInstallFailureHeadline(notice.failure, agentName))
    : null;
}

function latestCrashExit(items: readonly RenderedItem[]): ThreadExitDiagnosis | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item?.kind !== 'notice' || item.superseded === true) continue;
    if (item.failure?.reason === 'exited' && item.failure.exit !== undefined) {
      return item.failure.exit;
    }
  }
  return null;
}

function strandedMessageBeforeSignIn(items: readonly RenderedItem[]): StrandedMessage | null {
  const notice = items[latestSignInNoticeIndex(items)];
  const seq = notice?.kind === 'notice' ? notice.shownUserMessageSeq : undefined;
  if (seq === undefined) return null;
  const item = items.find(
    (candidate) =>
      candidate.kind === 'message' && candidate.role === 'user' && candidate.seq === seq,
  );
  if (item?.kind !== 'message' || item.role !== 'user') return null;
  return {
    text: item.text,
    ...(item.sentText === undefined ? {} : { sentText: item.sentText }),
    attachments: item.attachments ?? [],
    seq,
  };
}

function latestSignInRequest(items: readonly RenderedItem[]): {
  readonly index: number;
  readonly attempts: number;
  readonly authMethods: readonly ThreadAuthMethod[];
} | null {
  const index = latestSignInNoticeIndex(items);
  const notice = items[index];
  return notice?.kind === 'notice'
    ? { index, attempts: notice.attempts, authMethods: notice.failure?.authMethods ?? [] }
    : null;
}

function latestTerminalAuthMethod(items: readonly RenderedItem[]): ThreadAuthMethod | null {
  const noticeIndex = latestSignInNoticeIndex(items);
  const item = noticeIndex === -1 ? undefined : items[noticeIndex];
  const methods = item?.kind === 'notice' ? (item.failure?.authMethods ?? []) : [];
  return terminalAuthMethods(methods)[0] ?? null;
}

function latestTurnStart(events: readonly ThreadEvent[]): number {
  for (let seq = events.length - 1; seq >= 0; seq -= 1) {
    if (events[seq]?.kind === 'turn_started') return seq;
  }
  return -1;
}

function composerInstruction(handle: ComposerMentionInputHandle | null): string {
  return handle?.getContent().instruction.trim() ?? '';
}

export function ThreadView({
  info,
  active = true,
}: {
  info: ThreadInfo;
  active?: boolean;
}): ReactNode {
  const { t } = useLingui();
  const state = useAgentThread(info.threadId);
  const client = getAgentThreadClient();
  const workspace = useBrain();
  const composerRef = useRef<ComposerMentionInputHandle>(null);
  const settingsTriggerRef = useRef<HTMLButtonElement>(null);
  const [imagePreview, setImagePreview] = useState<ImagePreview | null>(null);
  const [expandedToolRuns, setExpandedToolRuns] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  );
  const [pendingToolFocus, setPendingToolFocus] = useState<string | null>(null);
  const clearPendingToolFocus = () => setPendingToolFocus(null);
  const openImagePreview = (preview: ImagePreview) => setImagePreview(preview);
  const [dragActive, setDragActive] = useState(false);
  const [dropNotice, setDropNotice] = useState<{ text: string; id: number } | null>(null);
  const dropNoticeIdRef = useRef(0);
  const attachments = useComposerAttachments({
    threadId: info.threadId,
    threadDraftId: info.attachmentDraftId,
    surface: 'agent-chat',
    absPathOf: window.okDesktop?.getPathForFile,
    workspaceContentDir: workspace?.contentDir,
    pathSeparator: workspace?.pathSeparator,
    onError: (text) => {
      dropNoticeIdRef.current += 1;
      setDropNotice({ text, id: dropNoticeIdRef.current });
    },
  });
  const {
    pendingAttachments,
    pendingUploads,
    refusedAttachments,
    removeRefused,
    removeAt: removePendingAttachment,
    clear: clearPendingAttachments,
  } = attachments;
  useEffect(() => {
    const frame = requestAnimationFrame(() => chatOpenTimings.markPainted(info.threadId));
    return () => cancelAnimationFrame(frame);
  }, [info.threadId]);
  useEffect(() => {
    if (dropNotice === null) return;
    const timer = setTimeout(() => setDropNotice(null), 4000);
    return () => clearTimeout(timer);
  }, [dropNotice]);
  const imagesAccepted = info.promptCapabilities?.image === true;
  const uploadsPending = pendingUploads.length > 0;
  const composerText = (): string => composerInstruction(composerRef.current);
  const saveDraftSoon = useThreadDraftAutosave(info.threadId);
  const restoreStoredDraft = (): void => {
    const composer = composerRef.current;
    if (composer === null || composerDocHasContent(composer.getDoc())) return;
    const stored = loadStoredThreadDraft(info.threadId);
    if (stored !== null) composer.setDoc(stored);
  };
  const ingestFiles = async (files: readonly File[]): Promise<void> => {
    if (window.okDesktop !== undefined || imagesAccepted) return attachments.ingestFiles(files);
    const accepted = files.filter((file) => {
      if (!file.type.startsWith('image/')) return true;
      logAttachmentRejection('agent-chat', file, { kind: 'images-not-accepted' });
      return false;
    });
    if (accepted.length !== files.length) {
      const agentName = agentDisplayName(info.agent.name);
      toast.show({ title: t`${agentName} doesn't accept image attachments.`, tone: 'error' });
    }
    return attachments.ingestFiles(accepted);
  };
  const followFile = useFollowFilePref();
  const chatWidth = useChatWidth();
  const followedAgent = useFollowedAgent();
  const followingAgent =
    followedAgent !== null &&
    isSameAgent(followedAgent.agentId, threadAgentSessionId(info.threadId));
  const scrollApiRef = useRef<ReturnType<typeof useMessageScroller> | null>(null);
  const initialSeqRef = useRef<number | null>(null);
  const followNavRef = useRef<FollowNavState>(INITIAL_FOLLOW_NAV_STATE);
  const prevTurnActiveRef = useRef(false);
  const prevFollowingAgentRef = useRef(followingAgent);

  const readPendingAttachments = useEffectEvent(() => attachments.getAttachments());
  const appendStagedAttachments = useEffectEvent((parts: readonly AttachmentPart[]) =>
    attachments.appendParts(parts),
  );
  const replacePendingAttachments = useEffectEvent((parts: readonly AttachmentPart[]) => {
    clearPendingAttachments();
    attachments.appendParts(parts);
  });

  const [stagedSendRequests, setStagedSendRequests] = useState(0);
  const handledSendRequests = useRef(0);

  useEffect(() => {
    return registerThreadDraftReader(info.threadId, () => ({
      text: composerInstruction(composerRef.current),
      doc: composerRef.current?.getDoc() ?? null,
      attachments: readPendingAttachments(),
      uploadsPending,
    }));
  }, [info.threadId, uploadsPending]);

  useEffect(() => {
    const stopStaging = subscribeStagedThreadDraft(info.threadId, (text) => {
      return composerRef.current?.appendText(text) ?? false;
    });
    const stopStagingContent = subscribeStagedThreadDraftContent(info.threadId, (content) => {
      const accepted =
        content.doc === undefined || (composerRef.current?.setDoc(content.doc) ?? false);
      if (accepted && content.attachments.length > 0) {
        appendStagedAttachments(content.attachments);
      }
      return accepted;
    });
    const stopSending = subscribeThreadDraftSend(info.threadId, () =>
      setStagedSendRequests((count) => count + 1),
    );
    return () => {
      stopSending();
      stopStagingContent();
      stopStaging();
    };
  }, [info.threadId]);

  useEffect(() => {
    if (window.okDesktop !== undefined || info.promptCapabilities == null || imagesAccepted) return;
    const kept = pendingAttachments.filter((part) => part.kind !== 'image');
    if (kept.length === pendingAttachments.length) return;
    replacePendingAttachments(kept);
    const agentName = agentDisplayName(info.agent.name);
    toast.show({ title: t`${agentName} doesn't accept image attachments.`, tone: 'error' });
  }, [info.promptCapabilities, imagesAccepted, pendingAttachments, info.agent.name, t]);

  const model = useAgentThreadModel(info.threadId);
  const status = info.status;
  const agentName = agentDisplayName(info.agent.name);
  const archived = info.archived === true;
  const turnActive = model?.turnActive === true && !archived;
  const lastTurn = model?.turns.at(-1);
  const thinkingLine = useThinkingLine(turnActive);
  const [machineTelemetry] = useState(() => threadMachineTelemetry(info.threadId));
  const { state: recovery, send: sendRecovery } = useThreadMachine(
    THREAD_RECOVERY_MACHINE,
    machineTelemetry,
  );
  const displayedStartStatus = useDelayedInstallStatus(status);
  const [startState, setStartState] = useState(() => threadStartState(status));
  const nextStartState = transitionThreadStart(startState, status);
  if (nextStartState !== startState) setStartState(nextStartState);
  const startOutcome = startState.outcome;
  const startStatusMessage =
    displayedStartStatus === 'installing'
      ? t`Installing ${agentName}…`
      : displayedStartStatus === 'spawning'
        ? t`Starting ${agentName}…`
        : startOutcome === 'ready'
          ? t`${agentName} is ready`
          : startOutcome === 'failed'
            ? (latestStartFailureHeadline(model?.items ?? [], agentName) ??
              t`${agentName} couldn't start`)
            : '';
  const [startRegionMounted, setStartRegionMounted] = useState(false);
  useEffect(() => {
    setStartRegionMounted(true);
  }, []);
  const announcedStartStatus = startRegionMounted ? startStatusMessage : '';
  const hasRecoverablePromptFailure =
    !archived &&
    status === 'error' &&
    (model?.items ?? []).some(
      (item) =>
        item.kind === 'notice' && item.superseded !== true && item.failure?.reason === 'prompt',
    );
  const resumable = isThreadResumable(info);
  const canPrompt = archived
    ? !recoveryInFlight(recovery) && resumable
    : (status === 'ready' || hasRecoverablePromptFailure) && !turnActive;
  const signingIn = status === 'authenticating';
  const awaitingSignIn = isSignInWaitingStatus(status);
  const canRetry = !archived && (status === 'error' || awaitingSignIn);
  const terminalCli = useHarnessTerminalCli(info.agent.id);
  const terminalAvailable = terminalLaunchAvailable();
  const transcriptCaughtUp = state !== null && state.lastSeq >= info.lastSeq;
  const signInRequest =
    archived || status !== 'auth_required' || !transcriptCaughtUp
      ? null
      : latestSignInRequest(model?.items ?? []);
  const signInRequestKey =
    signInRequest === null
      ? null
      : `${info.threadId}:${signInRequest.index}:${signInRequest.attempts}`;
  const [announcedSignInKey, setAnnouncedSignInKey] = useState<string | null>(null);
  if (signInRequestKey === null && announcedSignInKey !== null) setAnnouncedSignInKey(null);
  const startStatusRef = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!active || signInRequestKey === null) return;
    const announceOnceExposed = () => {
      if (startStatusRef.current?.closest('[inert], [hidden]') !== null) {
        frame = requestAnimationFrame(announceOnceExposed);
        return;
      }
      if (claimSignInAnnouncement(signInRequestKey)) setAnnouncedSignInKey(signInRequestKey);
    };
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(announceOnceExposed);
    });
    return () => cancelAnimationFrame(frame);
  }, [active, signInRequestKey]);
  const signInAnnouncement =
    signInRequest !== null && announcedSignInKey === signInRequestKey
      ? threadAuthOffer({
          authMethods: signInRequest.authMethods,
          agentName,
          terminalCli,
          terminalAvailable,
        }).headline
      : '';
  const [revertedModelIndices, setRevertedModelIndices] = useState<ReadonlySet<number>>(new Set());
  const canQueue = !archived && turnActive;
  const pageList = useOptionalPageList();
  const shownBrain = useShownBrain();
  const listedPageFilenames = use(ListedPageFilenamesContext);
  const cloudPageFilenames =
    workspace === null &&
    shownBrain?.kind === 'cloud' &&
    pageList &&
    isAuthoritativeListing(pageList)
      ? listedPageFilenames
      : undefined;
  const docPathResolver =
    pageList === null || pageList.loading
      ? null
      : buildDocPathResolver({ workspace, documentIndex: pageList.documentIndex });
  setDocPathResolver(docPathResolver);
  setChatFileLinkScope({
    workspace,
    isListedFile: (relPath) =>
      pageList?.assetPaths.has(relPath) === true || pageList?.filePaths.has(relPath) === true,
  });
  const resolverReady = docPathResolver !== null;
  const transcriptFollowTarget = model !== null ? latestFollowTarget(model.items, workspace) : null;

  const documentContext = useOptionalDocumentContext();
  const systemProvider = documentContext?.systemProvider ?? null;
  const activePath = documentContext?.activePath ?? null;
  const activeTarget = documentContext?.activeTarget ?? null;
  const [removedOpenFilePath, setRemovedOpenFilePath] = useState<string | null>(null);
  const openDocExt = useListedDocExt(openFilePath(activeTarget));
  const currentOpenFile = openFileAttachment(activeTarget, openDocExt);
  if (removedOpenFilePath !== null && currentOpenFile?.path !== removedOpenFilePath) {
    setRemovedOpenFilePath(null);
  }
  const hostDeliversOpenFile = useAgentThreadDeliversOpenFile();
  const openFile =
    hostDeliversOpenFile && currentOpenFile !== null && currentOpenFile.path !== removedOpenFilePath
      ? currentOpenFile
      : null;
  const [presenceWrites, setPresenceWrites] = useState<ReadonlyArray<PresenceWrite>>([]);
  useEffect(() => {
    if (!turnActive) {
      setPresenceWrites([]);
      return;
    }
    const awareness: unknown = systemProvider?.awareness;
    const observe = () => {
      const write = latestThreadWrite(awareness, info.threadId, Date.now());
      if (write !== null) setPresenceWrites((previous) => appendPresenceWrite(previous, write));
    };
    observe();
    const listenable =
      typeof awareness === 'object' &&
      awareness !== null &&
      typeof (awareness as { on?: unknown }).on === 'function' &&
      typeof (awareness as { off?: unknown }).off === 'function'
        ? (awareness as {
            on(event: 'change', handler: () => void): void;
            off(event: 'change', handler: () => void): void;
          })
        : null;
    listenable?.on('change', observe);
    return () => listenable?.off('change', observe);
  }, [turnActive, systemProvider, info.threadId]);

  const followTarget =
    transcriptFollowTarget ??
    (presenceWrites.length > 0 ? (presenceWrites[presenceWrites.length - 1]?.doc ?? null) : null);
  const lastSeq = state?.lastSeq ?? null;
  const {
    state: turnRequest,
    send: sendTurnRequest,
    snapshot: currentTurnRequest,
  } = useThreadMachine(TURN_REQUEST_MACHINE, machineTelemetry);
  const cancelPending = stopRequested(turnRequest);
  const working: WorkingStatus = cancelPending
    ? { text: t`Stopping…` }
    : workingStatus(model === null ? null : runningToolDisplay(model), thinkingLine);
  const cancelStalled = turnRequest.kind === 'stop-stalled';

  const currentTurn = latestTurnStart(state?.events ?? []);
  useEffect(() => {
    sendTurnRequest({ kind: 'turn-observed', turn: currentTurn, active: turnActive });
  }, [currentTurn, turnActive, sendTurnRequest]);

  const stopping = turnRequest.kind === 'stopping';
  useEffect(() => {
    if (!stopping || !turnActive) return;
    const timer = setTimeout(
      () => sendTurnRequest({ kind: 'stop-stall-elapsed' }),
      CANCEL_STALL_MS,
    );
    return () => clearTimeout(timer);
  }, [stopping, turnActive, sendTurnRequest]);

  const requestCancel = (): void => {
    if (sendTurnRequest({ kind: 'stop-requested', turn: currentTurn }) === null) return;
    if (client.cancel(info.threadId) === 'channel-unavailable') {
      sendTurnRequest({ kind: 'stop-not-sent' });
    }
  };

  const requestSteer = async (): Promise<void> => {
    if (uploadsPending) return;
    const doc = JSON.stringify(composerRef.current?.getDoc());
    const draftKey = JSON.stringify([doc, attachments.getAttachments()]);
    if (sendComposer({ kind: 'draft-submitted', draftKey, via: 'steer' }) === null) return;
    const operation = async () => {
      const text = composerText();
      const content = composerRef.current?.getContent();
      const ready =
        window.okDesktop?.chatAttachments === undefined &&
        window.okDesktop?.project?.checkTargetExists === undefined
          ? pendingAttachments
          : await attachments.prepareToSend();
      if (ready === null) return;
      const parts = [...(content?.attachments ?? []), ...ready];
      if (text === '' && parts.length === 0) return;
      sendComposer({ kind: 'draft-dispatched', draftKey });
      const outgoing = withOpenFile(parts, openFile);
      const receipt = await client.steerAndConfirm(
        info.threadId,
        text,
        outgoing.length > 0 ? outgoing : undefined,
      );
      if (receipt.kind !== 'accepted') {
        sendComposer({
          kind: 'message-not-sent',
          notSent: receipt,
          payloadKey: sentPayloadKey(text, parts),
        });
        return;
      }
      if (
        isLatestDispatch(currentComposerSend(), draftKey) &&
        doc === JSON.stringify(composerRef.current?.getDoc())
      ) {
        composerRef.current?.clear();
        attachments.clearSent(ready);
      }
      sendComposer({ kind: 'message-accepted' });
      followAgentOnSend();
      scrollApiRef.current?.scrollToEnd();
    };
    await operation().finally(() => sendComposer({ kind: 'draft-settled', draftKey }));
  };

  useEffect(() => {
    if (lastSeq !== null && initialSeqRef.current === null) initialSeqRef.current = lastSeq;
  }, [lastSeq]);

  useEffect(() => {
    if (!canRetry) sendRecovery({ kind: 'retry-withdrawn' });
  }, [canRetry, sendRecovery]);

  const releaseSendFollow = useEffectEvent(() => {
    releaseMessageStartedFollow(threadAgentSessionId(info.threadId));
  });

  useEffect(() => {
    if (turnActive && !prevTurnActiveRef.current) {
      followNavRef.current = { ...followNavRef.current, yielded: false, reArmed: true };
    }
    if (!turnActive && prevTurnActiveRef.current) releaseSendFollow();
    prevTurnActiveRef.current = turnActive;
  }, [turnActive]);

  useEffect(() => {
    if (followingAgent && !prevFollowingAgentRef.current) {
      followNavRef.current = INITIAL_FOLLOW_NAV_STATE;
    }
    prevFollowingAgentRef.current = followingAgent;
  }, [followingAgent]);

  useEffect(() => {
    if (!active) return;
    return registerChatDrivenFollow(info.threadId);
  }, [active, info.threadId]);

  const followDocumentIndex = useSyncExternalStore(
    subscribeDocumentIndex,
    currentDocumentIndex,
    currentDocumentIndex,
  );
  useEffect(() => {
    if (!active || !followingAgent || followTarget === null || !turnActive) return;
    if (initialSeqRef.current === null || lastSeq === null || lastSeq <= initialSeqRef.current) {
      return;
    }
    if (isOverlayLayerOpen()) return;
    const currentDoc = documentPathFromHash(currentRoute(), followDocumentIndex);
    const decision = decideFollowNavigation(followTarget, currentDoc, followNavRef.current);
    followNavRef.current = decision.state;
    if (decision.navigateTo !== null)
      pushPreviewHash(hashFromDocOrArtifactName(decision.navigateTo));
  }, [active, followingAgent, followTarget, turnActive, lastSeq, followDocumentIndex]);

  const followAgentOnSend = (): void => {
    if (!loadFollowFilePref()) return;
    followAgentForMessage({
      agentId: threadAgentSessionId(info.threadId),
      name: agentDisplayName(info.agent.name),
    });
  };

  const toggleFollow = (): void => {
    const next = !followFile;
    saveFollowFilePref(next);
    if (!next) stopFollowingAgent(threadAgentSessionId(info.threadId));
  };

  const {
    state: composerSend,
    send: sendComposer,
    snapshot: currentComposerSend,
  } = useThreadMachine(COMPOSER_SEND_MACHINE, machineTelemetry);
  const showSubmissionPending = composerSendBusy(composerSend);
  const agentStarting = !archived && (status === 'installing' || status === 'spawning');
  const canHoldUntilReady = agentStarting && !composerSend.heldUntilReady;
  const sendError =
    composerSend.notSent === null
      ? null
      : composerSend.notSent.kind === 'not-sent'
        ? t`Message not sent. Your draft was kept. Reconnect and try again.`
        : composerSend.notSent.kind === 'unconfirmed'
          ? t`Your message may already have been sent. Check the chat before you send it again.`
          : composerSend.notSent.reason === null
            ? composerSend.notSent.message
            : threadRefusalCopy(composerSend.notSent.reason, agentName);

  const resumeThreadNow = (
    text?: string,
    failureText: string | null = null,
    attachments?: readonly AttachmentPart[],
  ): Promise<boolean> => {
    const clickedAt = clickStamp();
    if (sendRecovery({ kind: 'resume-requested', prompt: failureText }) === null) {
      return Promise.resolve(false);
    }
    scrollApiRef.current?.scrollToEnd();
    return client.resumeThread(info.threadId, text, attachments, clickedAt).then(
      () => {
        sendRecovery({ kind: 'resume-succeeded' });
        return true;
      },
      (err: unknown) => {
        sendRecovery({
          kind: 'resume-failed',
          code: resumeFailureCode(err),
          message: describeFailure(err, agentName),
        });
        return false;
      },
    );
  };

  const sendText = (
    text: string,
    failureText: string | null = text,
    attachments: readonly AttachmentPart[] = [],
    {
      shownAs,
      payloadKey = sentPayloadKey(text, attachments, shownAs),
      resendOfSeq,
    }: {
      readonly shownAs?: string;
      readonly payloadKey?: string;
      readonly resendOfSeq?: number;
    } = {},
  ): Promise<boolean> => {
    const parts = attachments.length > 0 ? attachments : undefined;
    if (!archived) {
      const confirmed =
        resendOfSeq !== undefined
          ? client.promptAndConfirm(info.threadId, text, parts, shownAs, resendOfSeq)
          : shownAs === undefined
            ? client.promptAndConfirm(info.threadId, text, parts)
            : client.promptAndConfirm(info.threadId, text, parts, shownAs);
      return confirmed.then((receipt) => {
        if (receipt.kind !== 'accepted') {
          sendComposer({
            kind: 'message-not-sent',
            notSent: receipt,
            payloadKey,
          });
          return false;
        }
        sendComposer({ kind: 'message-accepted' });
        followAgentOnSend();
        scrollApiRef.current?.scrollToEnd();
        return true;
      });
    }
    return resumeThreadNow(text, failureText, parts).then((resumed) => {
      if (resumed) followAgentOnSend();
      return resumed;
    });
  };

  const firstMessageRegionRef = useRef<HTMLDivElement>(null);
  const firstMessageFocusedRef = useRef(false);
  const focusStillWithFirstMessage = (): boolean => {
    if (!firstMessageFocusedRef.current) return false;
    const focused = document.activeElement;
    return (
      focused === null ||
      focused === document.body ||
      firstMessageRegionRef.current?.contains(focused) === true
    );
  };
  const focusAfterFirstMessage = (): void => {
    firstMessageFocusedRef.current = false;
    if (!archived && status === 'exited') {
      firstMessageRegionRef.current
        ?.closest<HTMLElement>('[data-agent-thread-root]')
        ?.querySelector<HTMLElement>('[data-auth-offer-kind]')
        ?.focus();
      return;
    }
    composerRef.current?.focus();
  };
  useEffect(() => {
    const region = firstMessageRegionRef.current;
    if (region === null) return;
    const focusIn = (): void => {
      firstMessageFocusedRef.current = true;
    };
    const focusOut = (event: FocusEvent): void => {
      if (event.relatedTarget instanceof Node && !region.contains(event.relatedTarget))
        firstMessageFocusedRef.current = false;
    };
    region.addEventListener('focusin', focusIn);
    region.addEventListener('focusout', focusOut);
    return () => {
      region.removeEventListener('focusin', focusIn);
      region.removeEventListener('focusout', focusOut);
    };
  }, []);
  const firstMessage = useFirstMessageView(
    info.threadId,
    {
      events: state?.events ?? [],
      archived,
      exited: status === 'exited',
      transcriptCaughtUp,
      historyIncomplete: info.savedLog?.state === 'incomplete',
      canPrompt,
      composerBusy: composerSendBusy(composerSend),
      rosterCount: () => client.getRosterCount(),
      agentName,
    },
    () => {
      recordOnboardingUsedAgents();
      if (focusStillWithFirstMessage()) focusAfterFirstMessage();
      else firstMessageFocusedRef.current = false;
    },
  );
  const unsentFirstMessage = firstMessage.unsent;

  const sendFirstMessage = (): void =>
    sendHeldFirstMessage(info.threadId, client, state?.events.length ?? 0, (settle) => {
      const refocus = focusStillWithFirstMessage();
      settle();
      recordOnboardingUsedAgents();
      followAgentOnSend();
      scrollApiRef.current?.scrollToEnd();
      if (refocus) focusAfterFirstMessage();
    });

  const sendFirstMessageInNewChat = (): void =>
    sendHeldFirstMessageInNewChat(info, client, launchChat, state?.events.length ?? 0);

  const discardFirstMessage = (): void => {
    const refocus = focusStillWithFirstMessage();
    dropFirstMessage(info.threadId);
    if (refocus) focusAfterFirstMessage();
  };

  const resendMessage = async (
    text: string,
    target: ResendTarget,
    attachments: readonly AttachmentPart[],
  ): Promise<boolean> => {
    if (target.kind === 'this-thread') {
      return sendText(text, null, attachments);
    }
    const launched = await launchChat({
      agent: { source: target.agent.source, id: target.agent.id },
      agentName: target.agent.name,
      entryPoint: 'thread-view',
      prompt: text,
      attachments: attachments,
    });
    return launched.kind === 'started';
  };

  const submit = async (): Promise<void> => {
    const record = (outcome: AgentSendOutcome): void =>
      recordAgentSend({ composer: 'thread', outcome, status, archived });
    if (uploadsPending) return record('uploads-pending');
    if (!(canPrompt || canQueue) && agentStarting) {
      const content = composerRef.current?.getContent();
      const hasDraft =
        composerText() !== '' ||
        (content?.attachments.length ?? 0) > 0 ||
        attachments.getAttachments().length > 0;
      if (hasDraft) sendComposer({ kind: 'send-held' });
      return record(hasDraft ? 'held' : 'empty');
    }
    const doc = JSON.stringify(composerRef.current?.getDoc());
    const draftKey = JSON.stringify([doc, attachments.getAttachments()]);
    if (sendComposer({ kind: 'draft-submitted', draftKey, via: 'send' }) === null)
      return record('duplicate');
    const operation = async (): Promise<AgentSendOutcome> => {
      const text = composerText();
      const content = composerRef.current?.getContent();
      const ready =
        window.okDesktop?.chatAttachments === undefined &&
        window.okDesktop?.project?.checkTargetExists === undefined
          ? pendingAttachments
          : await attachments.prepareToSend();
      if (ready === null) return 'attachments-failed';
      const parts = [...(content?.attachments ?? []), ...ready];
      if (!(canPrompt || canQueue)) return 'unavailable';
      if (text === '' && parts.length === 0) return 'empty';
      sendComposer({ kind: 'draft-dispatched', draftKey });
      if (
        !(await sendText(text, text, withOpenFile(parts, openFile), {
          payloadKey: sentPayloadKey(text, parts),
        }))
      )
        return 'not-sent';
      recordOnboardingUsedAgents();
      if (
        isLatestDispatch(currentComposerSend(), draftKey) &&
        doc === JSON.stringify(composerRef.current?.getDoc())
      ) {
        composerRef.current?.clear();
        attachments.clearSent(ready);
      }
      return 'sent';
    };
    await operation()
      .then(record, (error: unknown) => {
        record('failed');
        throw error;
      })
      .finally(() => sendComposer({ kind: 'draft-settled', draftKey }));
  };

  const sendHeldDraft = useEffectEvent(() => {
    void submit();
  });
  useEffect(() => {
    if (stagedSendRequests === handledSendRequests.current) return;
    handledSendRequests.current = stagedSendRequests;
    sendHeldDraft();
  }, [stagedSendRequests]);
  const heldUntilReady = composerSend.heldUntilReady;
  useEffect(() => {
    if (!heldUntilReady) return;
    if (canPrompt || canQueue) {
      if (uploadsPending) return;
      sendComposer({ kind: 'hold-released' });
      sendHeldDraft();
    } else if (archived || status === 'error' || status === 'exited') {
      sendComposer({ kind: 'hold-released' });
      recordAgentSend({ composer: 'thread', outcome: 'hold-dropped', status, archived });
    }
  }, [heldUntilReady, canPrompt, canQueue, archived, status, uploadsPending, sendComposer]);

  const retryThread = (): void => {
    const retrying = sendRecovery({ kind: 'retry-requested' });
    if (retrying?.kind !== 'retrying') return;
    const { attempt } = retrying;
    const stranded =
      awaitingSignIn && model !== null ? strandedMessageBeforeSignIn(model.items) : null;
    void client.retryThread(info.threadId).then(
      (next) => {
        sendRecovery({ kind: 'retry-settled', attempt });
        if (stranded === null || next.status !== 'ready') return;
        void sendText(stranded.sentText ?? stranded.text, stranded.text, stranded.attachments, {
          ...(stranded.sentText === undefined ? {} : { shownAs: stranded.text }),
          resendOfSeq: stranded.seq,
        });
      },
      (err: unknown) => {
        sendRecovery(
          isRetryFailureShownInThread(err)
            ? { kind: 'retry-settled', attempt }
            : {
                kind: 'retry-failed',
                attempt,
                code: retryFailureCode(err),
                detail: describeFailure(err, agentName),
              },
        );
      },
    );
  };

  const retryAfterSignInTerminal = useEffectEvent(() => {
    if (awaitingSignIn) retryThread();
  });
  useEffect(
    () =>
      subscribeToSignInTerminalExits((threadId) => {
        if (threadId === info.threadId) retryAfterSignInTerminal();
      }),
    [info.threadId],
  );

  const authenticateThread = async (methodId: string): Promise<void> => {
    await client.authenticateThread(info.threadId, methodId);
  };

  const startFreshThread = (): void => {
    const starting = sendRecovery({ kind: 'new-chat-requested' });
    if (starting?.kind !== 'starting-new-chat') return;
    const undeliveredPrompt = starting.fallback?.prompt ?? null;
    const draftText = composerText();
    void launchChat({
      agent: { source: info.agent.source, id: info.agent.id },
      agentName: info.agent.name,
      entryPoint: 'thread-view',
      ...(undeliveredPrompt === null && draftText !== ''
        ? { stageDraft: draftText }
        : { prompt: undeliveredPrompt }),
    }).then((launched) => {
      sendRecovery({ kind: 'new-chat-settled', started: launched.kind === 'started' });
    });
  };

  const runningAuthAction = runningRecoveryAction(recovery);
  const composerDisabled = archived ? runningAuthAction !== null : status === 'exited';
  const answerPlan = (answer: PlanAnswer, text: string): void => {
    if (sendTurnRequest({ kind: 'plan-answered', answer, turn: currentTurn }) === null) return;
    void sendText(text).then((accepted) => {
      if (!accepted) sendTurnRequest({ kind: 'plan-answer-not-sent' });
    });
  };
  const authActionAnnouncement = (kind: ThreadAuthActionKind): string => {
    switch (kind) {
      case 'resume':
        return t`Resuming the chat`;
      case 'retry':
        return t`Retrying`;
      case 'new-chat':
        return t`Starting ${agentName}…`;
      case 'terminal-sign-in':
        return '';
      default: {
        const exhaustive: never = kind;
        void exhaustive;
        return '';
      }
    }
  };
  const runAuthAction = (kind: ThreadAuthActionKind): void => {
    switch (kind) {
      case 'resume':
        void resumeThreadNow();
        return;
      case 'retry':
        retryThread();
        return;
      case 'new-chat':
        startFreshThread();
        return;
      case 'terminal-sign-in': {
        const method =
          terminalAvailable && model !== null ? latestTerminalAuthMethod(model.items) : null;
        if (method !== null) {
          void client
            .terminalAuthLaunch(info.threadId, method.id)
            .then((launch) => {
              requestTerminalCommandLaunch({
                label: method.name,
                command: launch,
                signInThreadId: info.threadId,
              });
            })
            .catch((err: unknown) => {
              toast.show({
                title: t`Sign-in failed: ${describeFailure(err, agentName)}`,
                tone: 'error',
              });
            });
        } else if (terminalCli !== null) {
          requestTerminalLaunch('', terminalCli, { signInThreadId: info.threadId });
        }
        return;
      }
      default: {
        const exhaustive: never = kind;
        void exhaustive;
      }
    }
  };

  const foldedEntries =
    model === null
      ? []
      : model.items.flatMap((item, modelIndex) =>
          (item.kind === 'notice' && item.superseded === true) ||
          (item.kind === 'message' && item.role === 'user' && item.unsent === true)
            ? []
            : [{ item, modelIndex }],
        );
  const visibleEntries = foldedEntries.filter(
    (entry) =>
      !revertedModelIndices.has(entry.modelIndex) &&
      !(
        entry.item.kind === 'permission' &&
        entry.item.mergedIntoToolCall &&
        entry.item.resolved !== null
      ),
  );
  const visibleItems = visibleEntries.map((entry) => entry.item);
  const rows =
    model === null ? [] : transcriptRows(visibleEntries, model.turns, revertedModelIndices);
  const toolRunByIndex = new Map<
    number,
    { runId: string; calls: RenderedToolCall[]; isHead: boolean; expanded: boolean }
  >();
  for (const run of adjacentToolRuns(rows, (row) =>
    row.kind === 'entry' &&
    row.item.kind === 'tool_call' &&
    (row.item.status === 'completed' || row.item.status === 'failed')
      ? `${row.item.status}:${toolRunKey(row.item)}`
      : null,
  )) {
    const members = rows
      .slice(run.start, run.start + run.size)
      .flatMap((row) =>
        row.kind === 'entry' && row.item.kind === 'tool_call'
          ? [{ index: row.index, call: row.item }]
          : [],
      );
    const head = members[0];
    if (head === undefined) continue;
    const calls = members.map((member) => member.call);
    const expanded = calls.some((call) => expandedToolRuns.has(call.toolCallId));
    members.forEach((member, offset) => {
      toolRunByIndex.set(member.index, {
        runId: head.call.toolCallId,
        calls,
        isHead: offset === 0,
        expanded,
      });
    });
  }
  const agentNotices =
    model === null
      ? []
      : model.items.flatMap((item) =>
          item.kind === 'agent_notice' ? [{ seq: item.seq, text: item.text }] : [],
        );
  let retryNoticeIndex = -1;
  if (canRetry) {
    for (let index = visibleItems.length - 1; index >= 0; index -= 1) {
      const item = visibleItems[index];
      if (item?.kind === 'notice' && item.failure !== null && isRetryableFailure(item.failure)) {
        retryNoticeIndex = index;
        break;
      }
    }
  }
  const authHistoryOffer = threadAuthHistoryOffer(agentName);
  const authOffer: ThreadAuthOfferWithoutSignIn = threadAuthOfferWithoutSignInMethods({
    archived,
    resumable,
    status,
    agentName,
    terminalCli,
  });
  const authOfferNoticeIndex =
    authOffer.actionLabel === null ? -1 : latestOfferNoticeIndex(visibleItems, authOffer.kind);
  let restoreNoticeIndex = -1;
  if (!archived && status !== 'exited') {
    for (let index = visibleItems.length - 1; index >= 0; index -= 1) {
      const item = visibleItems[index];
      if (item?.kind !== 'notice') continue;
      const reason = item.failure?.reason;
      if (reason === 'prompt' || (reason === 'auth-required' && canPrompt)) {
        restoreNoticeIndex = index;
        break;
      }
    }
  }
  const restoreFailedPromptToComposer = (visibleNoticeIndex: number): void => {
    const noticeModelIndex = visibleEntries[visibleNoticeIndex]?.modelIndex;
    if (noticeModelIndex === undefined || model === null) return;
    for (let index = noticeModelIndex - 1; index >= 0; index -= 1) {
      const item = model.items[index];
      if (item?.kind === 'message' && item.role === 'user') {
        if (item.text !== '') {
          composerRef.current?.appendText(item.text);
          scrollApiRef.current?.scrollToEnd();
        }
        setRevertedModelIndices((prev) => {
          const next = new Set(prev);
          next.add(index);
          next.add(noticeModelIndex);
          return next;
        });
        return;
      }
    }
  };

  const replayPending = state === null || state.lastSeq < state.replayThroughSeq;
  const turnCopies = agentTurnCopies(
    visibleItems,
    archived && !replayPending ? undefined : model?.openTurn,
  );
  let lastUserTurnIndex = -1;
  for (let index = visibleItems.length - 1; index >= 0; index -= 1) {
    const item = visibleItems[index];
    if (item?.kind === 'message' && item.role === 'user') {
      lastUserTurnIndex = index;
      break;
    }
  }

  const resumeFailure =
    recovery.kind === 'resume-failed'
      ? recovery.failure
      : recovery.kind === 'starting-new-chat'
        ? recovery.fallback
        : null;
  const resumeFailureMessage = !archived
    ? ''
    : !resumable
      ? t`${agentName} can't pick this chat back up. The transcript is kept, so start a new chat to continue.`
      : resumeFailure !== null
        ? t`Couldn't resume this chat: ${resumeFailure.message}`
        : '';

  const newChatOfferInTranscript = authOffer.kind === 'new-chat' && authOfferNoticeIndex !== -1;
  const crashExit = archived || startOutcome === 'failed' ? null : latestCrashExit(visibleItems);
  const crashHeadline = t`${agentName} stopped unexpectedly.`;
  const crashAnnouncement = crashExit === null ? '' : `${crashHeadline} ${exitSummary(crashExit)}`;

  const items = visibleItems;
  const mentionRecency: MentionRecency = {
    currentPath: activePath,
    recentPaths: threadAttachmentPaths(items),
  };
  const signInNoticeIndex = awaitingSignIn && !archived ? latestSignInNoticeIndex(items) : -1;
  const signInNotice = signInNoticeIndex === -1 ? undefined : items[signInNoticeIndex];
  const authPrompt: ThreadFailureDetail | null =
    signInNotice?.kind === 'notice' ? signInNotice.failure : null;
  const switchesInPlace =
    !archived &&
    model !== null &&
    !threadHasUserMessage(model) &&
    firstMessage.held === null &&
    (info.queue ?? []).length === 0;

  return (
    <MentionRecencyContext value={mentionRecency}>
      <ImagePreviewContext.Provider value={openImagePreview}>
        <ImagePreviewDialog
          preview={imagePreview}
          onOpenChange={(open) => !open && setImagePreview(null)}
        />
        <div // oxlint-disable-line jsx-a11y/no-static-element-interactions -- drop-target — keyboard/AT users have the + picker button in the composer; drop is a pointer-only affordance.
          className="relative flex min-h-0 flex-1 flex-col text-(--ok-agent-thread-text)"
          style={{ '--ok-chat-column': CHAT_WIDTHS[chatWidth].maxWidth } as CSSProperties}
          data-agent-thread-root=""
          data-thread-recovery-state={recovery.kind}
          data-thread-turn-request-state={turnRequest.kind}
          data-composer-send-state={composerSendLabel(composerSend)}
          onDragEnter={(event) => {
            if (isExternalFileDrag(event)) {
              event.preventDefault();
              setDragActive(true);
            }
          }}
          onDragOver={(event) => {
            if (isExternalFileDrag(event)) {
              event.preventDefault();
              event.dataTransfer.dropEffect = 'copy';
              setDragActive(true);
            }
          }}
          onDragLeave={(event) => {
            const next = event.relatedTarget;
            if (next instanceof Node && event.currentTarget.contains(next)) return;
            setDragActive(false);
          }}
          onDrop={(event) => {
            if (!isExternalFileDrag(event)) return;
            event.preventDefault();
            setDragActive(false);
            const files = collectAllFiles(event.dataTransfer);
            if (files.length === 0) {
              dropNoticeIdRef.current += 1;
              setDropNotice({
                text: t`Folders and empty files can't be attached — drop the files themselves.`,
                id: dropNoticeIdRef.current,
              });
              return;
            }
            void ingestFiles(files);
          }}
        >
          <DocPathResolverReadyContext value={resolverReady}>
            <ThreadHeader info={info} followFile={followFile} onToggleFollow={toggleFollow} />
            <AgentNoticeAnnouncer
              notices={agentNotices}
              agentName={agentName}
              replayThroughSeq={state?.replayThroughSeq ?? Number.POSITIVE_INFINITY}
            />
            {model !== null && model.plan.length > 0 ? (
              <div className={CHAT_COLUMN_CLASS}>
                <PlanChecklist
                  plan={model.plan}
                  focusAnswer={
                    turnRequest.kind === 'plan-answer-unsent' ? turnRequest.answer : null
                  }
                  approval={
                    canPrompt && !archived && turnRequest.kind !== 'answering-plan'
                      ? {
                          onApprove: () =>
                            answerPlan('approve', 'Approve. Please proceed with the plan.'),
                          onAskChanges: () => {
                            const prefix = t`In the plan above, please `;
                            const composer = composerRef.current;
                            if (
                              composer !== null &&
                              !composer.getContent().instruction.endsWith(prefix)
                            ) {
                              composer.appendText(prefix);
                            }
                            composer?.focusEnd();
                          },
                          onReject: () =>
                            answerPlan(
                              'reject',
                              'Reject. Please stop and do not proceed with this plan.',
                            ),
                        }
                      : undefined
                  }
                />
              </div>
            ) : null}
            {authPrompt !== null || model === null || visibleItems.length === 0 ? (
              <div
                className={cn(
                  'flex min-h-0 flex-1 flex-col overflow-y-auto py-2 subtle-scrollbar scroll-fade-mask',
                  unsentFirstMessage !== null && 'min-h-20',
                )}
                data-testid="agent-thread-transcript"
              >
                <div className={cn(CHAT_COLUMN_CLASS, 'flex-1 px-5')}>
                  {authPrompt !== null ? (
                    <div className="flex min-h-full items-center justify-center">
                      <ThreadAuthPrompt
                        failure={authPrompt}
                        offer={threadAuthOffer({
                          authMethods: authPrompt.authMethods ?? [],
                          agentName,
                          terminalCli,
                          terminalAvailable,
                        })}
                        agent={info.agent}
                        agentName={agentName}
                        signingIn={signingIn}
                        signInOutput={info.signInOutput}
                        showRetry={canRetry}
                        onRetry={retryThread}
                        onAuthAction={runAuthAction}
                        runningAuthAction={runningAuthAction}
                        onAuthenticate={authenticateThread}
                      />
                    </div>
                  ) : (
                    <ThreadEmptyState
                      status={status}
                      displayedStartStatus={displayedStartStatus}
                      justSettled={startOutcome === 'ready'}
                      archived={archived}
                      replayPending={replayPending}
                      agent={info.agent}
                      authOffer={authOffer}
                      onAuthAction={runAuthAction}
                      runningAuthAction={runningAuthAction}
                    />
                  )}
                </div>
              </div>
            ) : (
              <MessageScrollerProvider autoScroll defaultScrollPosition="last-anchor">
                <ScrollToEndBridge apiRef={scrollApiRef} />
                <MessageScroller
                  className={cn('min-h-0 flex-1', unsentFirstMessage !== null && 'min-h-20')}
                >
                  <MessageScrollerViewport
                    aria-label={t`Agent transcript`}
                    className="pt-6 pb-4 subtle-scrollbar scroll-fade-mask"
                    data-testid="agent-thread-transcript"
                  >
                    <MessageScrollerContent
                      className={cn(
                        CHAT_COLUMN_CLASS,
                        'gap-4 px-5 [&>[data-tool-call]+[data-tool-call]]:-mt-1',
                      )}
                    >
                      {rows.map((row) => {
                        if (row.kind === 'turn-end') {
                          return <TurnEndLine key={`turn-end-${row.turnIndex}`} turn={row.turn} />;
                        }
                        const { item, modelIndex, index } = row;
                        const id = transcriptItemId(item, modelIndex);
                        const group = toolRunByIndex.get(index);
                        const collapsed = group !== undefined && !group.expanded;
                        if (collapsed && !group.isHead) return null;
                        if (collapsed && group.isHead) {
                          const runId = group.runId;
                          return (
                            <MessageScrollerItem
                              key={id}
                              messageId={id}
                              className="flex flex-col"
                              data-tool-call=""
                            >
                              <ToolCallGroupRow
                                calls={group.calls}
                                onExpand={() => {
                                  setExpandedToolRuns((previous) => new Set(previous).add(runId));
                                  setPendingToolFocus(runId);
                                }}
                              />
                            </MessageScrollerItem>
                          );
                        }
                        return (
                          <MessageScrollerItem
                            key={id}
                            messageId={id}
                            className="flex flex-col"
                            scrollAnchor={item.kind === 'message' && item.role === 'user'}
                            data-tool-call={item.kind === 'tool_call' ? '' : undefined}
                          >
                            <ThreadItem
                              cloudPageFilenames={cloudPageFilenames}
                              item={item}
                              threadId={info.threadId}
                              agent={info.agent}
                              actionable={!archived && status !== 'exited' && status !== 'error'}
                              toolsLive={!archived && !cancelPending}
                              streaming={turnActive && index === visibleItems.length - 1}
                              turnCopy={turnCopies.get(index)}
                              terminals={model.terminals}
                              permissionsByToolCall={model.permissionsByToolCall}
                              span={
                                item.kind === 'tool_call'
                                  ? model.toolCallSpans[item.toolCallId]
                                  : model.thoughtSpans[modelIndex]
                              }
                              inToolRun={group !== undefined}
                              takeToolFocus={
                                item.kind === 'tool_call' && item.toolCallId === pendingToolFocus
                              }
                              onToolFocusTaken={clearPendingToolFocus}
                              showRetry={index === retryNoticeIndex}
                              onRetry={retryThread}
                              showRestore={index === restoreNoticeIndex}
                              onRestore={() => restoreFailedPromptToComposer(index)}
                              authOffer={
                                index === authOfferNoticeIndex ? authOffer : authHistoryOffer
                              }
                              onAuthAction={runAuthAction}
                              runningAuthAction={runningAuthAction}
                              onResend={resendMessage}
                              canSendHere={canPrompt || canQueue}
                              isLatestUserTurn={index === lastUserTurnIndex}
                            />
                          </MessageScrollerItem>
                        );
                      })}
                      {turnActive ? (
                        status === 'awaiting_permission' ? (
                          <div
                            className="flex items-center gap-2 px-1 py-1 text-muted-foreground text-sm shimmer"
                            data-testid="agent-thread-awaiting-permission"
                          >
                            <span>{t`Waiting for your approval`}</span>
                          </div>
                        ) : (
                          <WorkingAvatar
                            status={working.text}
                            statusVerbatim={working.verbatim}
                            detail={working.preview}
                            className="px-1 py-1"
                            testId="agent-thread-working"
                          >
                            {lastTurn !== undefined && lastTurn.outcome === undefined ? (
                              <TurnElapsed
                                key={lastTurn.startedAt}
                                startedAt={lastTurn.startedAt}
                              />
                            ) : null}
                          </WorkingAvatar>
                        )
                      ) : status === 'installing' || status === 'spawning' ? (
                        <div
                          className="flex items-center gap-2 px-1 py-1 text-muted-foreground text-sm"
                          data-testid="agent-thread-starting"
                        >
                          <Spinner className="size-3.5" aria-hidden="true" />
                          <span className="shimmer">{startStatusMessage}</span>
                        </div>
                      ) : null}
                    </MessageScrollerContent>
                  </MessageScrollerViewport>
                  <MessageScrollerButton direction="end" />
                </MessageScroller>
              </MessageScrollerProvider>
            )}
            <div className={cn(CHAT_COLUMN_CLASS, 'flex min-h-0 flex-col')}>
              <div role="status" aria-live="polite" data-testid="agent-thread-drop-notice">
                {sendError !== null ? (
                  <div role="alert" className="text-sm text-destructive">
                    {sendError}
                  </div>
                ) : null}
                {dropNotice !== null ? (
                  <div
                    key={dropNotice.id}
                    className="border-t bg-muted/40 px-3 py-1.5 text-muted-foreground text-xs"
                  >
                    {dropNotice.text}
                  </div>
                ) : uploadsPending ? (
                  <p className="sr-only">
                    <Plural
                      value={pendingUploads.length}
                      one="Uploading # attachment"
                      other="Uploading # attachments"
                    />
                  </p>
                ) : null}
              </div>
              <ThreadSavedLogNotice issue={info.savedLog} />
              <StaleSettingsNotice info={info} />
              {info.steer !== undefined && !archived ? (
                <div
                  className="flex items-center gap-2 border-t bg-muted/40 px-3 py-1.5 text-muted-foreground text-xs"
                  data-testid="agent-thread-steer-pending"
                >
                  <Spinner className="size-3.5 shrink-0" aria-hidden="true" />
                  <span className="shrink-0">{t`Steering — waiting for the current run to stop…`}</span>
                  <span className="min-w-0 flex-1 truncate text-foreground/80">
                    {info.steer.shownAs ?? info.steer.content}
                  </span>
                </div>
              ) : null}
              <div role="status" aria-live="polite" data-testid="agent-thread-send-held-region">
                {composerSend.heldUntilReady ? (
                  <div
                    className="flex items-center gap-2 border-t bg-muted/40 px-3 py-1.5 text-muted-foreground text-xs"
                    data-testid="agent-thread-send-held"
                  >
                    <Spinner className="size-3.5 shrink-0" aria-hidden="true" />
                    <span className="flex-1">{t`Sends when ${agentName} is ready`}</span>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-6 shrink-0 text-xs"
                      onClick={() => {
                        sendComposer({ kind: 'hold-released' });
                        recordAgentSend({
                          composer: 'thread',
                          outcome: 'hold-withdrawn',
                          status,
                          archived,
                        });
                        composerRef.current?.focus();
                      }}
                      data-testid="agent-thread-send-held-cancel"
                    >
                      {t`Keep as draft`}
                    </Button>
                  </div>
                ) : null}
              </div>
              <span
                className="sr-only"
                role="status"
                aria-live="polite"
                aria-atomic="true"
                data-testid="agent-thread-unsent-first-message-status"
              >
                {firstMessage.announcement}
              </span>
              <div
                ref={firstMessageRegionRef}
                className="min-h-0 overflow-y-auto subtle-scrollbar"
                data-testid="agent-thread-unsent-first-message-region"
              >
                {unsentFirstMessage !== null ? (
                  <UnsentFirstMessageBar
                    message={unsentFirstMessage.message}
                    headline={unsentFirstMessage.headline}
                    note={unsentFirstMessage.note}
                    offer={unsentFirstMessage.offer}
                    sending={unsentFirstMessage.sending}
                    problem={unsentFirstMessage.problem}
                    onSend={
                      unsentFirstMessage.offer === 'new-chat'
                        ? sendFirstMessageInNewChat
                        : sendFirstMessage
                    }
                    onDiscard={discardFirstMessage}
                  />
                ) : null}
              </div>
              <div role="status" aria-live="polite" data-testid="agent-thread-stop-unsent-region">
                {turnRequest.kind === 'stop-unsent' && turnActive ? (
                  <div
                    className="flex items-center gap-2 border-warning/30 border-t bg-warning/5 px-3 py-1.5 text-warning text-xs"
                    data-testid="agent-thread-stop-unsent"
                  >
                    <span className="flex-1">
                      {t`Couldn't reach ${agentName} to stop it. Check your connection, then try again.`}
                    </span>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-6 shrink-0 text-xs"
                      onClick={() => {
                        requestCancel();
                        if (currentTurnRequest().kind !== 'stop-unsent')
                          composerRef.current?.focus();
                      }}
                      data-testid="agent-thread-stop-retry"
                    >
                      {t`Try again`}
                    </Button>
                  </div>
                ) : null}
              </div>
              {cancelStalled && turnActive ? (
                <div
                  className="flex items-center gap-2 border-warning/30 border-t bg-warning/5 px-3 py-1.5 text-warning text-xs"
                  data-testid="agent-thread-cancel-stalled"
                >
                  <span className="flex-1">
                    {t`The agent isn't stopping. Force stop closes this chat and quits the agent.`}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="destructive"
                    className="h-6 text-xs"
                    onClick={() => client.closeThread(info.threadId)}
                    data-testid="agent-thread-force-stop"
                  >
                    {t`Force stop`}
                  </Button>
                </div>
              ) : null}
              <span
                className="sr-only"
                role="status"
                aria-live="polite"
                data-testid="agent-thread-auth-status"
              >
                {runningAuthAction === null ? '' : authActionAnnouncement(runningAuthAction)}
              </span>
              <span
                className="sr-only"
                role="status"
                aria-live="polite"
                data-testid="agent-thread-resume-status"
              >
                {resumeFailureMessage}
              </span>
              <span
                className="sr-only"
                role="status"
                aria-live="polite"
                aria-atomic="true"
                data-testid="agent-thread-start-status"
                ref={startStatusRef}
              >
                {signInAnnouncement === '' ? announcedStartStatus : signInAnnouncement}
              </span>
              <span
                className="sr-only"
                role="status"
                aria-live="polite"
                aria-atomic="true"
                data-testid="agent-thread-crash-status"
              >
                {crashAnnouncement}
              </span>
              {recovery.kind === 'retry-failed' && canRetry ? (
                <RetryFailedNotice
                  key={recovery.attempt}
                  agentName={agentName}
                  detail={recovery.detail}
                />
              ) : null}
              {resumeFailureMessage !== '' && !newChatOfferInTranscript ? (
                <div
                  className="flex items-center gap-2 border-warning/30 border-t bg-warning/5 px-3 py-1.5 text-warning text-xs"
                  data-testid="agent-thread-resume-failed"
                >
                  <span className="flex-1">{resumeFailureMessage}</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-6 shrink-0 text-xs"
                    disabled={runningAuthAction !== null}
                    aria-busy={runningAuthAction === 'new-chat'}
                    onClick={startFreshThread}
                    data-testid="agent-thread-resume-fallback-new"
                  >
                    {runningAuthAction === 'new-chat' ? (
                      <Spinner className="size-3" aria-hidden="true" />
                    ) : null}
                    <span>{t`New chat with ${agentName}`}</span>
                  </Button>
                </div>
              ) : null}
              <ThreadComposer
                info={info}
                composerRef={composerRef}
                settingsTriggerRef={settingsTriggerRef}
                composerDisabled={composerDisabled}
                onComposerReady={() => {
                  flushStagedThreadDraft(info.threadId);
                  flushStagedThreadDraftContent(info.threadId);
                  restoreStoredDraft();
                }}
                onComposerContentChange={saveDraftSoon}
                mentionRecency={mentionRecency}
                onSubmit={submit}
                submissionBusy={showSubmissionPending}
                canPrompt={canPrompt}
                canQueue={canQueue}
                canHoldUntilReady={canHoldUntilReady}
                turnActive={turnActive}
                cancelPending={cancelPending}
                onCancel={requestCancel}
                onSteer={requestSteer}
                status={status}
                archived={archived}
                runningAuthAction={runningAuthAction}
                usage={model?.tokenUsage ?? null}
                pendingAttachments={pendingAttachments}
                pendingUploads={pendingUploads}
                refusedAttachments={refusedAttachments}
                onRemoveRefused={removeRefused}
                imagesAccepted={info.promptCapabilities?.image}
                onIngestImageFiles={ingestFiles}
                onIngestAllFiles={ingestFiles}
                onRemovePendingAttachment={removePendingAttachment}
                openFile={openFile}
                onRemoveOpenFile={(path) => {
                  setRemovedOpenFilePath(path);
                  composerRef.current?.focus();
                }}
                agentRow={
                  <AgentChoiceSub
                    threadId={info.threadId}
                    agent={info.agent}
                    inPlace={switchesInPlace}
                    uploading={uploadsPending}
                  />
                }
              />
            </div>
            {dragActive ? <ChatPanelDropOverlay onDismiss={() => setDragActive(false)} /> : null}
          </DocPathResolverReadyContext>
        </div>
      </ImagePreviewContext.Provider>
    </MentionRecencyContext>
  );
}

function PermissionPostureBadge({ info }: { info: ThreadInfo }): ReactNode {
  const { t } = useLingui();
  if (deriveAgentPosture(info.agent.id, info.modes) !== 'autonomous') return null;
  const label = t`${info.agent.name} acts without asking — OpenKnowledge can't add permission prompts for it`;
  const focusRing =
    'inline-flex rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50';
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a status indicator whose detail lives in its tooltip must be focusable or keyboard users can never surface it — same rationale as the tooltip-on-disabled-button span wrapper.
            tabIndex={0}
            role="img"
            aria-label={label}
            className={focusRing}
          />
        }
      >
        <span className="inline-flex shrink-0 text-warning" data-testid="agent-thread-posture">
          <ShieldAlert className="size-3.5" aria-hidden="true" />
        </span>
      </TooltipTrigger>
      <TooltipContent side="bottom" className="max-w-64">
        {label}
      </TooltipContent>
    </Tooltip>
  );
}

function ThreadHeader({
  info,
  followFile,
  onToggleFollow,
}: {
  info: ThreadInfo;
  followFile: boolean;
  onToggleFollow: () => void;
}): ReactNode {
  const { t } = useLingui();
  return (
    <div className="flex items-center gap-2 px-3 pb-1.5 pt-0">
      <span className="min-w-0 truncate font-medium text-1sm">{info.title}</span>
      {info.agent.version !== undefined && info.agent.version !== '' ? (
        <span
          className="shrink-0 text-[10px] text-muted-foreground tabular-nums"
          title={t`${info.agent.name} version ${info.agent.version}`}
          data-testid="agent-thread-agent-version"
        >
          {info.agent.version}
        </span>
      ) : null}
      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        <PermissionPostureBadge info={info} />
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className={cn(
                  'rounded-md',
                  followFile
                    ? 'bg-primary/10 text-primary hover:bg-primary/15 hover:text-primary'
                    : 'text-muted-foreground',
                )}
                aria-pressed={followFile}
                aria-label={t`Follow the agent's edits`}
                onClick={onToggleFollow}
                data-testid="agent-thread-follow-toggle"
              />
            }
          >
            <MousePointer2
              className={cn('size-3.5', followFile && 'fill-current')}
              aria-hidden="true"
            />
          </TooltipTrigger>
          <TooltipContent side="bottom">{t`Follow the agent's edits`}</TooltipContent>
        </Tooltip>
      </div>
    </div>
  );
}

function AgentSettingsPopover({
  info,
  agentRow,
  onReportProblem,
  triggerRef,
}: {
  info: ThreadInfo;
  agentRow: ReactNode;
  onReportProblem?: () => void;
  triggerRef?: RefObject<HTMLButtonElement | null>;
}): ReactNode {
  const { i18n, t } = useLingui();
  const agentLogo = (
    <RegisteredAgentIcon
      agentId={info.agent.id}
      iconUrl={info.agent.iconUrl}
      className="size-3.5"
    />
  );
  const client = getAgentThreadClient();
  const newChats = useNewChatSettings(info);
  const applyConfig = (option: SessionConfigOption, value: string | boolean): void => {
    newChats.pickedOption(option, value, client.setConfigOption(info.threadId, option.id, value));
  };
  const configOptions = (info.configOptions ?? []).filter(isShowableConfigOption);
  const modeSurface = deriveModeSurface(info);
  const showLegacyModes = modeSurface !== null && modeSurface.configId === null;
  const agentName = agentDisplayName(info.agent.name);
  if (configOptions.length === 0 && !showLegacyModes) {
    const headerSummary = agentName;
    const settled =
      info.status === 'ready' ||
      info.status === 'running' ||
      info.status === 'awaiting_permission' ||
      info.status === 'exited';
    const reason = settled
      ? t`${info.agent.name} doesn't offer any settings to adjust`
      : t`${info.agent.name} hasn't reported its settings yet`;
    return (
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <ComposerSettingsTrigger
              ref={triggerRef}
              label={t`Agent settings — ${headerSummary}`}
              testId="agent-thread-settings"
              tone="muted"
              className="max-w-48 gap-1"
            />
          }
        >
          {agentLogo}
          <span className={cn('truncate', COMPOSER_SETTINGS_TONE_TEXT.muted)}>{t`Settings`}</span>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          className="w-60"
          data-bug-report-launcher=""
          data-testid="agent-thread-settings-popover"
        >
          {agentRow}
          <DropdownMenuGroup>
            <DropdownMenuLabel className="font-normal text-muted-foreground">
              {reason}
            </DropdownMenuLabel>
          </DropdownMenuGroup>
          {onReportProblem !== undefined ? <ReportProblemItem onSelect={onReportProblem} /> : null}
        </DropdownMenuContent>
      </DropdownMenu>
    );
  }

  const legacyModeName = showLegacyModes ? modeSurface.currentName : undefined;

  const {
    primary: primarySelect,
    effort: effortSelect,
    fast: fastToggle,
  } = composerSettingsParts(configOptions);
  const triggerText =
    primarySelect !== undefined
      ? selectOptionHeaderText(info.agent.id, primarySelect)
      : (legacyModeName ?? t`Settings`);
  const effortText =
    effortSelect !== undefined && effortSelect.currentValue !== AGENT_DEFAULT_VALUE
      ? selectOptionHeaderText(info.agent.id, effortSelect)
      : null;
  const fastOn = fastToggle?.currentValue === true;
  const headerSummary = formatUnitList(
    [agentName, triggerText, fastOn ? t`Fast` : null, effortText].filter(
      (part): part is string => part !== null,
    ),
    i18n.locale,
  );
  const settingsLabel =
    info.archived === true
      ? t`Agent settings — ${headerSummary} — changes apply when you pick this conversation back up`
      : t`Agent settings — ${headerSummary}`;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <ComposerSettingsTrigger
            ref={triggerRef}
            label={settingsLabel}
            testId="agent-thread-settings"
            className="min-w-0 max-w-sm shrink gap-1.5"
          />
        }
      >
        {agentLogo}
        <ComposerSettingsSummary
          primary={triggerText}
          fast={fastOn}
          effort={effortText}
          testIdPrefix="agent-thread"
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="w-60"
        data-bug-report-launcher=""
        data-testid="agent-thread-settings-popover"
      >
        {info.archived === true ? (
          <DropdownMenuGroup>
            <DropdownMenuLabel
              className="font-normal text-muted-foreground"
              data-testid="agent-thread-settings-archived-hint"
            >
              {t`Applies when you pick this conversation back up`}
            </DropdownMenuLabel>
          </DropdownMenuGroup>
        ) : null}
        {agentRow}
        <ConfigOptionRows
          agentId={info.agent.id}
          options={configOptions}
          legacyModes={showLegacyModes ? modeSurface : null}
          onSelectOption={applyConfig}
          onSelectMode={(modeId) => {
            newChats.pickedMode(modeId, client.setMode(info.threadId, modeId));
          }}
        />
        <NewChatSettingsItems info={info} settings={newChats} />
        {onReportProblem !== undefined ? <ReportProblemItem onSelect={onReportProblem} /> : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ReportProblemItem({ onSelect }: { onSelect: () => void }): ReactNode {
  const { t } = useLingui();
  return (
    <>
      <DropdownMenuSeparator />
      <DropdownMenuItem onClick={onSelect} data-testid="agent-thread-report-problem">
        {t`Report a problem with this chat…`}
      </DropdownMenuItem>
    </>
  );
}

function ThreadTranscriptSkeleton(): ReactNode {
  const { t } = useLingui();
  const [announced, setAnnounced] = useState('');
  useEffect(() => {
    setAnnounced(t`Loading the chat`);
  }, [t]);
  return (
    <div className="flex flex-col gap-6 pt-2">
      <div aria-live="polite" className="sr-only" role="status">
        {announced}
      </div>
      <div aria-hidden="true" className="flex flex-col gap-6">
        <div className="flex justify-end">
          <Skeleton className="h-12 w-3/5 rounded-2xl rounded-br-xs" />
        </div>
        <div className="flex flex-col gap-2">
          <Skeleton className="h-3.5 w-11/12" />
          <Skeleton className="h-3.5 w-4/5" />
          <Skeleton className="h-3.5 w-2/3" />
        </div>
        <div className="flex justify-end">
          <Skeleton className="h-8 w-2/5 rounded-2xl rounded-br-xs" />
        </div>
        <div className="flex flex-col gap-2">
          <Skeleton className="h-3.5 w-5/6" />
          <Skeleton className="h-3.5 w-3/4" />
        </div>
      </div>
    </div>
  );
}

function ThreadAuthOfferButton({
  offer,
  describedBy,
  runningAuthAction,
  onAction,
}: {
  offer: ThreadAuthOfferWithoutSignIn;
  describedBy?: string;
  runningAuthAction: ThreadAuthActionKind | null;
  onAction: (kind: ThreadAuthActionKind) => void;
}): ReactNode {
  if (offer.actionLabel === null) return null;
  const busy = runningAuthAction === offer.kind;
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="h-6 text-xs"
      disabled={runningAuthAction !== null}
      aria-busy={busy}
      aria-describedby={describedBy}
      onClick={() => onAction(offer.kind)}
      data-testid="agent-thread-auth-action"
      data-auth-offer-kind={offer.kind}
    >
      {busy ? <Spinner className="size-3" aria-hidden="true" /> : null}
      {offer.actionLabel}
    </Button>
  );
}

function ThreadEmptyState({
  status,
  displayedStartStatus,
  justSettled,
  archived,
  replayPending,
  agent,
  authOffer,
  onAuthAction,
  runningAuthAction,
}: {
  status: ThreadInfo['status'];
  displayedStartStatus: ThreadInfo['status'];
  justSettled: boolean;
  archived: boolean;
  replayPending: boolean;
  agent: ThreadInfo['agent'];
  authOffer: ThreadAuthOfferWithoutSignIn;
  onAuthAction: (kind: ThreadAuthActionKind) => void;
  runningAuthAction: ThreadAuthActionKind | null;
}): ReactNode {
  const { t } = useLingui();
  const agentName = agentDisplayName(agent.name);
  const [showSettle, setShowSettle] = useState(justSettled);
  const [previousJustSettled, setPreviousJustSettled] = useState(justSettled);
  if (previousJustSettled !== justSettled) {
    setPreviousJustSettled(justSettled);
    if (justSettled) setShowSettle(true);
  }

  if (archived) {
    return replayPending ? <ThreadTranscriptSkeleton /> : null;
  }

  if (status === 'ready') {
    return (
      <div className="flex h-full items-center justify-center px-6">
        <div
          className={cn('flex items-center gap-2.5', showSettle && 'animate-agent-ready-settle')}
          data-testid="agent-thread-ready"
          onAnimationEnd={(event) => {
            if (event.target === event.currentTarget) setShowSettle(false);
          }}
        >
          <RegisteredAgentIcon agentId={agent.id} iconUrl={agent.iconUrl} className="size-6" />
          <p className="text-foreground/70 text-center text-base">{t`What should we work on?`}</p>
        </div>
      </div>
    );
  }

  if (authOffer.actionLabel !== null) {
    const waitingOnSignIn = isSignInWaitingStatus(status);
    return (
      <div
        className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center"
        data-testid="agent-thread-auth-offer"
      >
        <RegisteredAgentIcon
          agentId={agent.id}
          iconUrl={agent.iconUrl}
          className={cn('size-12', !waitingOnSignIn && 'opacity-25 grayscale')}
        />
        <p className="text-muted-foreground text-sm">{authOffer.headline}</p>
        <ThreadAuthOfferButton
          offer={authOffer}
          runningAuthAction={runningAuthAction}
          onAction={onAuthAction}
        />
      </div>
    );
  }

  const loadingMessage =
    displayedStartStatus === 'installing'
      ? t`Installing ${agentName}…`
      : displayedStartStatus === 'spawning'
        ? t`Starting ${agentName}…`
        : status === 'authenticating'
          ? t`Signing in to ${agentName}…`
          : t`Connecting to ${agentName}…`;
  return (
    <div
      className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center"
      data-testid="agent-thread-starting-empty-state"
    >
      <RegisteredAgentIcon
        agentId={agent.id}
        iconUrl={agent.iconUrl}
        className="size-8 animate-agent-mark-breathe opacity-25 grayscale motion-reduce:animate-none"
      />
      <p className="shimmer-subtle text-sm">{loadingMessage}</p>
    </div>
  );
}

function ScrollToEndBridge({
  apiRef,
}: {
  apiRef: RefObject<ReturnType<typeof useMessageScroller> | null>;
}): null {
  const api = useMessageScroller();
  useEffect(() => {
    apiRef.current = api;
    return () => {
      apiRef.current = null;
    };
  }, [api, apiRef]);
  return null;
}

function ThreadItem({
  cloudPageFilenames,
  item,
  threadId,
  agent,
  actionable,
  toolsLive,
  streaming,
  turnCopy,
  terminals,
  permissionsByToolCall,
  span,
  inToolRun,
  takeToolFocus,
  onToolFocusTaken,
  showRetry,
  onRetry,
  showRestore,
  onRestore,
  authOffer,
  onAuthAction,
  runningAuthAction,
  onResend,
  canSendHere,
  isLatestUserTurn,
}: {
  cloudPageFilenames?: ListedPageFilenames;
  item: RenderedItem;
  threadId: string;
  agent: ThreadInfo['agent'];
  actionable: boolean;
  toolsLive: boolean;
  streaming: boolean;
  turnCopy: AgentTurnCopy | undefined;
  terminals: Record<string, RenderedTerminal>;
  permissionsByToolCall: Record<string, RenderedPermission>;
  span: ItemSpan | undefined;
  inToolRun: boolean;
  takeToolFocus: boolean;
  onToolFocusTaken: () => void;
  showRetry: boolean;
  onRetry: () => void;
  showRestore: boolean;
  onRestore: () => void;
  authOffer: ThreadAuthOfferWithoutSignIn;
  onAuthAction: (kind: ThreadAuthActionKind) => void;
  runningAuthAction: ThreadAuthActionKind | null;
  onResend: (
    text: string,
    target: ResendTarget,
    attachments: readonly AttachmentPart[],
  ) => Promise<boolean>;
  canSendHere: boolean;
  isLatestUserTurn: boolean;
}): ReactNode {
  switch (item.kind) {
    case 'message':
      return (
        <MessageBubble
          cloudPageFilenames={cloudPageFilenames}
          item={item}
          streaming={streaming}
          span={span}
          turnCopy={turnCopy}
          agent={agent}
          onResend={onResend}
          canSendHere={canSendHere}
          isLatestUserTurn={isLatestUserTurn}
        />
      );
    case 'tool_call':
      return (
        <ToolCallCard
          call={
            toolsLive || !isUnfinishedToolStatus(item.status)
              ? item
              : { ...item, status: 'stopped' }
          }
          terminals={terminals}
          permission={permissionsByToolCall[item.toolCallId]}
          span={span}
          inToolRun={inToolRun}
          takeFocus={takeToolFocus}
          onFocusTaken={onToolFocusTaken}
        />
      );
    case 'permission':
      return <PermissionPrompt item={item} threadId={threadId} actionable={actionable} />;
    case 'binary_consent':
      return <BinaryConsentPrompt item={item} threadId={threadId} actionable={actionable} />;
    case 'runtime_consent':
      return (
        <RuntimeConsentPrompt
          item={actionable || item.resolved !== null ? item : { ...item, resolved: 'closed' }}
          threadId={threadId}
        />
      );
    case 'project_trust':
      return (
        <ProjectTrustPrompt
          item={actionable || item.decision !== null ? item : { ...item, decision: 'closed' }}
          threadId={threadId}
        />
      );
    case 'pi_bridge':
      return (
        <PiBridgeConsentPrompt
          item={actionable || item.decision !== null ? item : { ...item, decision: 'closed' }}
          threadId={threadId}
        />
      );
    case 'notice':
      return (
        <ThreadNotice
          item={item}
          agentName={agentDisplayName(agent.name)}
          showRetry={showRetry}
          onRetry={onRetry}
          showRestore={showRestore}
          onRestore={onRestore}
          authOffer={authOffer}
          onAuthAction={onAuthAction}
          runningAuthAction={runningAuthAction}
        />
      );
    case 'agent_notice':
      return <AgentNoticeCard item={item} />;
  }
}

function AgentNoticeCard({
  item,
}: {
  item: Extract<RenderedItem, { kind: 'agent_notice' }>;
}): ReactNode {
  const { t } = useLingui();
  return (
    <div
      role="note"
      className="rounded-md border border-warning/40 px-2 py-1.5 text-xs"
      data-testid="agent-thread-agent-notice"
    >
      <p className="flex items-center gap-1.5 font-medium text-warning">
        <TriangleAlert aria-hidden="true" className="size-3.5 shrink-0" />
        {t`Warning`}
      </p>
      <div className="mt-1 wrap-break-word text-foreground">
        <AgentMarkdown text={item.text} />
      </div>
    </div>
  );
}

function ThoughtBlock({
  item,
  streaming,
  span,
}: {
  item: Extract<RenderedItem, { kind: 'message' }>;
  streaming: boolean;
  span: ItemSpan | undefined;
}): ReactNode {
  const { t, i18n } = useLingui();
  const endedAt = span?.endedAt ?? null;
  const duration =
    span === undefined || endedAt === null
      ? null
      : formatSpanDuration(endedAt - span.startedAt, i18n.locale);
  const label =
    duration === null ? (
      t`Thinking`
    ) : (
      <Trans>
        Thought for <span className="normal-case">{duration}</span>
      </Trans>
    );
  const [open, setOpen] = useState(false);
  return (
    <div data-testid="agent-thread-thought">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="h-auto w-full justify-start gap-1 px-0 py-0.5 text-[10px] text-muted-foreground uppercase tracking-wide hover:bg-transparent"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        data-testid="agent-thread-thought-toggle"
      >
        {open ? (
          <ChevronDown className="size-3" aria-hidden="true" />
        ) : (
          <ChevronRight className="size-3" aria-hidden="true" />
        )}
        <span>{label}</span>
        {open ? null : (
          <span className="min-w-0 flex-1 truncate text-left font-normal text-xs normal-case italic tracking-normal">
            {thoughtPreview(item.text, streaming)}
          </span>
        )}
      </Button>
      {open ? (
        <div className="px-1 text-muted-foreground text-xs italic **:not-[.katex,.katex_*]:font-normal! **:not-[.katex,.katex_*]:text-xs!">
          <AgentMarkdown text={item.text} />
        </div>
      ) : null}
    </div>
  );
}

function SignInOutput({ output }: { output?: string[] }): ReactNode {
  const { t } = useLingui();
  const parsed = output === undefined || output.length === 0 ? null : parseSignInOutput(output);
  if (
    parsed === null ||
    (parsed.code === undefined && parsed.url === undefined && parsed.lines.length === 0)
  ) {
    return null;
  }
  const { code, url, lines } = parsed;

  return (
    <div
      className="mt-1 flex flex-col items-center gap-1.5"
      data-testid="agent-thread-sign-in-output"
    >
      {code !== undefined ? (
        <CopyContent
          text={code}
          label={t`Copy the code ${code}`}
          className="h-auto py-1.5 font-mono text-base tracking-[0.2em]"
        >
          {code}
        </CopyContent>
      ) : null}
      {url !== undefined ? (
        <a
          href={url}
          target="_blank"
          rel="noreferrer"
          className="text-muted-foreground text-xs underline underline-offset-2 hover:text-foreground"
          onClick={(e) => dispatchExternalLinkClick(e, url)}
          onAuxClick={(e) => dispatchExternalLinkClick(e, url)}
          data-testid="agent-thread-sign-in-url"
        >
          {shortenUrl(url)}
        </a>
      ) : null}
      {lines.length > 0 ? (
        <p className="select-text text-muted-foreground text-xs">{lines.join(' ')}</p>
      ) : null}
    </div>
  );
}

function ThreadAuthPrompt({
  failure,
  offer,
  agent,
  agentName,
  signingIn,
  signInOutput,
  showRetry,
  onRetry,
  onAuthenticate,
  onAuthAction,
  runningAuthAction,
}: {
  failure: ThreadFailureDetail;
  offer: ThreadAuthOffer;
  agent: ThreadInfo['agent'];
  agentName: string;
  signingIn: boolean;
  signInOutput?: string[];
  showRetry: boolean;
  onRetry: () => void;
  onAuthenticate: (methodId: string) => Promise<void>;
  onAuthAction: (kind: ThreadAuthActionKind) => void;
  runningAuthAction: ThreadAuthActionKind | null;
}): ReactNode {
  const { t } = useLingui();
  const [showDetail, setShowDetail] = useState(false);
  const [authPending, setAuthPending] = useState<string | null>(null);
  const guidanceId = useId();
  const authMethods = failure.authMethods ?? [];
  const signInMethods = clickableAuthMethods(authMethods);
  const manualMethods = manualAuthMethods(authMethods);
  const agentMessage = failure.agentMessage ?? '';
  const machineDetail = failure.machineDetail ?? '';
  const framedRetry =
    showRetry &&
    machineDetail === '' &&
    !signingIn &&
    (signInMethods.length > 0 || manualMethods.length > 0);
  const signIn = (methodId: string): void => {
    setAuthPending(methodId);
    void onAuthenticate(methodId)
      .catch((err: unknown) => {
        if (isAgentExitedError(err)) return;
        toast.show({ title: t`Sign-in failed: ${describeFailure(err, agentName)}`, tone: 'error' });
      })
      .finally(() => setAuthPending(null));
  };
  return (
    <div
      className="mx-auto flex w-full max-w-72 flex-col items-center gap-4 px-2 py-6 text-center"
      data-testid="agent-thread-notice"
    >
      <RegisteredAgentIcon agentId={agent.id} iconUrl={agent.iconUrl} className="size-12" />
      <div className="sr-only" role="status" aria-live="polite">
        {signingIn ? t`Signing in to ${agentName}` : ''}
      </div>
      <div className="flex flex-col gap-1">
        {signingIn ? (
          <>
            <p className="shimmer font-medium text-sm">{t`Signing in to ${agentName}…`}</p>
            <SignInOutput output={signInOutput} />
          </>
        ) : (
          <>
            <p className="font-medium text-foreground text-sm">{offer.headline}</p>
            {agentMessage !== '' ? (
              <p className="text-muted-foreground text-1sm">{agentMessage}</p>
            ) : null}
          </>
        )}
      </div>
      {!signingIn && signInMethods.length > 0 ? (
        <div className="flex w-full flex-col gap-1.5">
          {signInMethods.map((method, index) => (
            <Button
              key={method.id}
              type="button"
              size="sm"
              variant={index === 0 ? 'default' : 'outline-mono'}
              className="w-full"
              disabled={authPending !== null}
              onClick={() => signIn(method.id)}
              data-testid="agent-thread-auth-method"
              data-auth-method-id={method.id}
            >
              {authPending === method.id ? (
                <Spinner className="size-3.5" aria-hidden="true" />
              ) : null}
              {signInMethods.length === 1 ? t`Sign in with ${method.name}` : method.name}
            </Button>
          ))}
        </div>
      ) : null}
      {!signingIn && signInMethods.length === 0 && offer.kind === 'terminal-sign-in' ? (
        <>
          <ThreadAuthOfferButton
            offer={offer}
            describedBy={offer.guidance !== undefined ? guidanceId : undefined}
            runningAuthAction={runningAuthAction}
            onAction={onAuthAction}
          />
          {offer.guidance !== undefined ? (
            <p id={guidanceId} className="select-text text-muted-foreground text-xs wrap-anywhere">
              {offer.guidance}
            </p>
          ) : null}
        </>
      ) : null}
      {!signingIn && manualMethods.length > 0 ? (
        <ul className="flex flex-col gap-1 text-muted-foreground text-xs">
          {manualMethods.map((method) => (
            <li key={method.id} data-testid="agent-thread-auth-manual">
              {method.description !== undefined && method.description !== ''
                ? `${method.name} — ${method.description}`
                : method.name}
            </li>
          ))}
        </ul>
      ) : null}
      {showRetry || machineDetail !== '' ? (
        <div className={cn('flex items-center', framedRetry ? 'gap-1.5' : 'gap-3')}>
          {framedRetry ? (
            <span className="text-muted-foreground text-xs">{t`Already signed in?`}</span>
          ) : null}
          {showRetry ? (
            <Button
              type="button"
              variant="link-muted"
              size="xs"
              className="h-auto p-0"
              disabled={runningAuthAction !== null}
              onClick={onRetry}
              data-testid="agent-thread-retry"
            >
              {runningAuthAction === 'retry' ? (
                <>
                  <Spinner className="size-3" aria-hidden="true" />
                  <span>{t`Retrying…`}</span>
                </>
              ) : (
                t`Try again`
              )}
            </Button>
          ) : null}
          {machineDetail !== '' ? (
            <Button
              type="button"
              variant="link-muted"
              size="xs"
              className="h-auto p-0"
              onClick={() => setShowDetail((open) => !open)}
              aria-expanded={showDetail}
              data-testid="agent-thread-notice-details-toggle"
            >
              {showDetail ? t`Hide details` : t`Show details`}
            </Button>
          ) : null}
        </div>
      ) : null}
      {showDetail && machineDetail !== '' ? (
        <pre
          className="w-full overflow-x-auto whitespace-pre-wrap rounded-md bg-muted/50 p-2 text-left font-mono text-[10px] text-muted-foreground"
          data-testid="agent-thread-notice-details"
        >
          {machineDetail}
        </pre>
      ) : null}
    </div>
  );
}

function RetryFailedNotice({
  agentName,
  detail,
}: {
  agentName: string;
  detail: string;
}): ReactNode {
  const { t } = useLingui();
  const [showDetail, setShowDetail] = useState(false);
  return (
    <div
      className="flex flex-col gap-1 border-destructive/30 border-t bg-destructive/5 px-3 py-1.5 text-destructive text-xs"
      data-testid="agent-thread-retry-failed"
    >
      <div className="flex items-center gap-2">
        <span className="flex-1" role="alert" data-testid="agent-thread-retry-failed-headline">
          {t`Couldn't restart ${agentName}.`}
        </span>
        {detail !== '' ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-auto shrink-0 p-0 text-[11px] underline hover:bg-transparent"
            onClick={() => setShowDetail((open) => !open)}
            aria-expanded={showDetail}
            data-testid="agent-thread-retry-failed-details-toggle"
          >
            {showDetail ? t`Hide details` : t`Show details`}
          </Button>
        ) : null}
      </div>
      {showDetail && detail !== '' ? (
        <pre
          className="overflow-x-auto whitespace-pre-wrap font-mono text-[10px] opacity-70"
          data-testid="agent-thread-retry-failed-details"
        >
          {detail}
        </pre>
      ) : null}
    </div>
  );
}

function ThreadNotice({
  item,
  agentName,
  showRetry,
  onRetry,
  showRestore,
  onRestore,
  authOffer,
  onAuthAction,
  runningAuthAction,
}: {
  item: Extract<RenderedItem, { kind: 'notice' }>;
  agentName: string;
  showRetry: boolean;
  onRetry: () => void;
  showRestore: boolean;
  onRestore: () => void;
  authOffer: ThreadAuthOfferWithoutSignIn;
  onAuthAction: (kind: ThreadAuthActionKind) => void;
  runningAuthAction: ThreadAuthActionKind | null;
}): ReactNode {
  const { t } = useLingui();
  const [showDetail, setShowDetail] = useState(false);
  const failure = item.failure;
  const failureHeadline = (detail: ThreadFailureDetail): string => {
    switch (detail.reason) {
      case 'auth-required':
        return authOffer.headline;
      case 'connect':
        return threadInstallFailureHeadline(detail, agentName) ?? t`${agentName} couldn't start.`;
      case 'session-setup':
        return t`${agentName} couldn't start a conversation.`;
      case 'prompt':
        return item.agentExited === true
          ? t`${agentName} stopped unexpectedly.`
          : t`Your message didn't reach ${agentName}.`;
      case 'exited':
        return t`${agentName} stopped unexpectedly.`;
      default:
        detail satisfies never;
        return t`${agentName} couldn't start.`;
    }
  };
  const headline = failure === null ? null : failureHeadline(failure);
  const explanation = sessionSetupExplanation(failure);
  const rootCauseLine =
    explanation === null && failure?.machineDetail !== undefined && failure.machineDetail !== ''
      ? extractRootCauseLine(
          failure.reason === 'exited'
            ? exitStderrWindow(failure.machineDetail)
            : failure.machineDetail,
        )
      : null;
  return (
    <div
      className={cn(
        'rounded-md border px-2 py-1.5 text-xs',
        item.tone === 'error'
          ? 'border-destructive/30 bg-destructive/5 text-destructive'
          : 'border-warning/30 bg-warning/5 text-warning',
      )}
      data-testid="agent-thread-notice"
      data-notice-attempts={item.attempts}
    >
      {failure === null ? (
        item.text
      ) : (
        <>
          <p>
            {headline}
            {item.attempts > 1 ? (
              <span className="ml-1.5 opacity-70" data-testid="agent-thread-notice-attempts">
                {t`(${plural(item.attempts, { one: '# attempt', other: '# attempts' })})`}
              </span>
            ) : null}
          </p>
          {explanation !== null ? (
            <p className="mt-1 opacity-80">{explanation}</p>
          ) : failure.agentMessage !== undefined && failure.agentMessage !== '' ? (
            <p className="mt-1 opacity-80">{failure.agentMessage}</p>
          ) : null}
          {failure.reason === 'exited' && failure.exit !== undefined ? (
            <p className="mt-1 opacity-80" data-testid="agent-thread-notice-exit-summary">
              {exitSummary(failure.exit)}
            </p>
          ) : null}
          {rootCauseLine !== null ? (
            <p
              className="mt-1 overflow-x-auto whitespace-pre-wrap break-all font-mono text-[11px]"
              data-testid="agent-thread-notice-root-cause"
            >
              {rootCauseLine}
            </p>
          ) : null}
          {failure.machineDetail !== undefined && failure.machineDetail !== '' ? (
            <>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="mt-1 h-auto p-0 text-[11px] underline hover:bg-transparent"
                onClick={() => setShowDetail((open) => !open)}
                aria-expanded={showDetail}
                data-testid="agent-thread-notice-details-toggle"
              >
                {showDetail ? t`Hide details` : t`Show details`}
              </Button>
              {showDetail ? (
                <pre
                  className="mt-1 overflow-x-auto whitespace-pre-wrap font-mono text-[10px] opacity-70"
                  data-testid="agent-thread-notice-details"
                >
                  {highlightStderr(failure.machineDetail)}
                </pre>
              ) : null}
            </>
          ) : null}
          {(failure.reason === 'auth-required' && !showRetry) ||
          (failure.reason === 'exited' && authOffer.kind === 'new-chat') ? (
            <div className="mt-1.5">
              <ThreadAuthOfferButton
                offer={authOffer}
                runningAuthAction={runningAuthAction}
                onAction={onAuthAction}
              />
            </div>
          ) : null}
          {showRetry ? (
            <div className="mt-1.5">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-6 text-xs"
                disabled={runningAuthAction !== null}
                onClick={onRetry}
                data-testid="agent-thread-retry"
              >
                {runningAuthAction === 'retry' ? (
                  <>
                    <Spinner className="size-3" aria-hidden="true" />
                    <span>{t`Retrying…`}</span>
                  </>
                ) : (
                  t`Try again`
                )}
              </Button>
            </div>
          ) : null}
          {showRestore ? (
            <div className="mt-1.5">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-6 text-xs"
                onClick={onRestore}
                data-testid="agent-thread-restore"
              >
                {t`Edit and resend`}
              </Button>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}

function MessageBubble({
  cloudPageFilenames,
  item,
  streaming,
  span,
  turnCopy,
  agent,
  onResend,
  canSendHere,
  isLatestUserTurn,
}: {
  cloudPageFilenames?: ListedPageFilenames;
  item: Extract<RenderedItem, { kind: 'message' }>;
  streaming?: boolean;
  span?: ItemSpan;
  turnCopy?: AgentTurnCopy;
  agent: ThreadInfo['agent'];
  onResend: (
    text: string,
    target: ResendTarget,
    attachments: readonly AttachmentPart[],
  ) => Promise<boolean>;
  canSendHere: boolean;
  isLatestUserTurn: boolean;
}): ReactNode {
  const [editing, setEditing] = useState(false);
  const [restoreFocus, setRestoreFocus] = useState(false);
  const editSession = useRef(0);
  const openEditor = (): void => {
    editSession.current += 1;
    setEditing(true);
  };
  const closeEditor = (restore: boolean): void => {
    editSession.current += 1;
    setEditing(false);
    setRestoreFocus(restore);
  };
  if (item.role === 'thought') {
    return <ThoughtBlock item={item} streaming={streaming === true} span={span} />;
  }
  if (item.role !== 'user') {
    return (
      <div
        className="group/agent-reply w-full wrap-break-word text-sm text-foreground"
        data-testid="agent-thread-agent-message"
      >
        <AgentMarkdown text={item.text} cloudPageFilenames={cloudPageFilenames} />
        {turnCopy === undefined ? null : <AgentReplyActions {...turnCopy} />}
      </div>
    );
  }
  const attachments = item.attachments;
  return (
    <div
      className={cn(
        'group/user-message my-3 ml-auto flex flex-col',
        editing ? 'w-full' : 'max-w-[85%]',
      )}
    >
      <div
        className={cn(
          'wrap-break-word rounded-2xl rounded-br-xs bg-muted text-sm text-foreground',
          editing ? 'p-2' : 'px-3 py-1.5',
        )}
        data-testid="agent-thread-user-message"
      >
        {editing ? (
          <UserMessageEditor
            initialText={item.text}
            currentAgent={agent}
            canSendHere={canSendHere}
            onCancel={() => closeEditor(true)}
            onSend={async (text, target, chips) => {
              const session = editSession.current;
              if (!(await onResend(text, target, [...(attachments ?? []), ...chips]))) return;
              if (editSession.current !== session) return;
              closeEditor(target.kind === 'this-thread');
            }}
          />
        ) : (
          <>
            <AgentMarkdown text={item.text} mentionLinks={fileMentionLinks(attachments ?? [])} />
            {attachments !== undefined && attachments.length > 0 ? (
              <UserMessageAttachments attachments={attachments} />
            ) : null}
          </>
        )}
      </div>
      {editing ? null : (
        <UserMessageActions
          text={item.text}
          sentAt={item.sentAt}
          alwaysVisible={isLatestUserTurn}
          restoreFocus={restoreFocus}
          onEdit={openEditor}
        />
      )}
    </div>
  );
}

function OpenFileChip({
  file,
  onRemove,
}: {
  file: BrainFileAttachment;
  onRemove: () => void;
}): ReactNode {
  const { t } = useLingui();
  const page = isOpenPage(file);
  const Icon = page ? FileText : FileIcon;
  const name = file.name;
  return (
    <div className="flex px-3 pt-2" data-testid="agent-thread-open-file">
      <span
        className="inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-md border border-input bg-muted py-0.5 ps-2 pe-0.5 text-xs"
        title={file.path}
      >
        <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="min-w-0 truncate font-medium">{name}</span>
        <span className="shrink-0 text-muted-foreground">
          {page ? t`Current page` : t`Current file`}
        </span>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          onClick={onRemove}
          aria-label={t`Don't send ${name}`}
          className="size-5 rounded-sm p-0"
          data-testid="agent-thread-open-file-remove"
        >
          <X className="size-3" aria-hidden="true" />
        </Button>
      </span>
    </div>
  );
}

function ImagePreviewDialog({
  preview,
  onOpenChange,
}: {
  preview: ImagePreview | null;
  onOpenChange: (open: boolean) => void;
}): ReactNode {
  const { t } = useLingui();
  const [shown, setShown] = useState(preview);
  if (preview !== null && preview !== shown) setShown(preview);
  return (
    <Dialog open={preview !== null} onOpenChange={onOpenChange}>
      {shown === null ? null : (
        <DialogContent
          className="flex [--ok-dialog-max-height:min(90dvh,900px)] items-center justify-center bg-background p-2 sm:max-w-[min(90vw,1000px)]"
          data-testid="agent-thread-image-preview"
        >
          <DialogTitle className="sr-only">
            {shown.name === '' ? t`Image preview` : shown.name}
          </DialogTitle>
          <img
            src={shown.src}
            alt={shown.name}
            className="max-h-[min(85dvh,850px)] max-w-full rounded object-contain"
            draggable={false}
          />
        </DialogContent>
      )}
    </Dialog>
  );
}

const attachmentKeys = new WeakMap<object, string>();
let attachmentKeyCounter = 0;
function keyForAttachment(attachment: AttachmentPart): string {
  const existing = attachmentKeys.get(attachment);
  if (existing !== undefined) return existing;
  attachmentKeyCounter += 1;
  const key = `att-${attachmentKeyCounter}`;
  attachmentKeys.set(attachment, key);
  return key;
}

function UserMessageAttachments({
  attachments,
}: {
  attachments: readonly AttachmentPart[];
}): ReactNode {
  const { t } = useLingui();
  const openPreview = use(ImagePreviewContext);
  const documentIndex = useOptionalPageList()?.documentIndex ?? null;
  return (
    <div
      className="mt-1.5 flex flex-wrap justify-end gap-1.5"
      data-testid="agent-thread-user-message-attachments"
    >
      {attachments.map((attachment) => {
        const key = keyForAttachment(attachment);
        if (attachment.kind === 'image') {
          const src = `data:${attachment.mimeType};base64,${attachment.data}`;
          return (
            <Button
              key={key}
              type="button"
              variant="ghost"
              onClick={() => openPreview?.({ src, name: attachment.name })}
              disabled={openPreview === null}
              className="inline-flex size-10 items-center justify-center overflow-hidden rounded-md border border-input bg-background p-0 hover:bg-background focus-visible:ring-2"
              title={attachment.name}
              aria-label={attachment.name}
              data-attachment-kind="image"
            >
              <img
                src={src}
                alt={attachment.name}
                className="h-full w-full object-cover"
                draggable={false}
              />
            </Button>
          );
        }
        if (isPassageAttachment(attachment)) {
          return (
            <PassageCard
              key={key}
              passage={attachment}
              placement="message"
              testId="agent-thread-user-message-passage"
            />
          );
        }
        if (attachment.kind === 'blob') {
          return (
            <span
              key={key}
              className="composer-mention-chip"
              title={attachment.name}
              data-attachment-kind="blob"
            >
              <span className="composer-mention-label">{attachment.name}</span>
            </span>
          );
        }
        const label =
          attachment.kind === 'project-file' && attachment.open === true
            ? `${attachment.name || attachment.path} · ${isOpenPage(attachment) ? t`Current page` : t`Current file`}`
            : `@${attachment.name || attachment.path}`;
        const path =
          (attachment.kind === 'file' || attachment.kind === 'project-file') &&
          attachment.path !== ''
            ? DocumentPathSchema.parse(attachment.path)
            : null;
        const documentPath = path === null ? undefined : documentIndex?.listedPath(path);
        if (path !== null && documentPath !== undefined) {
          return (
            <a
              key={key}
              href={routeHref(hashFromDocPath(path))}
              className="composer-mention-chip text-primary! underline decoration-primary/40 underline-offset-2 hover:decoration-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              title={t`Open ${documentPath}`}
              data-attachment-kind={attachment.kind}
            >
              <span className="composer-mention-label">{label}</span>
            </a>
          );
        }
        return (
          <span
            key={key}
            className="composer-mention-chip"
            title={attachment.path}
            data-attachment-kind={attachment.kind}
          >
            <span className="composer-mention-label">{label}</span>
          </span>
        );
      })}
    </div>
  );
}

const TOOL_MARKDOWN_CLASS =
  '[&_pre]:text-[11px]! [&_code]:text-[11px]! [&_[data-streamdown=code-block-body]]:p-2! [&_[data-streamdown=code-block-body]]:max-h-none!';

interface ToolTooltipText {
  purpose: string | null;
  id: string;
}

function toolTooltipText(
  call: Pick<RenderedToolCall, 'title' | 'toolKind' | 'rawInput' | 'identity'>,
  labelText: string,
): ToolTooltipText | null {
  const purpose = describeToolPurpose(call);
  if (purpose === null && call.title === labelText) return null;
  return { purpose, id: call.title };
}

function toolTitleText(text: ToolTooltipText | null): string | undefined {
  if (text === null) return undefined;
  return text.purpose === null ? text.id : `${text.purpose}\n${text.id}`;
}

function ToolTooltipContent({ text }: { text: ToolTooltipText }): ReactNode {
  return (
    <TooltipContent
      side="top"
      align="start"
      sideOffset={6}
      arrow={false}
      className="max-w-72 flex-col items-start border border-border bg-popover text-popover-foreground shadow-md"
      data-testid="agent-thread-tool-tooltip"
    >
      {text.purpose !== null ? <span className="font-medium">{text.purpose}</span> : null}
      <span
        className="line-clamp-3 font-mono text-[10px] text-muted-foreground wrap-anywhere"
        dir="ltr"
      >
        {text.id}
      </span>
    </TooltipContent>
  );
}

function ToolOutputBlock({ text, mode }: { text: string; mode: ToolOutputMode }): ReactNode {
  const body = stripWrappingFence(text);
  const json = prettyJson(body);
  if (json !== null) {
    return (
      <div data-testid="agent-thread-tool-json">
        <AgentMarkdown text={jsonMarkdown(json)} className={TOOL_MARKDOWN_CLASS} untrusted />
      </div>
    );
  }
  if (mode === 'markdown' || (mode === 'auto' && looksLikeMarkdown(body))) {
    return (
      <div className="rounded bg-muted/50 px-2 py-1" data-testid="agent-thread-tool-markdown">
        <AgentMarkdown text={body} className={TOOL_MARKDOWN_CLASS} untrusted />
      </div>
    );
  }
  return (
    <pre className="overflow-x-auto whitespace-pre-wrap break-words rounded bg-muted/50 px-2 py-1 font-mono text-[11px]">
      {body}
    </pre>
  );
}

function CappedToolBody({ children }: { children: ReactNode }): ReactNode {
  const { t } = useLingui();
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [overflowing, setOverflowing] = useState(false);
  const [showAll, setShowAll] = useState(false);
  useEffect(() => {
    if (showAll) return;
    const body = bodyRef.current;
    const content = contentRef.current;
    if (body === null || content === null) return;
    const measure = (): void => setOverflowing(body.scrollHeight > body.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(content);
    return () => observer.disconnect();
  }, [showAll]);
  const capped = !showAll && overflowing;
  return (
    <>
      <div
        ref={bodyRef}
        className={cn(
          !showAll && 'max-h-80 overflow-y-auto subtle-scrollbar',
          capped && 'scroll-fade-mask-bottom',
        )}
        data-testid="agent-thread-tool-body"
        data-capped={capped ? 'true' : undefined}
      >
        <div ref={contentRef} className="flex flex-col gap-1.5">
          {children}
        </div>
      </div>
      {overflowing ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-auto self-start px-1 py-0.5 text-[10px] text-muted-foreground uppercase tracking-wide hover:bg-transparent"
          onClick={() => setShowAll((value) => !value)}
          aria-expanded={showAll}
          data-testid="agent-thread-tool-show-all"
        >
          {showAll ? t`Show less` : t`Show all`}
        </Button>
      ) : null}
    </>
  );
}

function formatRawInput(rawInput: unknown): string | null {
  if (rawInput === undefined || rawInput === null) return null;
  if (
    typeof rawInput === 'object' &&
    !Array.isArray(rawInput) &&
    Object.keys(rawInput).length === 0
  ) {
    return null;
  }
  let text: string | undefined;
  try {
    text = JSON.stringify(rawInput, null, 2);
  } catch {
    return null;
  }
  if (text === undefined) return null;
  return text.length > 8_000 ? `${text.slice(0, 8_000)}…` : text;
}

function stripWrappingFence(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith('```')) return text;
  const lines = trimmed.split('\n');
  if (lines.length < 2 || lines[lines.length - 1]?.trim() !== '```') return text;
  return lines.slice(1, -1).join('\n');
}

function ToolCallGroupRow({
  calls,
  onExpand,
}: {
  calls: readonly RenderedToolCall[];
  onExpand: () => void;
}): ReactNode {
  const { t } = useLingui();
  const head = calls[0];
  if (head === undefined) return null;
  const Icon = TOOL_ICONS[describeToolCall(head).glyph];
  const label = toolRunLabel(head);
  const details = calls
    .map((call) => {
      const path = call.locations[0]?.path ?? call.diffs[0]?.path;
      return path !== undefined ? (path.split('/').pop() ?? path) : describeToolCall(call).preview;
    })
    .filter((detail): detail is string => detail !== undefined && detail !== '');
  const shown = [...new Set(details)].slice(0, 2);
  const rest = details.length - shown.length;
  const summary =
    shown.length === 0 ? '' : rest > 0 ? t`${shown.join(', ')} +${rest} more` : shown.join(', ');
  const tooltip = toolTooltipText(head, label);
  const button = (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className="h-auto w-full justify-start gap-1.5 rounded-md px-2 py-1.5 font-normal"
      onClick={onExpand}
      aria-expanded={false}
      data-testid="agent-thread-tool-group-expand"
    >
      <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span className="min-w-0 truncate" data-testid="agent-thread-tool-group-label">
        {t`${calls.length} × ${label}`}
      </span>
      {summary === '' ? null : (
        <span className="min-w-0 flex-1 truncate text-left text-muted-foreground/70">
          {summary}
        </span>
      )}
      <span className="ml-auto flex shrink-0 items-center gap-1.5">
        {head.status === 'failed' ? (
          <ToolStatusIndicator status="failed" completedLive={false} checkVisible={false} />
        ) : null}
        <ChevronRight className="size-3 shrink-0 text-muted-foreground" aria-hidden />
      </span>
    </Button>
  );
  return (
    <div className="text-xs" data-testid="agent-thread-tool-group">
      {tooltip === null ? (
        button
      ) : (
        <Tooltip>
          <TooltipTrigger render={button} />
          <ToolTooltipContent text={tooltip} />
        </Tooltip>
      )}
    </div>
  );
}

function ToolCallCard({
  call,
  terminals,
  permission,
  span,
  inToolRun,
  takeFocus,
  onFocusTaken,
}: {
  call: RenderedToolCall;
  terminals: Record<string, RenderedTerminal>;
  permission?: RenderedPermission;
  span?: ItemSpan;
  inToolRun: boolean;
  takeFocus: boolean;
  onFocusTaken: () => void;
}): ReactNode {
  const { t, i18n } = useLingui();
  const [chosenOpen, setChosenOpen] = useState<boolean | null>(null);
  const open = chosenOpen ?? (call.status === 'failed' && !inToolRun);
  const prevStatusRef = useRef(call.status);
  const rowButtonRef = useRef<HTMLButtonElement>(null);
  const focusedInBodyRef = useRef<Element | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const [completedLive, setCompletedLive] = useState(false);
  const [checkVisible, setCheckVisible] = useState(false);
  useEffect(() => {
    const card = cardRef.current;
    if (card === null) return;
    const noteFocus = (event: FocusEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      focusedInBodyRef.current =
        target !== null && rowButtonRef.current?.contains(target) !== true ? target : null;
    };
    const noteLeave = (event: FocusEvent) => {
      const next = event.relatedTarget;
      if (next instanceof Node && card.contains(next)) return;
      if (next !== null) {
        focusedInBodyRef.current = null;
        return;
      }
      const left = event.target;
      queueMicrotask(() => {
        if (left instanceof Element && left.isConnected && focusedInBodyRef.current === left)
          focusedInBodyRef.current = null;
      });
    };
    card.addEventListener('focusin', noteFocus);
    card.addEventListener('focusout', noteLeave);
    return () => {
      card.removeEventListener('focusin', noteFocus);
      card.removeEventListener('focusout', noteLeave);
    };
  }, []);
  useLayoutEffect(() => {
    if (open) return;
    const focused = focusedInBodyRef.current;
    focusedInBodyRef.current = null;
    if (focused === null || focused.isConnected) return;
    if (document.activeElement === null || document.activeElement === document.body) {
      rowButtonRef.current?.focus();
    }
  }, [open]);
  useEffect(() => {
    const prev = prevStatusRef.current;
    prevStatusRef.current = call.status;
    if (prev === call.status) return;
    if (prev !== 'completed' && call.status === 'completed') {
      setCompletedLive(true);
      setCheckVisible(true);
      const timer = setTimeout(() => setCheckVisible(false), COMPLETION_CHECK_MS);
      return () => clearTimeout(timer);
    }
  }, [call.status]);
  const reportFocusTaken = useEffectEvent(onFocusTaken);
  useEffect(() => {
    if (!takeFocus) return;
    (rowButtonRef.current ?? cardRef.current)?.focus();
    reportFocusTaken();
  }, [takeFocus]);
  const toggleOpen = (): void => {
    setChosenOpen(!open);
  };
  const display = describeToolCall(call);
  const Icon = TOOL_ICONS[display.glyph];
  const callTerminals = call.terminalIds
    .map((id) => terminals[id])
    .filter((terminal): terminal is RenderedTerminal => terminal !== undefined);
  const rawInput = formatRawInput(call.rawInput);
  const failureText = call.status === 'failed' ? call.content.join('\n').trim() : '';
  const failureHint = toolFailureHint(call, permission);
  const hasBody =
    call.diffs.length > 0 ||
    call.content.length > 0 ||
    call.locations.length > 0 ||
    callTerminals.length > 0 ||
    rawInput !== null ||
    failureHint !== null;
  const expanded = open && hasBody;
  const outputMode = toolOutputMode(call);
  const tooltip = toolTooltipText(call, display.text);
  const row = (
    <>
      <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      <bdi
        translate={display.verbatim ? 'no' : undefined}
        className="min-w-0 truncate"
        data-testid="agent-thread-tool-title"
      >
        {display.text}
      </bdi>
      {display.preview === undefined ? null : (
        <bdi
          translate="no"
          className="min-w-0 flex-1 truncate text-muted-foreground/70"
          data-testid="agent-thread-tool-preview"
        >
          {display.preview}
        </bdi>
      )}
      <span className="ml-auto flex shrink-0 items-center gap-1.5">
        {span === undefined ||
        span.endedAt === null ||
        isUnfinishedToolStatus(call.status) ? null : (
          <span
            className="text-muted-foreground tabular-nums"
            data-testid="agent-thread-tool-duration"
          >
            {formatSpanDuration(span.endedAt - span.startedAt, i18n.locale)}
          </span>
        )}
        <PermissionRefusalMark permission={permission} status={call.status} />
        <ToolStatusIndicator
          status={call.status}
          completedLive={completedLive}
          checkVisible={checkVisible}
        />
      </span>
    </>
  );
  const rowButton = (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className="h-auto w-full justify-start gap-1.5 rounded-md px-2 py-1.5 font-normal"
      onClick={toggleOpen}
      aria-expanded={open}
      ref={rowButtonRef}
    >
      {row}
    </Button>
  );
  return (
    <div
      className={cn('text-xs', expanded && 'rounded-md border border-border/60')}
      data-tool-call=""
      data-testid="agent-thread-tool-call"
      ref={cardRef}
      tabIndex={hasBody ? undefined : -1}
    >
      {hasBody ? (
        tooltip === null ? (
          rowButton
        ) : (
          <Tooltip>
            <TooltipTrigger render={rowButton} />
            <ToolTooltipContent text={tooltip} />
          </Tooltip>
        )
      ) : (
        <div
          className="flex w-full items-center gap-1.5 px-2 py-1.5"
          title={toolTitleText(tooltip)}
        >
          {row}
        </div>
      )}
      {expanded ? (
        <div className="flex flex-col gap-1.5 border-border/60 border-t px-2 py-1.5">
          <CappedToolBody>
            {call.diffs.map((diff, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: diffs are positional within a card
              <InlineDiff key={index} diff={diff} />
            ))}
            {callTerminals.map((terminal) => (
              <TerminalBlock
                key={terminal.terminalId}
                terminal={terminal}
                stopped={call.status === 'stopped'}
              />
            ))}
            {call.content.map((text, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: content blocks are positional
              <ToolOutputBlock key={index} text={text} mode={outputMode} />
            ))}
            {failureHint !== null || failureText !== '' ? (
              <div className="flex items-center gap-2" data-testid="agent-thread-tool-failure-help">
                <span className="flex-1 text-muted-foreground">{failureHint}</span>
                {failureText !== '' ? (
                  <CopyButton text={failureText} label={t`Copy error`} />
                ) : null}
              </div>
            ) : null}
            {rawInput !== null ? <RawInputBlock text={rawInput} /> : null}
            {call.locations.length > 0 ? (
              <div className="flex flex-wrap gap-1 text-muted-foreground">
                {call.locations.map((loc, index) => (
                  <span
                    // biome-ignore lint/suspicious/noArrayIndexKey: locations are positional
                    key={index}
                    className="rounded bg-muted/50 px-1 py-0.5 font-mono text-[11px]"
                  >
                    {loc.path}
                    {loc.line !== undefined ? <span>{`:${loc.line}`}</span> : ''}
                  </span>
                ))}
              </div>
            ) : null}
          </CappedToolBody>
        </div>
      ) : null}
    </div>
  );
}

const OUTCOME_SYNONYM_NAMES = new Set([
  'accept',
  'allow',
  'approve',
  'decline',
  'deny',
  'no',
  'ok',
  'reject',
  'yes',
]);

function informativeOptionName(name: string | null): string | null {
  if (name === null) return null;
  const normalized = name.trim().toLocaleLowerCase();
  return normalized === '' || OUTCOME_SYNONYM_NAMES.has(normalized) ? null : name;
}

function usePermissionOutcomeLabel(): (outcome: PermissionOutcome) => string | null {
  const { t } = useLingui();
  return (outcome) => {
    if (outcome === null) return null;
    if (outcome.kind === 'dismissed') return t`Not answered`;
    const optionName = informativeOptionName(outcome.optionName);
    if (outcome.kind === 'approved') {
      if (outcome.auto) return t`Auto-approved`;
      return optionName !== null ? t`Approved — ${optionName}` : t`Approved`;
    }
    if (outcome.auto) return t`Auto-denied`;
    return optionName !== null ? t`Denied — ${optionName}` : t`Denied`;
  };
}

function PermissionRefusalMark({
  permission,
  status,
}: {
  permission?: RenderedPermission;
  status: RenderedToolCall['status'];
}): ReactNode {
  const outcomeLabel = usePermissionOutcomeLabel();
  if (permission === undefined || !permission.mergedIntoToolCall) return null;
  const outcome = resolvePermissionOutcome(permission);
  if (outcome === null || outcome.kind === 'approved') return null;
  if (status === 'failed') return null;
  return (
    <span className="shrink-0 text-muted-foreground" data-testid="agent-thread-tool-permission">
      {outcomeLabel(outcome)}
    </span>
  );
}

function ToolStatusIndicator({
  status,
  completedLive,
  checkVisible,
}: {
  status: RenderedToolCall['status'];
  completedLive: boolean;
  checkVisible: boolean;
}): ReactNode {
  const { t } = useLingui();
  const labels: Record<RenderedToolCall['status'], string> = {
    pending: t`pending`,
    in_progress: t`running`,
    completed: t`done`,
    failed: t`failed`,
    stopped: t`stopped`,
  };
  const label = labels[status];
  return (
    <span className="flex shrink-0 items-center">
      <span className="sr-only">{label}</span>
      <ToolStatusMark
        status={status}
        label={label}
        completedLive={completedLive}
        checkVisible={checkVisible}
      />
    </span>
  );
}

function ToolStatusMark({
  status,
  label,
  completedLive,
  checkVisible,
}: {
  status: RenderedToolCall['status'];
  label: string;
  completedLive: boolean;
  checkVisible: boolean;
}): ReactNode {
  switch (status) {
    case 'failed':
      return (
        <Badge
          variant="destructive"
          className="px-1.5 py-0 text-[10px]"
          aria-hidden="true"
          data-testid="agent-thread-tool-failed"
        >
          {label}
        </Badge>
      );
    case 'stopped':
      return (
        <Badge
          variant="gray"
          className="px-1.5 py-0 text-[10px]"
          aria-hidden="true"
          data-testid="agent-thread-tool-stopped"
        >
          {label}
        </Badge>
      );
    case 'pending':
    case 'in_progress':
      return (
        <Spinner
          className="size-3.5 text-muted-foreground"
          aria-hidden="true"
          data-testid="agent-thread-tool-spinner"
        />
      );
    case 'completed':
      return completedLive ? (
        <Check
          className={cn(
            'size-3.5 text-muted-foreground/70 transition-opacity duration-500 motion-reduce:transition-none',
            checkVisible ? 'opacity-100' : 'opacity-0',
          )}
          aria-hidden="true"
          data-testid="agent-thread-tool-check"
        />
      ) : null;
    default: {
      const exhaustive: never = status;
      void exhaustive;
      return null;
    }
  }
}

function InlineDiff({
  diff,
}: {
  diff: { path: string; oldText: string | null; newText: string };
}): ReactNode {
  const { t } = useLingui();
  const rows = computeDiffRows(diff.oldText, diff.newText);
  return (
    <div className="overflow-hidden rounded border border-border/60">
      <div className="bg-muted/50 px-2 py-0.5 font-mono text-[11px] text-muted-foreground">
        {diff.path}
      </div>
      <pre className="overflow-x-auto font-mono text-[11px] leading-snug">
        {rows.map((row, index) =>
          row.type === 'gap' ? (
            <div
              // biome-ignore lint/suspicious/noArrayIndexKey: diff rows are positional
              key={index}
              className="select-none px-2 text-muted-foreground/70"
            >
              {t`⋯ ${row.count} unchanged lines`}
            </div>
          ) : (
            <div
              // biome-ignore lint/suspicious/noArrayIndexKey: diff rows are positional
              key={index}
              className={cn(
                'px-2',
                row.type === 'add' && 'bg-success/10 text-success',
                row.type === 'del' && 'bg-destructive/10 text-destructive',
                row.type === 'ctx' && 'text-muted-foreground',
              )}
            >
              <span aria-hidden="true">
                {row.type === 'add' ? '+ ' : row.type === 'del' ? '- ' : '  '}
              </span>
              {row.text}
            </div>
          ),
        )}
      </pre>
    </div>
  );
}

function TerminalBlock({
  terminal,
  stopped,
}: {
  terminal: RenderedTerminal;
  stopped: boolean;
}): ReactNode {
  const { t } = useLingui();
  const commandLine = [terminal.command, ...terminal.args].join(' ');
  const text = renderTerminalText(terminal.output);
  const exit = terminal.exit;
  const failed = exit !== null && (exit.signal !== null || exit.exitCode !== 0);
  return (
    <div
      className="overflow-hidden rounded border border-border/60"
      data-testid="agent-thread-terminal"
    >
      <div className="flex items-center gap-1.5 bg-muted/50 px-2 py-0.5">
        <TerminalIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="truncate font-mono text-[11px] text-muted-foreground" title={commandLine}>
          {commandLine}
        </span>
        <span className="ml-auto shrink-0">
          {exit === null && stopped ? (
            <span
              className="text-[10px] text-muted-foreground"
              data-testid="agent-thread-terminal-stopped"
            >
              {t`stopped`}
            </span>
          ) : exit === null ? (
            <span className="flex items-center gap-1 text-[10px] text-muted-foreground shimmer">
              <Spinner className="size-3" aria-hidden="true" />
              {t`running`}
            </span>
          ) : (
            <Badge
              variant={failed ? 'destructive' : 'secondary'}
              className="px-1.5 py-0 font-mono text-[10px]"
              data-testid="agent-thread-terminal-exit"
            >
              {exit.signal !== null ? exit.signal : t`exit ${exit.exitCode ?? 0}`}
            </Badge>
          )}
        </span>
      </div>
      {text.trim() !== '' || terminal.truncated ? (
        <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words px-2 py-1 font-mono text-[11px] leading-snug">
          {terminal.truncated ? <span>{`${t`… earlier output trimmed`}\n`}</span> : null}
          <span>{text}</span>
        </pre>
      ) : null}
    </div>
  );
}

function RawInputBlock({ text }: { text: string }): ReactNode {
  const { t } = useLingui();
  const [open, setOpen] = useState(false);
  return (
    <div data-testid="agent-thread-tool-raw-input">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="h-auto w-full justify-start gap-1 px-0 py-0.5 text-[10px] text-muted-foreground uppercase tracking-wide hover:bg-transparent"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
      >
        {open ? (
          <ChevronDown className="size-3" aria-hidden="true" />
        ) : (
          <ChevronRight className="size-3" aria-hidden="true" />
        )}
        <span>{t`Input`}</span>
      </Button>
      {open ? (
        <AgentMarkdown text={jsonMarkdown(text)} className={TOOL_MARKDOWN_CLASS} untrusted />
      ) : null}
    </div>
  );
}

function ShellCommandBlock({ id, command }: { id: string; command: string }): ReactNode {
  const { t } = useLingui();
  const lines = formatShellCommand(command).map((line) => ({
    ...line,
    shown: revealHiddenCharacters(line.text),
  }));
  const concealed = lines.some((line) => line.shown !== line.text);
  return (
    <div className="mb-1.5" data-testid="agent-thread-permission-command">
      <pre
        id={id}
        dir="ltr"
        translate="no"
        // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- keyboard-focusable scroll container — a long command scrolls inside this bounded box, and Safari leaves overflow:auto elements out of the tab order.
        tabIndex={0}
        className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded bg-muted/50 px-2 py-1 text-start font-mono text-[11px] leading-relaxed"
      >
        <code>
          {lines.map((line, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: shell lines are positional
            <Fragment key={index}>
              {index > 0 ? '\n' : null}
              <span className={line.continuation ? 'ps-4' : undefined}>{line.shown}</span>
            </Fragment>
          ))}
        </code>
      </pre>
      {concealed ? (
        <p className="mt-1 text-warning text-xs">
          {t`This command contains hidden characters that can make it look different from what runs. They are shown here as ⟨U+…⟩.`}
        </p>
      ) : null}
    </div>
  );
}

function PermissionPrompt({
  item,
  threadId,
  actionable,
}: {
  item: Extract<RenderedItem, { kind: 'permission' }>;
  threadId: string;
  actionable: boolean;
}): ReactNode {
  const { t } = useLingui();
  const outcomeLabel = usePermissionOutcomeLabel();
  const client = getAgentThreadClient();
  const outcome = resolvePermissionOutcome(item);
  const pending = outcome === null;
  const cardRef = useRef<HTMLDivElement>(null);
  const primaryRef = useRef<HTMLButtonElement>(null);

  const selectOption = (optionId: string): void => {
    client.respondPermission(threadId, item.requestId, { kind: 'selected', optionId });
  };

  const allowOptions = item.options.filter((option) => option.kind.startsWith('allow'));
  const rejectOptions = item.options.filter((option) => option.kind.startsWith('reject'));
  const primaryAllow = allowOptions.find((o) => o.kind === 'allow_once') ?? allowOptions[0];
  const secondaryAllows = allowOptions.filter((option) => option !== primaryAllow);
  const primaryReject = rejectOptions.find((o) => o.kind === 'reject_once') ?? rejectOptions[0];
  const denyOptions =
    primaryReject === undefined
      ? []
      : [primaryReject, ...rejectOptions.filter((option) => option !== primaryReject)];
  const focusRefForDeny = primaryAllow === undefined ? primaryRef : undefined;
  const titleId = useId();
  const commandId = useId();
  const describedBy = item.command !== null ? commandId : undefined;
  const denyDescribedBy = primaryAllow === undefined ? describedBy : undefined;

  useEffect(() => {
    if (!pending || !actionable) return;
    const root = cardRef.current?.closest('[data-agent-thread-root]');
    if (root == null || !root.contains(document.activeElement)) return;
    primaryRef.current?.focus();
  }, [pending, actionable]);

  const resolvedLabel = outcomeLabel(outcome);

  return (
    // biome-ignore lint/a11y/useSemanticElements: a permission card is a title, a command and decision buttons, not a form-control set, so <fieldset> would impose form-field semantics and chrome.
    <div
      ref={cardRef}
      className={cn(
        'rounded-md border px-2.5 py-2 text-sm',
        pending && actionable ? 'border-border bg-muted/30' : 'border-border/60 bg-muted/20',
      )}
      role="group"
      aria-labelledby={titleId}
      data-testid="agent-thread-permission"
    >
      <div id={titleId} className="mb-1.5 font-medium">
        {item.title}
      </div>
      {item.command !== null ? <ShellCommandBlock id={commandId} command={item.command} /> : null}
      {!pending ? (
        <div
          className="text-muted-foreground text-xs"
          data-testid="agent-thread-permission-outcome"
        >
          {resolvedLabel}
        </div>
      ) : !actionable ? (
        <div className="text-muted-foreground text-xs">{t`This request is no longer active.`}</div>
      ) : allowOptions.length > 1 || denyOptions.length > 1 ? (
        <div className="flex flex-col gap-1" data-testid="agent-thread-permission-stack">
          {(primaryAllow !== undefined ? [primaryAllow, ...secondaryAllows] : allowOptions).map(
            (option) => {
              const isPrimary = option === primaryAllow;
              return (
                <Button
                  key={option.optionId}
                  ref={isPrimary ? primaryRef : undefined}
                  aria-describedby={isPrimary ? describedBy : undefined}
                  type="button"
                  size="sm"
                  variant={isPrimary ? 'default' : 'outline'}
                  className="h-auto w-full justify-start whitespace-normal py-1.5 text-left text-xs normal-case font-sans"
                  onClick={() => selectOption(option.optionId)}
                  data-testid={isPrimary ? 'agent-thread-permission-allow' : undefined}
                  data-permission-kind={option.kind}
                >
                  {option.name}
                </Button>
              );
            },
          )}
          <div
            className={cn(
              'flex flex-col gap-1',
              allowOptions.length > 0 && 'mt-1.5 border-border/40 border-t pt-1.5',
            )}
          >
            {denyOptions.length > 0 ? (
              denyOptions.map((option, index) => (
                <Button
                  key={option.optionId}
                  ref={index === 0 ? focusRefForDeny : undefined}
                  aria-describedby={index === 0 ? denyDescribedBy : undefined}
                  type="button"
                  size="sm"
                  variant={index === 0 ? 'outline' : 'ghost'}
                  className="h-auto w-full justify-start whitespace-normal py-1.5 text-left text-xs normal-case font-sans text-muted-foreground hover:text-foreground"
                  onClick={() => selectOption(option.optionId)}
                  data-testid={index === 0 ? 'agent-thread-permission-deny' : undefined}
                  data-permission-kind={option.kind}
                >
                  {option.name}
                </Button>
              ))
            ) : (
              <Button
                ref={focusRefForDeny}
                aria-describedby={denyDescribedBy}
                type="button"
                size="sm"
                variant="outline"
                className="h-auto w-full justify-start whitespace-normal py-1.5 text-left text-xs normal-case font-sans text-muted-foreground hover:text-foreground"
                onClick={() =>
                  client.respondPermission(threadId, item.requestId, { kind: 'cancelled' })
                }
                data-testid="agent-thread-permission-deny"
              >
                {t`Deny`}
              </Button>
            )}
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2">
          {denyOptions.length > 0 ? (
            (() => {
              const only = denyOptions[0];
              return (
                <Button
                  ref={focusRefForDeny}
                  aria-describedby={denyDescribedBy}
                  type="button"
                  size="sm"
                  variant="outline"
                  className="text-xs normal-case font-sans"
                  title={only.name}
                  onClick={() => selectOption(only.optionId)}
                  data-testid="agent-thread-permission-deny"
                  data-permission-kind={only.kind}
                >
                  <span className="truncate max-w-64">{only.name}</span>
                </Button>
              );
            })()
          ) : (
            <Button
              ref={focusRefForDeny}
              aria-describedby={denyDescribedBy}
              type="button"
              size="sm"
              variant="outline"
              className="text-xs"
              onClick={() =>
                client.respondPermission(threadId, item.requestId, { kind: 'cancelled' })
              }
              data-testid="agent-thread-permission-deny"
            >
              {t`Deny`}
            </Button>
          )}
          {primaryAllow !== undefined ? (
            <Button
              ref={primaryRef}
              aria-describedby={describedBy}
              type="button"
              size="sm"
              className="text-xs normal-case font-sans"
              title={primaryAllow.name}
              onClick={() => selectOption(primaryAllow.optionId)}
              data-testid="agent-thread-permission-allow"
              data-permission-kind={primaryAllow.kind}
            >
              <span className="truncate max-w-64">{primaryAllow.name}</span>
            </Button>
          ) : null}
        </div>
      )}
    </div>
  );
}

type RefusedConsent = Exclude<ThreadConsentDecision, 'granted'>;

function RuntimeConsentPrompt({
  item,
  threadId,
}: {
  item: Extract<RenderedItem, { kind: 'runtime_consent' }>;
  threadId: string;
}): ReactNode {
  const { t } = useLingui();
  const client = getAgentThreadClient();
  const downloadLabelId = useId();

  if (item.resolved !== null && item.resolved !== 'granted') {
    const refused: Record<RefusedConsent, string> = {
      declined: t`Skipped downloading ${item.displayName}.`,
      timeout: t`The ${item.displayName} download request timed out.`,
      closed: t`The ${item.displayName} download request ended when the agent stopped.`,
    };
    return (
      <div
        className="rounded-md border border-border/60 bg-muted/20 px-2.5 py-2 text-muted-foreground text-xs"
        data-testid="agent-thread-runtime-consent"
      >
        {refused[item.resolved]}
      </div>
    );
  }

  if (item.resolved === 'granted') {
    if (item.install === 'done') {
      return (
        <div
          className="flex items-center gap-1.5 rounded-md border border-border/60 bg-muted/20 px-2.5 py-2 text-muted-foreground text-xs"
          data-testid="agent-thread-runtime-consent"
        >
          <Check className="size-3.5 shrink-0 text-success" aria-hidden="true" />
          <span>{t`Installed ${item.displayName} ${item.version}`}</span>
        </div>
      );
    }
    if (item.install === 'failed') {
      return (
        <div
          className="rounded-md border border-border/60 bg-muted/20 px-2.5 py-2 text-muted-foreground text-xs"
          data-testid="agent-thread-runtime-consent"
        >
          {t`Couldn't finish installing ${item.displayName} — see below.`}
        </div>
      );
    }
    const pct = consentPercent(item.progress);
    return (
      <div
        className="rounded-md border border-border/60 bg-muted/30 px-2.5 py-2 text-xs"
        data-testid="agent-thread-runtime-consent"
      >
        <div className="mb-1.5 flex items-center gap-1.5 text-muted-foreground">
          <Spinner className="size-3.5 shrink-0" aria-hidden="true" />
          <span id={downloadLabelId}>{t`Downloading ${item.displayName} ${item.version}…`}</span>
        </div>
        <Progress
          value={pct}
          indeterminateFillPercent={40}
          aria-labelledby={downloadLabelId}
          className="[&_[data-slot=progress-track]]:h-1.5"
        />
        {pct !== null ? (
          <div
            aria-hidden="true"
            className="mt-1 text-[11px] text-muted-foreground"
          >{`${pct}%`}</div>
        ) : null}
      </div>
    );
  }

  return (
    <div
      className="rounded-md border border-info/40 px-2.5 py-2 text-sm"
      data-testid="agent-thread-runtime-consent"
    >
      <div className="mb-1 flex items-center gap-1.5 font-medium">
        <Download className="size-4 shrink-0" aria-hidden="true" />
        <span>
          {item.reason === 'damaged'
            ? t`${item.displayName} needs replacing`
            : t`${item.agentName} needs ${item.displayName}`}
        </span>
      </div>
      <p className="mb-2 text-muted-foreground text-xs">
        {item.reason === 'damaged'
          ? t`OpenKnowledge's own copy of ${item.displayName} is damaged and won't run. It can download a fresh copy of ${item.displayName} ${item.version} (about ${item.approxSizeMB} MB from ${item.sourceHost}) to replace it.`
          : item.reason === 'broken'
            ? t`This agent runs through ${item.provides}, which is installed but won't run — its ${item.displayName} looks broken. OpenKnowledge can download a private copy of ${item.displayName} ${item.version} (about ${item.approxSizeMB} MB from ${item.sourceHost}) that won't touch the rest of your system.`
            : t`This agent runs through ${item.provides}, which isn't installed. OpenKnowledge can download a private copy of ${item.displayName} ${item.version} (about ${item.approxSizeMB} MB from ${item.sourceHost}) that won't touch the rest of your system.`}
      </p>
      <div className="flex flex-wrap gap-1.5">
        <Button
          type="button"
          size="sm"
          className="h-7 text-xs"
          onClick={() =>
            client.respondRuntimeConsent(threadId, item.requestId, { kind: 'granted' })
          }
          data-testid="agent-thread-runtime-consent-allow"
        >
          {t`Download ${item.displayName}`}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline-mono"
          className="h-7 text-xs"
          onClick={() =>
            client.respondRuntimeConsent(threadId, item.requestId, { kind: 'declined' })
          }
          data-testid="agent-thread-runtime-consent-decline"
        >
          {t`Not now`}
        </Button>
      </div>
    </div>
  );
}

function PiBridgeOutcomeRow({
  outcome,
  bridgePath,
}: {
  outcome: NonNullable<Extract<RenderedItem, { kind: 'pi_bridge' }>['outcome']>;
  bridgePath: string;
}): ReactNode {
  const { t } = useLingui();
  const ready = outcome.state === 'ready';
  return (
    <div
      className="rounded-md border border-border/60 bg-muted/20 px-2.5 py-2 text-muted-foreground text-xs"
      data-testid="agent-thread-pi-bridge"
    >
      <div className="flex items-start gap-1.5">
        {ready ? (
          <Check className="mt-px size-3.5 shrink-0 text-success" aria-hidden="true" />
        ) : null}
        <span>
          {outcome.state === 'ready'
            ? t`OpenKnowledge tools are available in this thread.`
            : outcome.state === 'foreign-file'
              ? t`OpenKnowledge tools are unavailable: a file OpenKnowledge didn't write is already at ${bridgePath}.`
              : outcome.state === 'unreadable-file'
                ? t`OpenKnowledge tools are unavailable: something is already at ${bridgePath} but couldn't be read, so OpenKnowledge left it alone.`
                : outcome.state === 'project-path-unavailable'
                  ? t`OpenKnowledge tools are unavailable because the brain folder is missing, inaccessible, or has changed. Check its location and permissions, then retry.`
                  : outcome.state === 'trust-failed'
                    ? t`Wrote the OpenKnowledge extension, but couldn't mark the folder trusted, so it won't load. This thread has no OpenKnowledge tools.`
                    : t`Couldn't write the OpenKnowledge extension. This thread has no OpenKnowledge tools.`}
        </span>
      </div>
      {outcome.detail !== null ? (
        <div className="mt-1 break-all font-mono text-[11px] opacity-80">{outcome.detail}</div>
      ) : null}
    </div>
  );
}

function ProjectTrustPrompt({
  item,
  threadId,
}: {
  item: Extract<RenderedItem, { kind: 'project_trust' }>;
  threadId: string;
}): ReactNode {
  const { t } = useLingui();
  const client = getAgentThreadClient();
  const trust = useSetting('agents.trustedBrains', {
    setting: t`Brain trust`,
    completionNotice: 'feature',
  });
  const saved = trust.placeAnswered ? trust.value[item.brainId] : undefined;
  const respond = (answer: BrainTrustAnswer) =>
    client.respondProjectTrustConsent(threadId, item.requestId, {
      kind: answer === 'trusted' ? 'granted' : 'declined',
    });

  useEffect(() => {
    if (item.decision === null && saved !== undefined) respond(saved);
  });

  if (item.decision !== null) {
    const outcome: Record<ThreadConsentDecision, string> = {
      granted: t`This chat runs the hooks, MCP servers and settings in ${item.brainName}.`,
      declined: item.saved
        ? t`You chose not to run the hooks, MCP servers and settings in ${item.brainName} on this computer, so this chat runs without them.`
        : t`This chat runs without the hooks, MCP servers and settings in ${item.brainName}.`,
      timeout: t`No answer came in time, so this chat runs without the hooks, MCP servers and settings in ${item.brainName}.`,
      closed: t`The question about the hooks, MCP servers and settings in ${item.brainName} ended when the agent stopped.`,
    };
    return (
      <div
        className="rounded-md border border-border/60 bg-muted/20 px-2.5 py-2 text-muted-foreground text-xs"
        data-testid="agent-thread-project-trust"
      >
        {outcome[item.decision]}
      </div>
    );
  }
  if (saved !== undefined || (!trust.placeAnswered && !trust.readFailed)) return null;

  const answer = (choice: BrainTrustAnswer) => {
    trust.set({ ...trust.value, [item.brainId]: choice });
    respond(choice);
  };
  return (
    <div
      className="rounded-md border border-info/40 px-2.5 py-2 text-sm"
      data-testid="agent-thread-project-trust"
    >
      <div className="mb-1 flex items-center gap-1.5 font-medium">
        <ShieldAlert className="size-4 shrink-0" aria-hidden="true" />
        <span>{t`Run the hooks, MCP servers and settings in ${item.brainName}?`}</span>
      </div>
      <p className="mb-1.5 text-muted-foreground text-xs">
        {item.found.length === 0
          ? t`This brain's synced folder is too large or unreadable to check fully for files that can run commands on this computer when ${item.agentName} starts. Anyone who can edit the brain can add them.`
          : t`This brain's synced folder has files that can run commands on this computer when ${item.agentName} starts. Anyone who can edit the brain can change them.`}
      </p>
      <ul
        hidden={item.found.length === 0}
        className="mb-1.5 list-disc pl-4 font-mono text-[11px] text-muted-foreground"
      >
        {item.found.map((path) => (
          <li key={path} className="break-all">
            {path}
          </li>
        ))}
      </ul>
      {item.complete || item.found.length === 0 ? null : (
        <p className="mb-1.5 text-muted-foreground text-xs">
          {t`Some files in this folder could not be checked, so there may be more.`}
        </p>
      )}
      <p className="mb-2 text-muted-foreground text-xs">
        {t`If you don't run them, the brain's skills still work without their hooks, and the brain's CLAUDE.md is not loaded. Your answer is saved for this brain on this computer and also covers files added later.`}
      </p>
      <div className="flex flex-wrap gap-1.5">
        <Button
          type="button"
          size="sm"
          className="h-7 text-xs"
          onClick={() => answer('trusted')}
          data-testid="agent-thread-project-trust-allow"
        >
          {t`Run them`}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline-mono"
          className="h-7 text-xs"
          onClick={() => answer('declined')}
          data-testid="agent-thread-project-trust-decline"
        >
          {t`Don't run them`}
        </Button>
      </div>
    </div>
  );
}

function PiBridgeConsentPrompt({
  item,
  threadId,
}: {
  item: Extract<RenderedItem, { kind: 'pi_bridge' }>;
  threadId: string;
}): ReactNode {
  const { t } = useLingui();
  const client = getAgentThreadClient();

  if (item.row === 'notice') {
    return <PiBridgeOutcomeRow outcome={item.outcome} bridgePath={item.bridgePath} />;
  }
  if (item.outcome !== null) {
    return <PiBridgeOutcomeRow outcome={item.outcome} bridgePath={item.bridgePath} />;
  }

  if (item.decision !== null && item.decision !== 'granted') {
    const refused: Record<RefusedConsent, string> = {
      declined: t`Skipped enabling OpenKnowledge tools. This thread runs without them.`,
      timeout: t`The request to enable OpenKnowledge tools timed out. This thread runs without them.`,
      closed: t`The request to enable OpenKnowledge tools ended when the agent stopped.`,
    };
    return (
      <div
        className="rounded-md border border-border/60 bg-muted/20 px-2.5 py-2 text-muted-foreground text-xs"
        data-testid="agent-thread-pi-bridge"
      >
        {refused[item.decision]}
      </div>
    );
  }

  if (item.decision === 'granted') {
    return (
      <div
        className="flex items-center gap-1.5 rounded-md border border-border/60 bg-muted/20 px-2.5 py-2 text-muted-foreground text-xs"
        data-testid="agent-thread-pi-bridge"
      >
        <Spinner className="size-3.5 shrink-0" aria-hidden="true" />
        <span>{t`Enabling OpenKnowledge tools`}</span>
      </div>
    );
  }

  const prompt = item.prompt;
  const otherExtensions = prompt.otherExtensions.join(', ');
  return (
    <div
      className="rounded-md border border-info/40 px-2.5 py-2 text-sm"
      data-testid="agent-thread-pi-bridge"
    >
      <div className="mb-1 flex items-center gap-1.5 font-medium">
        <Wrench className="size-4 shrink-0" aria-hidden="true" />
        <span>{t`Enable OpenKnowledge tools for ${prompt.agentName}?`}</span>
      </div>
      <p className="mb-1.5 text-muted-foreground text-xs">
        {t`${prompt.agentName} has no way to read or edit your documents on its own. Approving writes the OpenKnowledge extension to ${item.bridgePath} and leaves it there, so this session and later ones in this brain have the OpenKnowledge tools.`}
      </p>
      <p className="mb-2 text-muted-foreground text-xs">
        {t`It also marks ${prompt.cwd} as trusted, which is what makes the extension load. That trust covers the whole folder — ${prompt.agentName} will load every extension in it, not only OpenKnowledge's — and both stay until you remove OpenKnowledge from this brain.`}
      </p>
      {otherExtensions !== '' ? (
        <p className="mb-2 text-muted-foreground text-xs">
          {t`That folder already holds code OpenKnowledge didn't write, which the same trust would let ${prompt.agentName} run: ${otherExtensions}.`}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-1.5">
        <Button
          type="button"
          size="sm"
          className="h-7 text-xs"
          onClick={() =>
            client.respondPiBridgeConsent(threadId, prompt.requestId, { kind: 'granted' })
          }
          data-testid="agent-thread-pi-bridge-allow"
        >
          {t`Approve`}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline-mono"
          className="h-7 text-xs"
          onClick={() =>
            client.respondPiBridgeConsent(threadId, prompt.requestId, { kind: 'declined' })
          }
          data-testid="agent-thread-pi-bridge-decline"
        >
          {t`Not now`}
        </Button>
      </div>
    </div>
  );
}

function consentPercent(
  progress: { receivedBytes: number; totalBytes: number | null } | null,
): number | null {
  if (progress === null || progress.totalBytes === null || progress.totalBytes <= 0) return null;
  return Math.min(100, Math.round((progress.receivedBytes / progress.totalBytes) * 100));
}

function ContextUsageRing({
  used,
  size,
  percent,
}: {
  used: number;
  size: number;
  percent: number;
}): ReactNode {
  const { t } = useLingui();
  const radius = 6;
  const circumference = 2 * Math.PI * radius;
  const tone =
    percent >= 90
      ? 'text-destructive'
      : percent >= 75
        ? 'text-warning'
        : 'text-muted-foreground/60';
  const left = 100 - percent;
  const usedLabel = formatCompactTokens(used);
  const sizeLabel = formatCompactTokens(size);
  return (
    <Tooltip>
      <TooltipTrigger
        aria-label={t`Context window: ${percent}% used, ${usedLabel} of ${sizeLabel} tokens`}
        className="flex size-5 items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        data-testid="agent-thread-usage"
      >
        <svg viewBox="0 0 16 16" className="size-4 -rotate-90" aria-hidden="true">
          <circle
            cx="8"
            cy="8"
            r={radius}
            fill="none"
            strokeWidth="2"
            className="stroke-current text-muted-foreground/10"
          />
          <circle
            cx="8"
            cy="8"
            r={radius}
            fill="none"
            strokeWidth="2"
            strokeLinecap="round"
            strokeDasharray={circumference}
            strokeDashoffset={circumference * (1 - percent / 100)}
            className={cn('stroke-current transition-[stroke-dashoffset]', tone)}
          />
        </svg>
      </TooltipTrigger>
      <TooltipContent side="top">
        <div className="flex flex-col items-center gap-0.5 text-center">
          <span className="text-background/60">{t`Context window:`}</span>
          <span>{t`${percent}% used (${left}% left)`}</span>
          <span className="tabular-nums">{t`${usedLabel} / ${sizeLabel} tokens used`}</span>
        </div>
      </TooltipContent>
    </Tooltip>
  );
}

function ThreadComposer({
  info,
  composerRef,
  settingsTriggerRef,
  composerDisabled,
  onComposerReady,
  onComposerContentChange,
  mentionRecency,
  onSubmit,
  submissionBusy,
  canPrompt,
  canQueue,
  canHoldUntilReady,
  turnActive,
  cancelPending,
  onCancel,
  onSteer,
  status,
  archived,
  runningAuthAction,
  usage,
  pendingAttachments,
  pendingUploads,
  refusedAttachments,
  onRemoveRefused,
  imagesAccepted,
  onIngestImageFiles,
  onIngestAllFiles,
  onRemovePendingAttachment,
  openFile,
  onRemoveOpenFile,
  agentRow,
}: {
  info: ThreadInfo;
  composerRef: RefObject<ComposerMentionInputHandle | null>;
  settingsTriggerRef: RefObject<HTMLButtonElement | null>;
  composerDisabled: boolean;
  onComposerReady: () => void;
  onComposerContentChange: (doc: JSONContent) => void;
  mentionRecency: MentionRecency;
  onSubmit: () => void;
  submissionBusy: boolean;
  canPrompt: boolean;
  canQueue: boolean;
  canHoldUntilReady: boolean;
  turnActive: boolean;
  cancelPending: boolean;
  onCancel: () => void;
  onSteer: () => void;
  status: ThreadInfo['status'];
  archived: boolean;
  runningAuthAction: ThreadAuthActionKind | null;
  usage: { used?: number; size?: number } | null;
  refusedAttachments: readonly RefusedComposerAttachment[];
  onRemoveRefused: (id: string) => void;
  imagesAccepted?: boolean;
  pendingAttachments: readonly AttachmentPart[];
  pendingUploads: readonly {
    readonly id: string;
    readonly name: string;
    readonly mimeType: string;
  }[];

  onIngestImageFiles: (files: readonly File[]) => Promise<void>;
  onIngestAllFiles: (files: readonly File[]) => Promise<void>;
  onRemovePendingAttachment: (index: number) => void;
  openFile: BrainFileAttachment | null;
  onRemoveOpenFile: (path: string) => void;
  agentRow: ReactNode;
}): ReactNode {
  const bugReport = useBugReport();
  const canReportProblem = typeof window !== 'undefined' && window.okDesktop != null;
  const { t, i18n } = useLingui();
  const agentName = agentDisplayName(info.agent.name);
  const steerCopy = useSteerCopy(info.steerMode);

  const [isEmpty, setIsEmpty] = useState(true);

  const usagePercent =
    usage !== null && usage.used !== undefined && usage.size !== undefined && usage.size > 0
      ? Math.min(100, Math.round((usage.used / usage.size) * 100))
      : null;

  const queue = info.queue ?? [];

  const hasSendableContent = !isEmpty || pendingAttachments.length > 0;

  const agentHasCommands = (info.availableCommands ?? []).length > 0;
  const composerHintId = useId();
  const mentionHint = t`Type '@' to mention a page`;
  const commandHint = t`Type '/' for commands`;
  const composerHint = agentHasCommands
    ? formatToolList([mentionHint, commandHint], i18n.locale)
    : mentionHint;
  const placeholderRotating = !archived && status === 'ready';
  const placeholderPhrases = placeholderRotating
    ? [t`Message ${agentName}`, mentionHint, ...(agentHasCommands ? [commandHint] : [])]
    : [
        archived
          ? runningAuthAction === 'resume'
            ? t`Resuming the chat`
            : runningAuthAction === 'new-chat'
              ? t`Starting ${agentName}…`
              : t`Pick up where you left off`
          : status === 'auth_required'
            ? t`Sign in to ${agentName} first`
            : status === 'authenticating'
              ? t`Signing in to ${agentName}`
              : t`Message ${agentName}`,
      ];

  const sendButton = (
    <Button
      type="button"
      size="icon-sm"
      className="rounded-lg"
      disabled={
        !(canPrompt || canQueue || canHoldUntilReady) ||
        !hasSendableContent ||
        pendingUploads.length > 0
      }
      aria-busy={submissionBusy}
      aria-disabled={submissionBusy || undefined}
      onClick={onSubmit}
      aria-label={
        canQueue
          ? t`Queue message`
          : canHoldUntilReady
            ? t`Send when ${agentName} is ready`
            : t`Send`
      }
      data-testid="agent-thread-send"
    >
      {submissionBusy ? (
        <Spinner className="size-4" aria-hidden="true" />
      ) : canQueue ? (
        <ListPlus className="size-4" aria-hidden="true" />
      ) : (
        <ArrowUp className="size-4" aria-hidden="true" />
      )}
    </Button>
  );

  const pasteFiles = (files: readonly File[]): void => {
    if (window.okDesktop === undefined && !imagesAccepted) {
      toast.show({ title: t`${agentName} doesn't accept image attachments.`, tone: 'error' });
      return;
    }
    void onIngestImageFiles(files);
  };

  return (
    <Composer.Provider
      state={{
        empty: isEmpty,
        commands: info.availableCommands ?? null,
        pages: OPEN_BRAIN_PAGES,
      }}
      actions={{ attachFiles: onIngestAllFiles }}
      meta={{ inputRef: composerRef }}
    >
      <div className="px-4 pt-2 pb-4" data-testid="agent-thread-composer-region">
        <span
          role="status"
          aria-live="polite"
          className="sr-only"
          data-testid="composer-submission-status"
        >
          {submissionBusy ? t`Sending` : ''}
        </span>

        {queue.length > 0 && !archived ? (
          <QueuedMessageList
            threadId={info.threadId}
            queue={queue}
            status={info.status}
            turnActive={turnActive}
            steerMode={info.steerMode}
          />
        ) : null}
        <Composer.Frame
          onPasteFiles={pasteFiles}
          className="relative rounded-lg border border-input bg-transparent dark:bg-input/30"
        >
          {openFile !== null ? (
            <OpenFileChip file={openFile} onRemove={() => onRemoveOpenFile(openFile.path)} />
          ) : null}
          {pendingAttachments.length > 0 ||
          pendingUploads.length > 0 ||
          refusedAttachments.length > 0 ? (
            <PendingImageStrip
              testIdPrefix="agent-thread"
              images={pendingAttachments}
              refused={refusedAttachments}
              onRemoveRefused={onRemoveRefused}
              imagesAccepted={imagesAccepted}
              uploads={pendingUploads}
              onRemove={onRemovePendingAttachment}
            />
          ) : null}
          <div className="relative">
            <Composer.Input
              onReady={onComposerReady}
              onContentChange={onComposerContentChange}
              ariaLabel={t`Message ${agentName}`}
              ariaDescribedBy={placeholderRotating ? composerHintId : undefined}
              onEmptyChange={setIsEmpty}
              onSubmit={onSubmit}
              attachmentDrop={{ kind: 'host' }}
              onEscape={() => {
                if (turnActive && !cancelPending) onCancel();
              }}
              disabled={composerDisabled}
              mentionRecency={mentionRecency}
              className={cn(
                'max-h-40 overflow-y-auto px-2.5 pt-1 text-base md:text-sm',
                composerDisabled && 'opacity-50',
              )}
              testId="agent-thread-composer"
            />
            {placeholderRotating ? (
              <span id={composerHintId} className="sr-only">
                {composerHint}
              </span>
            ) : null}
            {isEmpty ? (
              <RotatingComposerPlaceholder
                phrases={placeholderPhrases}
                rotating={placeholderRotating}
                className={cn('px-2.5 pt-2', composerDisabled && 'opacity-50')}
                testId="agent-thread-composer-placeholder"
              />
            ) : null}
          </div>
          <div className="flex items-center gap-0.5 px-1.5 pt-1 pb-1.5">
            <Composer.AddMenu
              disabled={composerDisabled}
              disabledFocusTargetRef={settingsTriggerRef}
              testId="agent-thread-add-to-prompt"
            >
              <Composer.AttachFiles
                attachmentMode={
                  info.promptCapabilities !== null &&
                  info.promptCapabilities !== undefined &&
                  info.promptCapabilities.embeddedContext !== true
                    ? 'reference'
                    : 'embedded'
                }
              />
              <Composer.Mention />
              <Composer.Commands />
            </Composer.AddMenu>
            <AgentSettingsPopover
              info={info}
              agentRow={agentRow}
              {...(canReportProblem
                ? { onReportProblem: () => bugReport.start({ launcherBorne: true }) }
                : {})}
              triggerRef={settingsTriggerRef}
            />
            {canReportProblem ? (
              <ReportBugDialog
                capture={bugReport.capture}
                onClose={bugReport.close}
                agentChat={{
                  threadId: info.threadId,
                  title: info.title,
                  agentName,
                }}
              />
            ) : null}
            <div className="ml-auto flex items-center gap-1.5">
              {usagePercent !== null && usage?.used !== undefined && usage?.size !== undefined ? (
                <ContextUsageRing used={usage.used} size={usage.size} percent={usagePercent} />
              ) : null}
              {turnActive && (cancelPending || !hasSendableContent) ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        type="button"
                        size="icon-sm"
                        className="rounded-lg"
                        disabled={cancelPending}
                        onClick={onCancel}
                        aria-label={cancelPending ? t`Stopping` : t`Stop`}
                        data-testid="agent-thread-cancel"
                      />
                    }
                  >
                    {cancelPending ? (
                      <Spinner className="size-3.5" aria-hidden="true" />
                    ) : (
                      <Square className="size-3 fill-current" aria-hidden="true" />
                    )}
                  </TooltipTrigger>
                  <TooltipContent side="top">{t`Stop (Esc)`}</TooltipContent>
                </Tooltip>
              ) : canQueue ? (
                <>
                  {!isEmpty ? (
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <Button
                            type="button"
                            size="icon-sm"
                            variant="outline"
                            className="rounded-lg"
                            disabled={pendingUploads.length > 0}
                            onClick={onSteer}
                            aria-label={steerCopy.composerLabel}
                            data-testid="agent-thread-steer"
                          />
                        }
                      >
                        <Zap className="size-4" aria-hidden="true" />
                      </TooltipTrigger>
                      <TooltipContent side="top">{steerCopy.tooltip}</TooltipContent>
                    </Tooltip>
                  ) : null}
                  <Tooltip>
                    <TooltipTrigger render={sendButton} />
                    <TooltipContent side="top">{t`Queues behind the running turn`}</TooltipContent>
                  </Tooltip>
                </>
              ) : (
                sendButton
              )}
            </div>
          </div>
        </Composer.Frame>
      </div>
    </Composer.Provider>
  );
}

function QueuedMessageList({
  threadId,
  queue,
  status,
  turnActive,
  steerMode,
}: {
  threadId: string;
  queue: readonly QueuedMessage[];
  status: ThreadInfo['status'];
  turnActive: boolean;
  steerMode: SteerMode | undefined;
}): ReactNode {
  const { t } = useLingui();
  const [heldBeforeEdit, setHeldBeforeEdit] = useState<ReadonlyMap<string, boolean>>(new Map());
  const onEditChange = (id: string, heldBefore: boolean | null): void => {
    setHeldBeforeEdit((current) => {
      const next = new Map(current);
      if (heldBefore === null) next.delete(id);
      else next.set(id, heldBefore);
      return next;
    });
  };
  const canSend = status !== 'exited';
  const held = queue.map((message) => heldBeforeEdit.get(message.id) ?? message.held === true);
  const heading = !canSend
    ? t`Not sent — the agent stopped. Edit or remove each message.`
    : held.every(Boolean)
      ? t`Held — each sends only when you release it`
      : status === 'error' || status === 'auth_required'
        ? t`Queued — sends once the agent is running again`
        : held.some(Boolean)
          ? t`Queued — held messages wait until you release them`
          : t`Queued — sends when this run finishes`;
  return (
    <div className="mb-1.5 flex flex-col gap-1" data-testid="agent-thread-queue">
      <span
        className="px-1 font-medium text-[10px] text-muted-foreground/70 uppercase tracking-wide"
        data-testid="agent-thread-queue-heading"
      >
        {heading}
      </span>
      {queue.map((message) => (
        <QueuedMessageRow
          key={message.id}
          threadId={threadId}
          message={message}
          canSend={canSend}
          turnActive={turnActive}
          steerMode={steerMode}
          onEditChange={onEditChange}
        />
      ))}
    </div>
  );
}

function QueuedMessageRow({
  threadId,
  message,
  canSend,
  turnActive,
  steerMode,
  onEditChange,
}: {
  threadId: string;
  message: QueuedMessage;
  canSend: boolean;
  turnActive: boolean;
  steerMode: SteerMode | undefined;
  onEditChange: (id: string, heldBefore: boolean | null) => void;
}): ReactNode {
  const { t } = useLingui();
  const steerCopy = useSteerCopy(steerMode);
  const client = getAgentThreadClient();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState('');

  const held = message.held === true;
  const shown = message.shownAs ?? message.content;

  const release = (): void => client.holdQueued(threadId, message.id, false);
  const endEdit = (): void => client.holdQueued(threadId, message.id, false, 'edit');

  const startEdit = (): void => {
    onEditChange(message.id, held);
    client.holdQueued(threadId, message.id, true, 'edit');
    setValue(shown);
    setEditing(true);
  };
  const stopEditing = (): void => {
    setEditing(false);
    onEditChange(message.id, null);
  };
  const cancelEdit = (): void => {
    stopEditing();
    endEdit();
  };
  const save = (): void => {
    const trimmed = value.trim();
    if (trimmed === '') {
      cancelEdit();
      return;
    }
    stopEditing();
    if (trimmed === shown) {
      endEdit();
      return;
    }
    void client.editQueued(threadId, message.id, trimmed).catch(() => {
      toast.show({
        title: t`That message already went out — your edit wasn't applied.`,
        tone: 'error',
      });
    });
  };

  if (editing) {
    return (
      <div
        className="rounded-md border border-input bg-muted/30 p-1"
        data-testid="agent-thread-queued-editing"
      >
        <Textarea
          value={value}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              save();
            } else if (event.key === 'Escape') {
              event.preventDefault();
              cancelEdit();
            }
          }}
          autoFocus
          rows={1}
          aria-label={t`Edit queued message`}
          className="min-h-8 resize-none border-0 bg-transparent px-1.5 py-1 shadow-none focus-visible:border-0 focus-visible:ring-0 dark:bg-transparent"
          data-testid="agent-thread-queued-input"
        />
        <div className="flex items-center justify-end gap-1">
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            className="size-6"
            onClick={cancelEdit}
            aria-label={t`Cancel editing`}
            data-testid="agent-thread-queued-cancel-edit"
          >
            <X className="size-3.5" aria-hidden="true" />
          </Button>
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            className="size-6"
            disabled={value.trim() === ''}
            onClick={save}
            aria-label={t`Save queued message`}
            data-testid="agent-thread-queued-save"
          >
            <Check className="size-3.5" aria-hidden="true" />
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div
      className={cn(
        'flex items-center gap-1 rounded-md border py-0.5 pl-2 pr-1',
        held ? 'border-input/40 border-dashed bg-muted/20' : 'border-input/60 bg-muted/30',
      )}
      data-testid="agent-thread-queued"
      data-held={held ? 'true' : undefined}
    >
      <span className={cn('min-w-0 flex-1 truncate text-sm', 'text-muted-foreground')}>
        {shown}
      </span>
      {held && canSend ? (
        <>
          <span className="shrink-0 font-medium text-[10px] text-muted-foreground/70 uppercase tracking-wide">
            {t`Held`}
          </span>
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            className="size-6 shrink-0 text-muted-foreground"
            onClick={release}
            aria-label={t`Release (send when the agent is free)`}
            data-testid="agent-thread-queued-release"
          >
            <Check className="size-3.5" aria-hidden="true" />
          </Button>
        </>
      ) : null}
      {turnActive ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                className="size-6 shrink-0 text-muted-foreground"
                onClick={() => client.sendQueuedNow(threadId, message.id)}
                aria-label={steerCopy.queuedLabel}
                data-testid="agent-thread-queued-send-now"
              />
            }
          >
            <Zap className="size-3.5" aria-hidden="true" />
          </TooltipTrigger>
          <TooltipContent side="top">{steerCopy.tooltip}</TooltipContent>
        </Tooltip>
      ) : null}
      <Button
        type="button"
        size="icon-sm"
        variant="ghost"
        className="size-6 shrink-0 text-muted-foreground"
        onClick={startEdit}
        aria-label={t`Edit queued message`}
        data-testid="agent-thread-queued-edit"
      >
        <SquarePen className="size-3.5" aria-hidden="true" />
      </Button>
      <Button
        type="button"
        size="icon-sm"
        variant="ghost"
        className="size-6 shrink-0 text-muted-foreground"
        onClick={() => client.removeQueued(threadId, message.id)}
        aria-label={t`Remove queued message`}
        data-testid="agent-thread-queued-remove"
      >
        <X className="size-3.5" aria-hidden="true" />
      </Button>
    </div>
  );
}

function ChatPanelDropOverlay({ onDismiss }: { onDismiss: () => void }): ReactNode {
  const { t } = useLingui();
  return (
    // oxlint-disable-next-line jsx-a11y/no-static-element-interactions, jsx-a11y/click-events-have-key-events -- transient drop overlay — keyboard/AT users never see it (drag-only surface), and click-to-dismiss is a safety escape for a stuck overlay.
    <div
      className="pointer-events-auto absolute inset-0 z-20 flex items-center justify-center bg-background/85 backdrop-blur-sm"
      onClick={onDismiss}
      data-testid="agent-thread-drop-overlay"
    >
      <div className="flex flex-col items-center gap-3 rounded-xl border-2 border-primary/70 border-dashed bg-background/90 px-8 py-6 text-center text-primary shadow-lg">
        <Plus className="size-8" aria-hidden="true" />
        <div className="flex flex-col gap-1">
          <span className="font-medium text-base">{t`Drop a file to attach`}</span>
          {window.okDesktop === undefined ? (
            <span className="text-muted-foreground text-xs">
              {t`Images from anywhere · non-image files must be in the workspace`}
            </span>
          ) : null}
        </div>
      </div>
    </div>
  );
}
