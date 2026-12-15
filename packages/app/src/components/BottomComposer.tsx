// oxlint-disable ok/no-physical-direction-utility -- pre-rule backlog — physical margin/padding/inset utilities predate the rule; drain by swapping ml/mr → ms/me, pl/pr → ps/pe, left/right → start/end, then deleting this line. See https://github.com/inkeep/open-knowledge/blob/main/lint-plugins/ok-rules/README.md#no-physical-direction-utility

import { resolveNewChatSettings } from '@inkeep/openknowledge-core/acp/new-chat-settings';
import {
  type TargetData,
  TERMINAL_CLIS,
  type TerminalCli,
} from '@inkeep/openknowledge-core/handoff';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { ArrowUpRight, ChevronDown, TextQuote, X } from 'lucide-react';
import { useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from 'react';
import { PendingImageStrip } from '@/components/acp/PendingImageStrip';
import { RegisteredAgentIcon } from '@/components/acp/RegisteredAgentIcon';
import { Composer } from '@/components/Composer';
import { ComposerContextChips } from '@/components/ComposerContextChips';
import { AgentSplitButton } from '@/components/handoff/AgentSplitButton';
import { AskAgentNameLabel, OpenDesktopAppLabel } from '@/components/handoff/agent-launcher-labels';
import { useClisWithoutTerminal } from '@/components/handoff/launcher/use-clis-without-terminal';
import { TargetIcon } from '@/components/handoff/OpenInAgentMenuItem';
import { useTerminalLaunch } from '@/components/handoff/TerminalLaunchContext';
import { cliIconTargetId } from '@/components/handoff/terminal-cli-display';
import {
  buildComposerHandoffInput,
  buildCreateHandoffInput,
  getDisplayNameDefault,
  openInstallUrl,
  startAgentThreadForInput,
  useHandoffDispatch,
} from '@/components/handoff/useHandoffDispatch';
import { useInstalledAgents } from '@/components/handoff/useInstalledAgents';
import { RotatingComposerPlaceholder } from '@/components/RotatingComposerPlaceholder';
import { AGENT_CONNECTIONS_SECTION_LABEL } from '@/components/settings/settings-section-labels';
import { useAgentSettingsOpener } from '@/components/settings/use-cloud-settings-surface';
import { Button } from '@/components/ui/base-button';
import { Spinner } from '@/components/ui/spinner';
import { publishAskComposerHeight } from '@/editor/ask-composer-inset';
import type {
  ComposerAttachmentDropPolicy,
  ComposerMentionInputHandle,
} from '@/editor/ComposerMentionInput';
import { revealCaretAboveComposerCard } from '@/editor/caret-reveal';
import { OPEN_BRAIN_PAGES } from '@/editor/composer-mention/composer-mention';
import {
  resolveSlashTokenHint,
  SLASH_COMMANDS_OFF,
} from '@/editor/composer-mention/composer-slash-command';
import { documentScrollports, isPinnedToEnd } from '@/editor/document-scrollports';
import type { SuggestionPopupLabel } from '@/editor/extensions/suggestion-floating-ui';
import { isScrollRestoreSuppressed } from '@/editor/scroll-restore-coordination';
import {
  lightRenderMarkdownPreview,
  type SelectionSnapshot,
  selectionChipLabel,
  selectionSnapshotToCompose,
} from '@/editor/selection-context';
import type { EditorSurface } from '@/editor/selection-stats';
import { useComposerAttachments } from '@/editor/use-composer-attachments';
import { useConflictComposerPrefill } from '@/hooks/use-conflict-composer-prefill';
import { useReducedMotion } from '@/hooks/use-reduced-motion';
import { useSelectionContext } from '@/hooks/use-selection-context';
import { useAgentCommands } from '@/lib/acp/agent-commands';
import { isDesktopTargetEnabled, isInAppAgentEnabled } from '@/lib/acp/agent-visibility';
import { prepareChatLaunch } from '@/lib/acp/chat-launch';
import { clickStamp } from '@/lib/acp/chat-open-timing';
import { useEnabledOverrides } from '@/lib/acp/enabled-agents';
import {
  enabledDesktopTargets,
  enabledTerminalClis,
  type LauncherSelection,
  resolveLauncherSelection,
  unresolvedDesktopTargets,
} from '@/lib/acp/launcher-selection';
import {
  pickEffectiveDefaultAgent,
  type RegisteredAgent,
  registerAgent,
  useDefaultRegisteredAgent,
  useRegisteredAgents,
} from '@/lib/acp/registered-agents';
import { useAgentThreadClient } from '@/lib/acp/thread-client';
import { docNameToComposerRelativePath } from '@/lib/brain-paths';
import { VISIBLE_TARGETS } from '@/lib/handoff/targets';
import { matchesKeyboardShortcut } from '@/lib/keyboard-shortcuts';
import type { AgentSendOutcome } from '@/lib/local-diagnostics/diagnostic-entry';
import { recordAgentSend } from '@/lib/local-diagnostics/recorder';
import { isNoteWindow } from '@/lib/note-window-mode';
import { recordOnboardingUsedAgents } from '@/lib/onboarding-signals';
import { isOverlayLayerOpen } from '@/lib/overlay-layers';
import { toast } from '@/lib/toast';
import {
  IN_APP_THREAD_ID,
  saveStickyAgent,
  terminalCliId,
  useStickyAgent,
} from '@/lib/unified-agent-store';
import { useBrain } from '@/lib/use-brain';
import { cn } from '@/lib/utils';
import { useSettingValue } from '@/settings/root/use-setting';
import { emitOpenAskAiComposer, subscribeToOpenAskAiComposer } from './ask-ai-composer-events';
import {
  clearComposerDraft,
  getComposerDraft,
  setComposerDraftDoc,
  subscribeComposerDraft,
} from './composer-draft-store';
import { nextTouchedFiles } from './composer-touched-files';
import { usePageList } from './PageListContext';
import { useDocumentEditorKind } from './use-document-editor-kind';

function isNativeTextControl(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tagName = target.tagName.toUpperCase();
  return tagName === 'INPUT' || tagName === 'TEXTAREA' || tagName === 'SELECT';
}

const COMPOSER_PORTAL_ATTRIBUTE = 'data-composer-portal';
const COMPOSER_PORTAL_ATTRIBUTES = { [COMPOSER_PORTAL_ATTRIBUTE]: '' } as const;
export const COMPOSER_SUGGESTION_POPUP_LABELS = [
  'composer-mention',
  'composer-slash',
] as const satisfies readonly SuggestionPopupLabel[];
const ASK_COMPOSER_HEIGHT_RESERVE_PX = 56;

const COMPOSER_PORTAL_SELECTOR = [
  ...COMPOSER_SUGGESTION_POPUP_LABELS.map((label) => `[data-suggestion-popup="${label}"]`),
  `[${COMPOSER_PORTAL_ATTRIBUTE}]`,
].join(',');

export function BottomComposer({
  docName,
  surface,
  folderPath,
  editorVisible = true,
  dismissed = false,
  onDismiss,
  onReopen,
}: {
  docName?: string | null;
  surface?: EditorSurface;
  folderPath?: string;
  editorVisible?: boolean;
  dismissed?: boolean;
  onDismiss?: () => void;
  onReopen?: () => void;
}) {
  const { t } = useLingui();
  const configureAgents = useAgentSettingsOpener();
  const folderMode = folderPath !== undefined;
  const activeDocOrNull = folderMode ? null : (docName ?? null);
  const effectiveSurface: EditorSurface = surface ?? 'wysiwyg';
  const overCanvas = useDocumentEditorKind(activeDocOrNull) === 'excalidraw';
  const workspace = useBrain();
  const { pageMeta } = usePageList();
  const {
    states,
    detects: detectsInstalledAgents,
    refresh: refreshInstalledAgents,
  } = useInstalledAgents();
  const overrides = useEnabledOverrides();
  const { dispatch } = useHandoffDispatch();
  const terminalLaunch = useTerminalLaunch();
  const clisWithoutTerminal = useClisWithoutTerminal();
  const stickyId = useStickyAgent();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [isEmpty, setIsEmpty] = useState(true);
  const [pending, setPending] = useState(false);
  const inputRef = useRef<ComposerMentionInputHandle>(null);
  const { isSeedIntact, onContentChanged: onPrefillContentChanged } = useConflictComposerPrefill(
    activeDocOrNull,
    inputRef,
  );
  const cardRef = useRef<HTMLDivElement>(null);
  const clampRef = useRef<(() => void) | null>(null);

  const { doc: savedDraftDoc } = useSyncExternalStore(subscribeComposerDraft, getComposerDraft);

  const [launchError, setLaunchError] = useState<string | null>(null);
  const threadClient = useAgentThreadClient();
  const {
    pendingAttachments,
    pendingUploads,
    refusedAttachments,
    removeRefused,
    prepareSubmission,
    getAttachments,
    clearSent,
    ingestFiles,
    removeAt: removePendingAttachment,
  } = useComposerAttachments({
    absPathOf:
      typeof window !== 'undefined' && window.okDesktop
        ? window.okDesktop.getPathForFile
        : undefined,
    workspaceContentDir: workspace?.contentDir,
    pathSeparator: workspace?.pathSeparator,
    newChatFolder: threadClient.newChat,
    onError: (message, phase) => {
      if (phase === 'preparation') setLaunchError(message);
      else toast.show({ title: message, tone: 'error' });
    },
  });

  useEffect(() => {
    if (folderMode || docName == null) return;
    const followBottom = () => {
      clampRef.current?.();
      if (isScrollRestoreSuppressed(docName)) return;
      const pinned = documentScrollports().filter(isPinnedToEnd);
      if (pinned.length === 0) return;
      let cancelled = false;
      let frame: number | null = null;
      let backstop: ReturnType<typeof setTimeout> | null = null;
      const cancelIfOutsideCard = (event: Event) => {
        const target = event.target as Node | null;
        if (target === null) return;
        if (cardRef.current?.contains(target)) return;
        if (target instanceof Element && target.closest(COMPOSER_PORTAL_SELECTOR) !== null) return;
        cancelled = true;
      };
      const dispose = () => {
        cancelled = true;
        if (frame !== null) cancelAnimationFrame(frame);
        frame = null;
        if (backstop !== null) clearTimeout(backstop);
        backstop = null;
        window.removeEventListener('wheel', cancelIfOutsideCard);
        window.removeEventListener('touchstart', cancelIfOutsideCard);
        window.removeEventListener('mousedown', cancelIfOutsideCard);
        window.removeEventListener('keydown', cancelIfOutsideCard);
        if (clampRef.current === dispose) clampRef.current = null;
      };
      clampRef.current = dispose;
      window.addEventListener('wheel', cancelIfOutsideCard, { passive: true });
      window.addEventListener('touchstart', cancelIfOutsideCard, { passive: true });
      window.addEventListener('mousedown', cancelIfOutsideCard);
      window.addEventListener('keydown', cancelIfOutsideCard);
      backstop = setTimeout(dispose, 400);
      const start = performance.now();
      const step = () => {
        frame = null;
        if (isScrollRestoreSuppressed(docName)) cancelled = true;
        if (cancelled || performance.now() - start >= 300) {
          dispose();
          return;
        }
        for (const el of pinned) el.scrollTop = el.scrollHeight - el.clientHeight;
        frame = requestAnimationFrame(step);
      };
      frame = requestAnimationFrame(step);
    };
    const card = cardRef.current;
    if (dismissed || !card) {
      followBottom();
      return () => {
        clampRef.current?.();
      };
    }
    const apply = () => {
      followBottom();
      publishAskComposerHeight(card.offsetHeight + ASK_COMPOSER_HEIGHT_RESERVE_PX);
    };
    apply();
    const observer = new ResizeObserver(apply);
    observer.observe(card);
    return () => {
      observer.disconnect();
      followBottom();
      publishAskComposerHeight(null);
    };
  }, [dismissed, docName, folderMode]);

  const openAndFocus = useEffectEvent(() => {
    if (!editorVisible) return;
    if (dismissed) onReopen?.();
    else inputRef.current?.focus();
  });

  const readPaintedOver = useEffectEvent(() => ({
    docName: activeDocOrNull,
    effectiveSurface,
    editorVisible,
  }));

  const arrivalRevealOwedRef = useRef(true);
  useEffect(() => {
    if (dismissed) {
      arrivalRevealOwedRef.current = true;
      return;
    }
    if (!editorVisible || !arrivalRevealOwedRef.current) return;
    const arrivedOver = readPaintedOver();
    const arrivedOverDoc = arrivedOver.docName;
    if (arrivedOverDoc == null) return;
    const arrivedOverSurface = arrivedOver.effectiveSurface;
    const frame = requestAnimationFrame(() => {
      arrivalRevealOwedRef.current = false;
      const paintedOver = readPaintedOver();
      if (
        !paintedOver.editorVisible ||
        paintedOver.docName !== arrivedOverDoc ||
        paintedOver.effectiveSurface !== arrivedOverSurface
      ) {
        return;
      }
      if (isScrollRestoreSuppressed(arrivedOverDoc)) return;
      const card = cardRef.current;
      if (!card) return;
      revealCaretAboveComposerCard({
        docName: arrivedOverDoc,
        surface: arrivedOverSurface,
        card,
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [dismissed, editorVisible]);

  useEffect(() => {
    return subscribeToOpenAskAiComposer(openAndFocus);
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!readPaintedOver().editorVisible) return;
      if (!matchesKeyboardShortcut(event, 'open-ask-ai')) return;
      if (isOverlayLayerOpen()) return;
      if (isNativeTextControl(event.target)) return;
      event.preventDefault();
      emitOpenAskAiComposer();
    };
    window.addEventListener('keydown', onKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', onKeyDown, { capture: true });
  }, []);

  const prevDismissedRef = useRef(dismissed);
  useEffect(() => {
    const wasDismissed = prevDismissedRef.current;
    prevDismissedRef.current = dismissed;
    if (wasDismissed && !dismissed) inputRef.current?.focus();
  }, [dismissed]);

  const [touchedFiles, setTouchedFiles] = useState<readonly string[]>([]);
  const [dismissedFiles, setDismissedFiles] = useState<ReadonlySet<string>>(() => new Set());
  const [inlineMentions, setInlineMentions] = useState<readonly string[]>([]);

  const activeFilePath =
    folderMode || docName == null
      ? ''
      : docNameToComposerRelativePath(docName, pageMeta.get(docName)?.docExt);
  useEffect(() => {
    if (folderMode || isEmpty) return;
    setTouchedFiles((prev) => nextTouchedFiles(prev, activeFilePath, dismissedFiles, isSeedIntact));
  }, [folderMode, isEmpty, isSeedIntact, activeFilePath, dismissedFiles]);

  const fileChips = folderMode
    ? folderPath && !dismissedFiles.has(folderPath) && !inlineMentions.includes(folderPath)
      ? [folderPath]
      : []
    : touchedFiles.filter((path) => !dismissedFiles.has(path) && !inlineMentions.includes(path));

  const liveSelection = useSelectionContext(activeDocOrNull, effectiveSurface);
  const liveFrontmatterSelection = useSelectionContext(activeDocOrNull, 'frontmatter');
  const [pinnedSelection, setPinnedSelection] = useState<SelectionSnapshot | null>(null);
  const [selectionExpanded, setSelectionExpanded] = useState(false);
  useEffect(() => {
    if (liveSelection) setPinnedSelection(liveSelection);
  }, [liveSelection]);
  useEffect(() => {
    if (liveFrontmatterSelection) setPinnedSelection(liveFrontmatterSelection);
  }, [liveFrontmatterSelection]);

  const defaultRegisteredAgent = useDefaultRegisteredAgent();
  const registeredThreadAgents = useRegisteredAgents();
  const enabledThreadAgents = registeredThreadAgents.filter((agent) =>
    isInAppAgentEnabled(overrides, agent.source, agent.id, true, agent.supported),
  );
  const defaultThreadAgent = pickEffectiveDefaultAgent(enabledThreadAgents, defaultRegisteredAgent);

  const selection = resolveLauncherSelection({
    sticky: selectedId ?? stickyId,
    effectiveThreadAgent: defaultThreadAgent,
    enabledClis:
      terminalLaunch !== null ? enabledTerminalClis(overrides, terminalLaunch.installedClis) : [],
    enabledDesktopTargets: enabledDesktopTargets(overrides, states),
    unresolvedDesktopTargets: unresolvedDesktopTargets(overrides, states),
    installedClis: terminalLaunch?.installedClis ?? {},
    terminalAvailable: terminalLaunch !== null,
    threadsAvailable: true,
    desktopSelectable: true,
  });
  const isThreadSelected = selection.kind === 'thread';
  const savedCommands = useAgentCommands(isThreadSelected ? selection.agent.id : null);
  const agentCommands = pinnedSelection === null ? savedCommands : null;
  const savedNewChats = useSettingValue('agents.newChats');
  const intentSource = selection.kind === 'thread' ? selection.agent.source : null;
  const intentAgentId = selection.kind === 'thread' ? selection.agent.id : null;
  const intentSettingsKey =
    intentAgentId === null
      ? null
      : JSON.stringify(resolveNewChatSettings([savedNewChats], intentAgentId));
  useEffect(() => {
    threadClient.newChat.follow(
      intentSource === null || intentAgentId === null
        ? null
        : { source: intentSource, id: intentAgentId },
      intentSettingsKey,
    );
  }, [threadClient, intentSource, intentAgentId, intentSettingsKey]);
  const selectedCli: TerminalCli | null = selection.kind === 'cli' ? selection.cli : null;
  const isTerminalSelected = selectedCli !== null;
  const resolvedTarget: TargetData | null =
    selection.kind === 'desktop'
      ? (VISIBLE_TARGETS.find((target) => target.id === selection.target) ?? null)
      : null;

  const canSend =
    !pending &&
    pendingUploads.length === 0 &&
    (!isEmpty || pinnedSelection !== null || pendingAttachments.length > 0) &&
    (isTerminalSelected || resolvedTarget !== null || isThreadSelected);

  const inNoteWindow = isNoteWindow();
  const dropRefusalReason = ((): string | null => {
    if (inNoteWindow) {
      return t`Attachments aren't available in note windows yet — use the main window to attach files.`;
    }
    switch (selection.kind) {
      case 'thread':
        return null;
      case 'cli':
        return t`${TERMINAL_CLIS[selection.cli].displayName} runs in a terminal and doesn't accept attachments — choose an in-app agent instead.`;
      case 'desktop':
        return resolvedTarget !== null
          ? t`${resolvedTarget.displayName} opens via a link and doesn't accept attachments — choose an in-app agent instead.`
          : t`This composer doesn't accept attachments.`;
      case 'terminal':
        return t`This composer doesn't accept attachments.`;
      case 'none': {
        const agentConnectionsLabel = t(AGENT_CONNECTIONS_SECTION_LABEL);
        return t({
          message: `No agents are set up yet — add an in-app agent in ${agentConnectionsLabel} to attach files.`,
          comment:
            'Composer hint when no agent is set up; agentConnectionsLabel is the Settings sidebar pane name',
        });
      }
      default: {
        const _exhaustive: never = selection;
        throw new Error(`Unhandled launcher selection: ${String(_exhaustive)}`);
      }
    }
  })();
  const attachmentsAccepted = isThreadSelected && !inNoteWindow;
  const attachmentDrop: ComposerAttachmentDropPolicy = attachmentsAccepted
    ? {
        kind: 'accept',
        onFiles: (files) => {
          void ingestFiles(files);
        },
      }
    : {
        kind: 'refuse',
        ...(dropRefusalReason !== null ? { reason: dropRefusalReason } : {}),
      };

  const desktopAgents = VISIBLE_TARGETS.filter((target) =>
    isDesktopTargetEnabled(overrides, target.id, states[target.id]?.installed),
  );
  const agentProbePending =
    detectsInstalledAgents &&
    VISIBLE_TARGETS.some((target) => states[target.id]?.installed == null);

  const cliRows =
    terminalLaunch !== null
      ? enabledTerminalClis(overrides, terminalLaunch.installedClis).map((cli) => {
          const { displayName } = TERMINAL_CLIS[cli];
          return {
            cli,
            label: displayName,
            ariaLabel: t`${displayName} CLI`,
            selected: selectedCli === cli,
            onSelect: () => handleSelectCli(cli),
          };
        })
      : undefined;

  const reducedMotion = useReducedMotion();
  const suggestions = [
    t`Research the extinction of flightless birds`,
    t`Condense my AGENTS.md file to less than 40k characters`,
    t`Create a new spec file for my user story`,
    t`Summarize everything I changed this week`,
  ];
  const placeholderPhrases = reducedMotion ? [t`Ask AI`] : suggestions;

  const handleSelectAgent = (target: TargetData) => {
    setSelectedId(target.id);
    saveStickyAgent(target.id);
  };

  const handleSelectCli = (cli: TerminalCli) => {
    const id = terminalCliId(cli);
    setSelectedId(id);
    saveStickyAgent(id);
  };

  const handleSelectThread = () => {
    setSelectedId(IN_APP_THREAD_ID);
    saveStickyAgent(IN_APP_THREAD_ID);
  };

  const handleSelectThreadAgent = (agent: RegisteredAgent) => {
    registerAgent(agent);
    handleSelectThread();
  };

  const launchSequence = useRef(0);
  const submissionPending = useRef(false);
  const [pendingRecipient, setPendingRecipient] = useState<LauncherSelection | null>(null);
  const primarySelection = pendingRecipient ?? selection;
  const showSubmissionPending = window.okDesktop !== undefined && pendingRecipient !== null;
  const clearComposer = () => {
    inputRef.current?.clear();
    setPinnedSelection(null);
    setSelectionExpanded(false);
    setTouchedFiles([]);
    setDismissedFiles(new Set());
    clearSent();
    clearComposerDraft();
  };

  const dispatchComposed = async (
    input: ReturnType<typeof buildComposerHandoffInput>,
    before: string,
    attachedBefore: ReturnType<typeof getAttachments>,
    clickedAt: number,
  ): Promise<AgentSendOutcome> => {
    if (input === null) {
      toast.show({ title: t`Couldn't send your prompt — please try again.`, tone: 'error' });
      return 'not-sent';
    }
    if (pendingAttachments.length > 0 && !isThreadSelected) {
      toast.show({
        title: t`This agent doesn't accept attachments — remove them or choose an in-app agent.`,
        tone: 'error',
      });
      return 'not-sent';
    }
    if (isThreadSelected) {
      const sequence = ++launchSequence.current;
      return new Promise<AgentSendOutcome>((resolve) => {
        startAgentThreadForInput(input, {
          ...(defaultThreadAgent === null
            ? {}
            : { agent: { source: defaultThreadAgent.source, id: defaultThreadAgent.id } }),
          clickedAt,
          entryPoint: 'composer',
          onSettled: (started, message) => {
            resolve(started === true ? 'sent' : started === 'forwarded' ? 'forwarded' : 'not-sent');
            if (sequence === launchSequence.current) {
              if (started === true) {
                setLaunchError(null);
                recordOnboardingUsedAgents();
                if (before === JSON.stringify(inputRef.current?.getContent())) {
                  if (attachedBefore === getAttachments()) clearComposer();
                  else if (window.okDesktop !== undefined) clearSent(attachedBefore);
                }
              } else if (started === 'forwarded') setLaunchError(null);
              else
                setLaunchError(
                  message ?? t`Message not sent. Your draft was kept. Reconnect and try again.`,
                );
            }
          },
        });
      });
    }
    if (selectedCli !== null && terminalLaunch !== null) {
      const sequence = ++launchSequence.current;
      return new Promise<AgentSendOutcome>((resolve) => {
        try {
          terminalLaunch.launchInTerminal(input, selectedCli, (started) => {
            resolve(started ? 'sent' : 'not-sent');
            if (sequence !== launchSequence.current) return;
            if (!started) {
              setLaunchError(t`Message not sent. Your draft was kept. Reconnect and try again.`);
              return;
            }
            setLaunchError(null);
            recordOnboardingUsedAgents();
            if (before === JSON.stringify(inputRef.current?.getContent())) clearComposer();
          });
        } catch {
          toast.show({ title: t`Couldn't open the terminal — please try again.`, tone: 'error' });
          resolve('not-sent');
        }
      });
    }
    if (resolvedTarget === null) {
      toast.show({
        title: t`No agent is set up yet — pick one from the send menu.`,
        tone: 'error',
      });
      return 'not-sent';
    }
    if (states[resolvedTarget.id]?.installed !== true) {
      void openInstallUrl(resolvedTarget);
      toast.show({
        title: t`${resolvedTarget.displayName} isn't installed yet — opening its download page.`,
        tone: 'info',
      });
      clearComposer();
      return 'not-sent';
    }
    setPending(true);
    const settle = (clear: boolean) => {
      setPending(false);
      if (clear) clearComposer();
    };
    return dispatch(resolvedTarget.id, input, {
      installState: states[resolvedTarget.id],
    }).then(
      (outcome) => {
        settle(
          outcome.ok || (outcome.reason !== 'setup-canceled' && outcome.reason !== 'superseded'),
        );
        if (outcome.ok) recordOnboardingUsedAgents();
        return outcome.ok ? 'sent' : 'not-sent';
      },
      (error: unknown) => {
        settle(true);
        throw error;
      },
    );
  };

  const composeCurrentInput = (
    submission: NonNullable<Awaited<ReturnType<typeof prepareSubmission>>>,
    {
      instruction,
      mentions,
    }: Pick<ReturnType<ComposerMentionInputHandle['getContent']>, 'instruction' | 'mentions'>,
  ) => {
    const allMentions = [...new Set([...fileChips, ...mentions])];
    if (isThreadSelected && resolveSlashTokenHint(instruction, agentCommands)?.kind === 'known') {
      return buildCreateHandoffInput({
        workspace,
        description: instruction,
        scenario: 'existing-repo',
        mentions: allMentions,
        attachments: submission.attachments,
        attachmentDraftId: submission.attachmentDraftId,
      });
    }
    if (folderMode) {
      const dispatchMentions = allMentions.filter((path) => path !== folderPath);
      return buildComposerHandoffInput({
        docName: null,
        folderRelativePath: folderPath,
        workspace,
        instruction,
        mentions: dispatchMentions,
        attachments: submission.attachments,
        attachmentDraftId: submission.attachmentDraftId,
      });
    }

    const selection = pinnedSelection ? selectionSnapshotToCompose(pinnedSelection) : undefined;
    const selectionDoc = pinnedSelection?.docName ?? null;
    const leadDocName = pinnedSelection
      ? selectionDoc
      : fileChips.includes(activeFilePath)
        ? (docName ?? null)
        : null;
    const leadPath =
      leadDocName !== null
        ? docNameToComposerRelativePath(leadDocName, pageMeta.get(leadDocName)?.docExt)
        : null;
    const dispatchMentions = allMentions.filter((path) => path !== leadPath);
    return buildComposerHandoffInput({
      docName: leadDocName,
      ...(leadPath !== null ? { docRelativePath: leadPath } : {}),
      workspace,
      instruction,
      mentions: dispatchMentions,
      selection,
      attachments: submission.attachments,
      attachmentDraftId: submission.attachmentDraftId,
    });
  };

  const submit = async () => {
    const clickedAt = clickStamp();
    const record = (outcome: AgentSendOutcome): void =>
      recordAgentSend({ composer: 'launcher', outcome });
    if (!canSend) return record('unavailable');
    if (submissionPending.current) return record('duplicate');
    submissionPending.current = true;
    setPendingRecipient(selection);
    const operation = async (): Promise<AgentSendOutcome> => {
      const content = inputRef.current?.getContent() ?? { instruction: '', mentions: [] };
      const before = JSON.stringify(inputRef.current?.getContent());
      const submission =
        window.okDesktop?.chatAttachments !== undefined ||
        window.okDesktop?.project?.checkTargetExists !== undefined
          ? await prepareSubmission()
          : { attachments: getAttachments(), attachmentDraftId: undefined };
      if (submission === null) return 'attachments-failed';
      if (isEmpty && pinnedSelection === null && submission.attachments.length === 0)
        return 'empty';
      return dispatchComposed(
        composeCurrentInput(submission, content),
        before,
        submission.attachments,
        clickedAt,
      );
    };
    await operation()
      .then(record, (error: unknown) => {
        record('failed');
        throw error;
      })
      .finally(() => {
        submissionPending.current = false;
        setPendingRecipient(null);
      });
  };

  if (dismissed) return null;

  let pinnedLabel = '';
  let pinnedPreview = '';
  if (pinnedSelection) {
    const basename =
      docNameToComposerRelativePath(
        pinnedSelection.docName,
        pageMeta.get(pinnedSelection.docName)?.docExt,
      )
        .split('/')
        .pop() ?? '';
    pinnedLabel = selectionChipLabel(pinnedSelection, basename);
    pinnedPreview = lightRenderMarkdownPreview(pinnedSelection.markdown);
  }

  const takeFiles = (files: readonly File[]): void => {
    if (!attachmentsAccepted) {
      inputRef.current?.refuseDrop(
        dropRefusalReason ?? t`This composer doesn't accept attachments.`,
      );
      return;
    }
    void ingestFiles(files);
  };

  const cardContent = (
    <Composer.Frame
      ref={cardRef}
      onPasteFiles={takeFiles}
      onDropFiles={takeFiles}
      data-testid="ask-ai-composer-card"
      className="pointer-events-auto group relative flex flex-col gap-1.5 rounded-2xl border border-border/60 bg-card px-3 py-2 shadow-sm"
    >
      {!folderMode ? (
        <Button
          type="button"
          variant="outline"
          aria-label={t`Collapse Ask AI`}
          onClick={() => onDismiss?.()}
          data-testid="ask-ai-collapse"
          className="-top-2.5 -translate-x-1/2 absolute left-1/2 z-10 h-5 w-10 rounded-md p-0 text-muted-foreground opacity-0 shadow-sm transition-opacity hover:text-foreground focus-visible:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100 dark:bg-background dark:hover:bg-muted"
        >
          <ChevronDown className="size-3.5" aria-hidden />
        </Button>
      ) : null}
      <ComposerContextChips
        files={fileChips}
        onRemoveFile={(path) =>
          setDismissedFiles((prev) => {
            const next = new Set(prev);
            next.add(path);
            return next;
          })
        }
      >
        {pinnedSelection ? (
          <>
            <span
              data-testid="composer-selection-pill"
              title={pinnedLabel}
              className="group/chip inline-flex max-w-[16rem] items-center gap-1 rounded-md border bg-muted/40 py-0.5 pr-1.5 pl-1 text-muted-foreground text-xs"
            >
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={t`Remove selection`}
                onClick={() => {
                  setPinnedSelection(null);
                  setSelectionExpanded(false);
                }}
                className="group/remove relative size-3.5 shrink-0 rounded-sm text-muted-foreground/80 hover:text-foreground"
              >
                <TextQuote
                  className="absolute top-1/2 left-1/2 size-3 -translate-x-1/2 -translate-y-1/2 opacity-100 transition-opacity duration-150 ease-out group-hover/chip:opacity-0 group-focus-within/chip:opacity-0 motion-reduce:transition-none"
                  aria-hidden
                />
                <X
                  className="absolute top-1/2 left-1/2 size-3 -translate-x-1/2 -translate-y-1/2 opacity-0 transition-opacity duration-150 ease-out group-hover/chip:opacity-100 group-focus-within/chip:opacity-100 motion-reduce:transition-none"
                  aria-hidden
                />
              </Button>
              <Button
                type="button"
                variant="ghost"
                aria-expanded={selectionExpanded}
                aria-label={
                  selectionExpanded ? t`Hide selection preview` : t`Show selection preview`
                }
                onClick={() => setSelectionExpanded((open) => !open)}
                data-testid="composer-selection-peek"
                className="h-auto min-h-0 min-w-0 shrink justify-start px-0 py-0 text-left font-normal text-muted-foreground text-xs hover:bg-transparent hover:text-foreground"
              >
                <span className="min-w-0 truncate">{pinnedLabel}</span>
              </Button>
            </span>
            {selectionExpanded && pinnedPreview !== '' ? (
              <p
                className="max-h-24 w-full basis-full overflow-y-auto overscroll-contain whitespace-pre-wrap text-2xs text-muted-foreground/80 subtle-scrollbar"
                data-testid="composer-selection-preview"
              >
                {pinnedPreview}
              </p>
            ) : null}
          </>
        ) : null}
      </ComposerContextChips>
      {launchError !== null ? (
        <div role="alert" className="text-sm text-destructive">
          {launchError}
        </div>
      ) : null}
      {pendingAttachments.length > 0 ||
      pendingUploads.length > 0 ||
      refusedAttachments.length > 0 ? (
        <PendingImageStrip
          testIdPrefix="ask-ai"
          images={pendingAttachments}
          refused={refusedAttachments}
          onRemoveRefused={removeRefused}
          uploads={pendingUploads}
          onRemove={removePendingAttachment}
        />
      ) : null}
      {pendingAttachments.length > 0 && dropRefusalReason !== null ? (
        <p aria-hidden="true" className="px-1 pb-1 text-muted-foreground text-xs">
          {dropRefusalReason}
        </p>
      ) : null}
      <span
        role="status"
        aria-live="polite"
        className="sr-only"
        data-testid="composer-submission-status"
      >
        {showSubmissionPending ? t`Sending` : ''}
      </span>
      <div
        role="status"
        aria-live="polite"
        className="sr-only"
        data-testid="composer-attachment-status"
      >
        {pendingAttachments.length > 0 && dropRefusalReason !== null ? (
          dropRefusalReason
        ) : pendingUploads.length > 0 ? (
          <span>
            <Plural
              value={pendingUploads.length}
              one="Uploading # attachment"
              other="Uploading # attachments"
            />
          </span>
        ) : pendingAttachments.length > 0 ? (
          <span>
            <Plural
              value={pendingAttachments.length}
              one="# attachment is ready to send"
              other="# attachments are ready to send"
            />
          </span>
        ) : null}
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <Composer.AddMenu testId="ask-ai-add-to-prompt">
          <Composer.AttachFiles />
          <Composer.Mention />
          <Composer.Commands />
        </Composer.AddMenu>
        <div
          className="relative flex min-h-7 min-w-24 flex-[1_1_6rem] flex-col justify-center pointer-coarse:min-h-10"
          onFocusCapture={() => {
            if (selection.kind !== 'thread') return;
            prepareChatLaunch(selection.agent, threadClient);
          }}
        >
          <Composer.Input
            ariaLabel={t`Ask AI`}
            mentionRecency={{ currentDocName: activeDocOrNull, recentPaths: [] }}
            attachmentDrop={attachmentDrop}
            onEmptyChange={setIsEmpty}
            onContentChange={(doc) => {
              setComposerDraftDoc(doc);
              onPrefillContentChanged();
            }}
            onMentionsChange={setInlineMentions}
            onSubmit={submit}
            initialDoc={savedDraftDoc ?? undefined}
            className="max-h-[200px] overflow-y-auto overscroll-contain text-base md:text-sm"
          />
          {isEmpty ? (
            <RotatingComposerPlaceholder
              phrases={placeholderPhrases}
              rotating={!reducedMotion}
              className="flex items-center px-0 py-0"
              testId="ask-ai-composer-placeholder"
            />
          ) : null}
        </div>
        <div className="ms-auto flex max-w-full min-w-0 items-center gap-1">
          {selection.kind === 'thread' ? (
            <Composer.NewChatSettings
              agent={selection.agent}
              menuAttributes={COMPOSER_PORTAL_ATTRIBUTES}
            />
          ) : null}
          <AgentSplitButton
            className="max-w-full min-w-0"
            primaryClassName="h-auto min-h-7 min-w-0 shrink whitespace-normal"
            primary={
              <>
                {primarySelection.kind === 'thread' ? (
                  <RegisteredAgentIcon
                    agentId={primarySelection.agent.id}
                    iconUrl={primarySelection.agent.iconUrl}
                    className="size-3.5"
                  />
                ) : primarySelection.kind === 'cli' ? (
                  <TargetIcon
                    id={cliIconTargetId(primarySelection.cli)}
                    className="size-3.5"
                    aria-hidden
                  />
                ) : primarySelection.kind === 'desktop' ? (
                  <TargetIcon id={primarySelection.target} className="size-3.5" aria-hidden />
                ) : null}
                <span className="min-w-0 break-words">
                  {primarySelection.kind === 'thread' ? (
                    <AskAgentNameLabel agentName={primarySelection.agent.name} />
                  ) : primarySelection.kind === 'cli' ? (
                    <span>
                      <Trans>Ask {TERMINAL_CLIS[primarySelection.cli].displayName} CLI</Trans>
                    </span>
                  ) : primarySelection.kind === 'desktop' ? (
                    <OpenDesktopAppLabel
                      displayName={getDisplayNameDefault(primarySelection.target)}
                    />
                  ) : (
                    <span>
                      <Trans>Ask</Trans>
                    </span>
                  )}
                </span>
                {primarySelection.kind === 'desktop' ? (
                  <ArrowUpRight aria-hidden className="size-3" />
                ) : null}
                {pending || showSubmissionPending ? (
                  <Spinner className="size-3.5" aria-hidden />
                ) : null}
              </>
            }
            onPrimary={submit}
            primaryDisabled={!canSend}
            enabledTargets={desktopAgents}
            selectedTargetId={isTerminalSelected ? null : (resolvedTarget?.id ?? null)}
            onSelectTarget={handleSelectAgent}
            threadAgents={enabledThreadAgents.map((agent) => ({
              key: `${agent.source}:${agent.id}`,
              id: agent.id,
              name: agent.name,
              ...(agent.iconUrl !== undefined ? { iconUrl: agent.iconUrl } : {}),
              selected:
                isThreadSelected &&
                defaultThreadAgent !== null &&
                defaultThreadAgent.source === agent.source &&
                defaultThreadAgent.id === agent.id,
              onSelect: () => handleSelectThreadAgent(agent),
            }))}
            onOpenSettings={configureAgents}
            onMenuOpenChange={(open) => {
              if (open) void refreshInstalledAgents();
            }}
            terminals={cliRows}
            unavailableTerminals={clisWithoutTerminal}
            menuEmptyState={
              <p className="px-2 py-1.5 text-sm text-muted-foreground" aria-live="polite">
                {agentProbePending ? (
                  <Trans>Checking for agents</Trans>
                ) : (
                  <Trans>No agents enabled</Trans>
                )}
              </p>
            }
            menuAttributes={COMPOSER_PORTAL_ATTRIBUTES}
            triggerAriaLabel={t`Choose agent`}
            testIds={{
              group: 'ask-ai-agent-group',
              primary: 'ask-ai-send',
              trigger: 'ask-ai-agent-trigger',
              menu: 'ask-ai-agent-menu',
              option: (id) => `ask-ai-agent-option-${id}`,
              threadAgent: (key) => `ask-ai-agent-option-thread-${key}`,
              settings: 'ask-ai-agent-option-settings',
              terminal: (cli) =>
                cli === 'claude'
                  ? 'ask-ai-agent-option-terminal'
                  : `ask-ai-agent-option-terminal-${cli}`,
            }}
          />
        </div>
      </div>
    </Composer.Frame>
  );
  const card = (
    <Composer.Provider
      state={{
        empty: isEmpty,
        commands: agentCommands ?? SLASH_COMMANDS_OFF,
        pages: OPEN_BRAIN_PAGES,
      }}
      actions={{ attachFiles: attachmentsAccepted ? ingestFiles : null }}
      meta={{ inputRef }}
    >
      {cardContent}
    </Composer.Provider>
  );

  if (folderMode) {
    return (
      <div className="shrink-0 pt-2 pb-3" data-testid="bottom-composer">
        <div className="mx-auto w-full max-w-4xl px-6">{card}</div>
      </div>
    );
  }

  return (
    <div
      className={cn(
        'pointer-events-none absolute inset-x-0 bottom-[var(--conflict-footer-height,0px)] z-20 pt-10 pb-2 editor-content-aligned',
        !overCanvas && 'bg-gradient-to-t from-background from-65% via-background to-transparent',
      )}
      data-testid="bottom-composer"
    >
      {card}
    </div>
  );
}
