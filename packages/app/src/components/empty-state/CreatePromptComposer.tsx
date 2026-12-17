import type { AttachmentPart } from '@inkeep/openknowledge-core/acp/thread-protocol';
import {
  type HandoffTarget,
  type TargetData,
  TERMINAL_CLIS,
  type TerminalCli,
} from '@inkeep/openknowledge-core/handoff';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import type { JSONContent } from '@tiptap/core';
import {
  type ReactNode,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { localBrainPath } from '@/cloud-web/this-computer-paths';
import { PendingImageStrip } from '@/components/acp/PendingImageStrip';
import { Composer } from '@/components/Composer';
import {
  clearComposerDraft,
  getComposerDraft,
  setComposerDraftDoc,
} from '@/components/composer-draft-store';
import {
  type CreateScenario,
  useCreateSuggestions,
} from '@/components/empty-state/use-create-suggestions';
import { AgentLauncherButton } from '@/components/handoff/launcher/AgentLauncherButton';
import { NoAgentsNotice } from '@/components/handoff/launcher/NoAgentsNotice';
import {
  type LauncherTerminalCliSource,
  useAgentLauncherWithDefault,
} from '@/components/handoff/launcher/use-agent-launcher';
import { useClisWithoutTerminal } from '@/components/handoff/launcher/use-clis-without-terminal';
import {
  buildCreateHandoffInput,
  buildThreadLaunchInput,
  getDisplayNameDefault,
  openInstallUrl,
  startAgentThreadForInput,
  useHandoffDispatch,
} from '@/components/handoff/useHandoffDispatch';
import { AGENT_CONNECTIONS_SECTION_LABEL } from '@/components/settings/settings-section-labels';
import { Button } from '@/components/ui/base-button';
import type {
  ComposerAttachmentDropPolicy,
  ComposerMentionInputHandle,
} from '@/editor/ComposerMentionInput';
import {
  type MentionPageSource,
  OPEN_BRAIN_PAGES,
} from '@/editor/composer-mention/composer-mention';
import { SLASH_COMMANDS_OFF } from '@/editor/composer-mention/composer-slash-command';
import { useComposerAttachments } from '@/editor/use-composer-attachments';
import { useAgentCommands } from '@/lib/acp/agent-commands';
import { prepareChatLaunch } from '@/lib/acp/chat-launch';
import { clickStamp } from '@/lib/acp/chat-open-timing';
import {
  type LauncherRecipient,
  type LauncherSelection,
  launcherSelectionKey,
  launcherSelectionName,
} from '@/lib/acp/launcher-selection';
import { useAgentThreadClient } from '@/lib/acp/thread-client';
import { getShownBrain } from '@/lib/brain-scope';
import { VISIBLE_TARGETS } from '@/lib/handoff/targets';
import { hasValidPromptInput } from '@/lib/has-valid-prompt-input';
import {
  type ArrivalAsk,
  homeAskClickedAt,
  releaseHomeArrival,
  settleHomeAsk,
  takeArrivalPrompt,
  useHomeArrivalShown,
} from '@/lib/home-ask';
import { recordOnboardingUsedAgents } from '@/lib/onboarding-signals';
import { toast } from '@/lib/toast';
import {
  TERMINAL_CLI_ID,
  terminalCliId,
  threadAgentId,
  useStickyAgent,
} from '@/lib/unified-agent-store';
import { useBrain } from '@/lib/use-brain';
import { cn } from '@/lib/utils';

type ArrivalPlan =
  | { readonly kind: 'send'; readonly route: LauncherRecipient }
  | { readonly kind: 'refuse'; readonly reason: string };

export interface ComposerHandOffAsk {
  readonly instruction: string;
  readonly doc: JSONContent | null;
  readonly files: readonly File[];
  readonly seedFilesNotReceived: readonly File[];
  readonly agent: string;
  readonly agentName: string;
}

export type ComposerHandOffOutcome =
  | { readonly kind: 'not-handed-off' }
  | { readonly kind: 'handed-off' }
  | { readonly kind: 'refused'; readonly reason: string };

interface CreatePromptComposerProps {
  readonly scenario: CreateScenario;
  readonly className?: string;
  readonly actions?: ReactNode;
  readonly target?: ReactNode;
  readonly peek?: ReactNode;
  readonly onInputFocusChange?: (focused: boolean) => void;
  readonly onNoticeOnly?: () => void;
  readonly handOff?: (ask: ComposerHandOffAsk) => ComposerHandOffOutcome;
  readonly seedText?: string;
  readonly seedDoc?: JSONContent;
  readonly seedFiles?: readonly File[];
  readonly onChatStarted?: () => void;
  readonly onTransientDraftSent?: () => void;
  readonly onSeedReleased?: () => void;
  readonly onSeedFileRemoved?: (file: File) => void;
  readonly outsideApps?: boolean;
  readonly terminalCliSource?: LauncherTerminalCliSource['kind'];
  readonly pages?: MentionPageSource;
}

interface AskedArrival {
  readonly arrivalId: string;
  readonly content: string;
  readonly picks: number;
  readonly heldParts: readonly AttachmentPart[];
  readonly files: readonly File[];
}

function isAskBox(target: EventTarget): boolean {
  return target instanceof HTMLElement && target.isContentEditable;
}

export function CreatePromptComposer({
  scenario,
  className,
  actions,
  target,
  peek,
  onInputFocusChange,
  onNoticeOnly,
  handOff,
  seedText,
  seedDoc,
  seedFiles,
  onChatStarted,
  onTransientDraftSent,
  onSeedReleased,
  onSeedFileRemoved,
  outsideApps = true,
  terminalCliSource = 'window-terminal',
  pages = OPEN_BRAIN_PAGES,
}: CreatePromptComposerProps) {
  const { t } = useLingui();
  const { dispatch } = useHandoffDispatch();
  const workspace = useBrain();
  const stickyId = useStickyAgent();
  const clisWithoutTerminal = useClisWithoutTerminal();
  const launcher = useAgentLauncherWithDefault(stickyId, {
    outsideApps,
    terminalCliSource:
      terminalCliSource === 'confirmed'
        ? {
            kind: 'confirmed',
            clis: clisWithoutTerminal.confirmedClis,
            lastConfirmed: clisWithoutTerminal.lastConfirmedClis,
          }
        : { kind: terminalCliSource },
  });
  const {
    states,
    terminalLaunch,
    selection,
    selectedCli,
    defaultThreadAgent,
    probeSettled,
    noAgents: noAgentsInstalled,
    discoveryFailed,
    retryDiscovery,
  } = launcher;
  const threadSelected = selection.kind === 'thread';
  const acceptsFiles = threadSelected;
  const agentCommands = useAgentCommands(threadSelected ? selection.agent.id : null);
  const commands = agentCommands ?? SLASH_COMMANDS_OFF;
  const asksAnything = scenario === 'home' || scenario === 'existing-repo';
  const selectedAgentId: HandoffTarget | null = launcher.selectedTarget;
  const cliSelected = selectedCli !== null;

  const inputRef = useRef<ComposerMentionInputHandle>(null);
  const arrivalInInput = useRef<string | null>(null);
  const untouchedSeed = useRef<string | null>(null);
  const seedHeld = useRef(false);
  const [heldArrival, setHeldArrival] = useState<string | null>(null);
  const [waitingArrival, setWaitingArrival] = useState<ArrivalAsk | null>(null);

  const transientDraft = onTransientDraftSent !== undefined;
  const [initialDraftDoc] = useState(() =>
    transientDraft ? undefined : (getComposerDraft().doc ?? undefined),
  );

  const [launchError, setLaunchError] = useState<string | null>(null);
  const threadClient = useAgentThreadClient();
  const startsEarly = handOff === undefined;
  const {
    pendingAttachments,
    pendingUploads,
    refusedAttachments,
    removeRefused,
    fileOfRefused,
    prepareSubmission,
    getAttachments,
    filesOf,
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
    ...(startsEarly ? { newChatFolder: threadClient.newChat } : {}),
    onError: (message, phase) => {
      if (phase === 'preparation') setLaunchError(message);
      else toast.show({ title: message, tone: 'error' });
    },
  });

  const resolvedTarget: TargetData | null =
    selection.kind === 'desktop'
      ? (VISIBLE_TARGETS.find((target) => target.id === selection.target) ?? null)
      : null;
  const dropRefusalReason = ((): string | null => {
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
  const attachmentDrop: ComposerAttachmentDropPolicy = acceptsFiles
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

  const [isEmpty, setIsEmpty] = useState(true);

  const [showRequiredError, setShowRequiredError] = useState(false);

  function handleEmptyChange(nextEmpty: boolean) {
    setIsEmpty(nextEmpty);
    if (!nextEmpty) setShowRequiredError(false);
    if (nextEmpty && seedHeld.current) {
      seedHeld.current = false;
      releaseSeedFiles();
      onSeedReleased?.();
    }
  }

  const seedStaging = useRef<AbortController | null>(null);
  const attachSeedFiles = useEffectEvent(() => {
    if (seedStaging.current !== null || seedFiles === undefined || seedFiles.length === 0) return;
    seedStaging.current = new AbortController();
    void ingestFiles(seedFiles, seedStaging.current.signal);
  });

  function releaseSeedFiles() {
    if (seedStaging.current === null || seedFiles === undefined) return;
    seedStaging.current.abort();
    const seeded = new Set(seedFiles);
    const parts = getAttachments().filter((part) =>
      filesOf([part]).some((file) => seeded.has(file)),
    );
    if (parts.length > 0) clearSent(parts);
  }

  const receivedSeedFiles = useRef(new Set<File>());
  useEffect(() => {
    if (seedFiles === undefined) return;
    const seeded = new Set(seedFiles);
    for (const file of filesOf(pendingAttachments))
      if (seeded.has(file)) receivedSeedFiles.current.add(file);
  }, [pendingAttachments, seedFiles, filesOf]);

  const suggestions = useCreateSuggestions(scenario);

  const launchSequence = useRef(0);
  const submissionPending = useRef(false);
  const [pendingRecipient, setPendingRecipient] = useState<LauncherSelection | null>(null);
  const showSubmissionPending = window.okDesktop !== undefined && pendingRecipient !== null;

  function endArrival(arrival: string, sent: string) {
    if (arrivalInInput.current === arrival) {
      const doc = inputRef.current?.getDoc() ?? null;
      if (doc !== null && JSON.stringify(inputRef.current?.getContent()) !== sent)
        setComposerDraftDoc(doc);
      arrivalInInput.current = null;
      setHeldArrival(null);
    }
    settleHomeAsk(arrival);
  }

  function clearSentPrompt() {
    if (onTransientDraftSent) {
      onTransientDraftSent();
      return;
    }
    inputRef.current?.clear();
    if (arrivalInInput.current === null) {
      clearComposerDraft();
      return;
    }
    const savedDraft = getComposerDraft().doc;
    if (savedDraft !== null) inputRef.current?.setDoc(savedDraft);
    arrivalInInput.current = null;
    setHeldArrival(null);
  }

  async function launchThread(
    agent = defaultThreadAgent,
    home?: { readonly clickedAt: number | undefined },
  ) {
    const clickedAt = home?.clickedAt ?? clickStamp();
    if (pendingUploads.length > 0 || submissionPending.current) return;
    submissionPending.current = true;
    setPendingRecipient(agent === null ? { kind: 'none' } : { kind: 'thread', agent });
    const operation = async () => {
      const carriedArrival = arrivalInInput.current;
      const before = JSON.stringify(inputRef.current?.getContent());
      const { instruction, mentions } = inputRef.current?.getContent() ?? {
        instruction: '',
        mentions: [],
      };
      if (!hasValidPromptInput(instruction, mentions, false)) {
        setShowRequiredError(true);
        return;
      }
      const submission =
        window.okDesktop?.chatAttachments !== undefined ||
        window.okDesktop?.project?.checkTargetExists !== undefined
          ? await prepareSubmission()
          : { attachments: getAttachments(), attachmentDraftId: undefined };
      if (submission === null) return;
      const input = buildThreadLaunchInput({
        description: instruction,
        scenario,
        mentions,
        attachments: submission.attachments,
        attachmentDraftId: submission.attachmentDraftId,
      });
      const sequence = ++launchSequence.current;
      const attachedBefore = submission.attachments;
      await new Promise<void>((resolve) => {
        startAgentThreadForInput(input, {
          ...(agent === null ? {} : { agent: { source: agent.source, id: agent.id } }),
          clickedAt,
          entryPoint: home === undefined ? 'empty-state' : 'home',
          onSettled: (started, message) => {
            resolve();
            if (sequence === launchSequence.current) {
              if (!started) {
                setLaunchError(
                  message ?? t`Message not sent. Your draft was kept. Reconnect and try again.`,
                );
                return;
              }
              setLaunchError(null);
              if (started === true) {
                recordOnboardingUsedAgents();
                onChatStarted?.();
              }
              if (started === true && before === JSON.stringify(inputRef.current?.getContent())) {
                if (attachedBefore !== getAttachments()) {
                  if (window.okDesktop !== undefined) clearSent(attachedBefore);
                } else {
                  clearSentPrompt();
                  clearSent();
                }
              }
            }
            if (started !== false && carriedArrival !== null) endArrival(carriedArrival, before);
          },
        });
      });
    };
    await operation().finally(() => {
      submissionPending.current = false;
      setPendingRecipient(null);
    });
  }

  function refusesAttachments(): boolean {
    if (pendingAttachments.length === 0 && pendingUploads.length === 0) return false;
    toast.show({
      title: t`This agent doesn't accept attachments — remove them or choose an in-app agent.`,
      tone: 'error',
    });
    return true;
  }

  function launchCli(cli: TerminalCli) {
    if (submissionPending.current || terminalLaunch === null) return;
    const { instruction, mentions } = inputRef.current?.getContent() ?? {
      instruction: '',
      mentions: [],
    };
    if (!hasValidPromptInput(instruction, mentions, false)) {
      setShowRequiredError(true);
      return;
    }
    if (refusesAttachments()) return;
    const input = buildCreateHandoffInput({
      workspace,
      description: instruction,
      scenario,
      mentions,
    });
    if (input === null) return;
    const carriedArrival = arrivalInInput.current;
    const sent = JSON.stringify(inputRef.current?.getContent());
    const sequence = ++launchSequence.current;
    submissionPending.current = true;
    try {
      terminalLaunch.launchInTerminal(input, cli, (started) => {
        submissionPending.current = false;
        if (sequence !== launchSequence.current) return;
        if (!started) {
          setLaunchError(t`Message not sent. Your draft was kept. Reconnect and try again.`);
          return;
        }
        setLaunchError(null);
        recordOnboardingUsedAgents();
        onChatStarted?.();
        if (sent === JSON.stringify(inputRef.current?.getContent())) clearSentPrompt();
        if (carriedArrival !== null) endArrival(carriedArrival, sent);
      });
    } catch (error) {
      submissionPending.current = false;
      throw error;
    }
  }

  function handleCreate(targetId: HandoffTarget) {
    if (submissionPending.current) return;
    const { instruction, mentions } = inputRef.current?.getContent() ?? {
      instruction: '',
      mentions: [],
    };
    if (!hasValidPromptInput(instruction, mentions, false)) {
      setShowRequiredError(true);
      return;
    }
    if (refusesAttachments()) return;
    if (states[targetId]?.installed !== true) {
      const target = VISIBLE_TARGETS.find((candidate) => candidate.id === targetId);
      if (target) {
        void openInstallUrl(target);
        toast.show({
          title: t`${target.displayName} isn't installed yet — opening its download page.`,
          tone: 'info',
        });
      }
      return;
    }
    const input = buildCreateHandoffInput({
      workspace,
      description: instruction,
      scenario,
      mentions,
    });
    if (input === null) return;
    const carriedArrival = arrivalInInput.current;
    const handoff = dispatch(targetId, input, {
      installState: states[targetId],
      ...(carriedArrival === null ? {} : { failureShownBy: 'caller' as const }),
    });
    setLaunchError(null);
    if (carriedArrival === null) {
      clearSentPrompt();
      void handoff.then(({ ok }) => {
        if (ok) recordOnboardingUsedAgents();
      });
      return;
    }
    const before = JSON.stringify(inputRef.current?.getContent());
    const appName = getDisplayNameDefault(targetId);
    submissionPending.current = true;
    setPendingRecipient({ kind: 'desktop', target: targetId });
    const finish = (failure: string | null) => {
      submissionPending.current = false;
      setPendingRecipient(null);
      if (failure !== null) {
        setLaunchError(failure);
        return;
      }
      recordOnboardingUsedAgents();
      if (before === JSON.stringify(inputRef.current?.getContent())) clearSentPrompt();
      endArrival(carriedArrival, before);
    };
    void handoff.then(
      (outcome) =>
        finish(
          outcome.ok ? null : t`Not sent: ${appName} didn't open. Send again when you're ready.`,
        ),
      (error: unknown) => {
        console.error('[handoff] hand-off threw before the app could open', {
          target: targetId,
          detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
        });
        finish(t`Not sent`);
      },
    );
  }

  function handedOff(): boolean {
    if (handOff === undefined || selection.kind === 'none' || selection.kind === 'terminal')
      return false;
    const { instruction, mentions } = inputRef.current?.getContent() ?? {
      instruction: '',
      mentions: [],
    };
    const agent = launcherSelectionKey(selection);
    const agentName = launcherSelectionName(selection);
    if (!hasValidPromptInput(instruction, mentions, false) || agentName === null) return false;
    if (!threadSelected && refusesAttachments()) return true;
    const files = filesOf(getAttachments());
    const outcome = handOff({
      instruction: instruction.trim(),
      doc: inputRef.current?.getDoc() ?? null,
      files,
      seedFilesNotReceived: (seedFiles ?? []).filter(
        (file) => !receivedSeedFiles.current.has(file) && !files.includes(file),
      ),
      agent,
      agentName,
    });
    if (outcome.kind === 'not-handed-off') return false;
    if (outcome.kind === 'refused') {
      setLaunchError(outcome.reason);
      return true;
    }
    setLaunchError(null);
    clearSentPrompt();
    clearSent();
    return true;
  }

  function handleSubmit() {
    if (submissionPending.current || pendingUploads.length > 0 || handedOff()) return;
    if (threadSelected) {
      launchThread();
    } else if (cliSelected) {
      launchCli(selectedCli);
    } else if (selectedAgentId !== null) {
      handleCreate(selectedAgentId);
    }
  }

  function arrivalRoute(arrival: ArrivalAsk): LauncherRecipient | null {
    if (defaultThreadAgent !== null && threadAgentId(defaultThreadAgent) === arrival.agent)
      return { kind: 'thread', agent: defaultThreadAgent };
    const target = launcher.desktopTargets.find((candidate) => candidate.id === arrival.agent);
    if (target) return { kind: 'desktop', target: target.id };
    const brain = getShownBrain();
    if (
      terminalLaunch === null ||
      brain?.kind !== 'local' ||
      localBrainPath(brain.brain.brainId) !== arrival.brainPath.replace(/\/+$/, '')
    )
      return null;
    const cli = clisWithoutTerminal.confirmedClis.find(
      (cli) => terminalCliId(cli) === arrival.agent,
    );
    return cli === undefined ? null : { kind: 'cli', cli };
  }

  const sendArrival = useEffectEvent((route: LauncherRecipient, clickedAt?: number) => {
    switch (route.kind) {
      case 'thread':
        void launchThread(route.agent, { clickedAt });
        return;
      case 'desktop':
        handleCreate(route.target);
        return;
      case 'cli':
        launchCli(route.cli);
        return;
      default: {
        const exhaustive: never = route;
        throw new Error(`Unhandled Home recipient: ${String(exhaustive)}`);
      }
    }
  });

  const sendStagedArrival = useEffectEvent((staged: NonNullable<typeof arrivalStaged>) => {
    const { asked } = staged;
    const parts = getAttachments();
    const files = filesOf(parts);
    if (
      arrivalInInput.current === asked.arrivalId &&
      JSON.stringify(inputRef.current?.getContent()) === asked.content &&
      launcher.picks === asked.picks &&
      parts.length === asked.heldParts.length + asked.files.length &&
      asked.heldParts.every((part) => parts.includes(part)) &&
      asked.files.every((file) => files.includes(file))
    )
      sendArrival(staged.route, staged.clickedAt);
  });

  const filesDidNotArrive = t`Not sent: the files you picked on Home didn't come through. Attach them again, then send.`;
  const [arrivalStaged, setArrivalStaged] = useState<{
    readonly route: LauncherRecipient;
    readonly clickedAt: number | undefined;
    readonly asked: AskedArrival;
  } | null>(null);
  const receiveArrival = useEffectEvent((arrival: ArrivalAsk) => {
    arrivalInInput.current = arrival.id;
    if (arrival.doc === undefined || inputRef.current?.setDoc(arrival.doc) !== true)
      inputRef.current?.setText(arrival.prompt);
    const route = arrivalRoute(arrival);
    const homeAgent = arrival.agentName;
    const brainAgent = launcherSelectionName(selection);
    const plan: ArrivalPlan =
      route === null
        ? {
            kind: 'refuse',
            reason:
              brainAgent === null
                ? t`Not sent: ${homeAgent} isn't available in this brain, and no other agent is turned on. Turn one on, then send.`
                : t`Not sent: ${homeAgent} isn't available in this brain, which would use ${brainAgent}. Choose an agent, then send.`,
          }
        : arrival.files.length !== arrival.fileCount
          ? { kind: 'refuse', reason: filesDidNotArrive }
          : { kind: 'send', route };
    if (arrival.files.length === 0) {
      if (plan.kind === 'refuse') setLaunchError(plan.reason);
      else sendArrival(plan.route, homeAskClickedAt(arrival));
      return;
    }
    const before = getAttachments().length;
    const asked: AskedArrival = {
      arrivalId: arrival.id,
      content: JSON.stringify(inputRef.current?.getContent()),
      picks: launcher.picks,
      heldParts: getAttachments(),
      files: arrival.files,
    };
    void ingestFiles(arrival.files).then(() => {
      if (getAttachments().length - before !== arrival.files.length)
        setLaunchError(filesDidNotArrive);
      else if (plan.kind === 'refuse') setLaunchError(plan.reason);
      else setArrivalStaged({ route: plan.route, clickedAt: homeAskClickedAt(arrival), asked });
    });
  });

  const homeAskShown = useHomeArrivalShown();
  useEffect(() => {
    if (!homeAskShown || transientDraft) return;
    const arrival = takeArrivalPrompt(window.location.pathname);
    if (arrival === null) return;
    setHeldArrival(arrival.id);
    setWaitingArrival(arrival);
  }, [homeAskShown, transientDraft]);

  const cliCheckHolds =
    waitingArrival !== null &&
    clisWithoutTerminal.probePending &&
    waitingArrival.agent.startsWith(`${TERMINAL_CLI_ID}:`)
      ? waitingArrival
      : null;
  const arrivalCanLand =
    probeSettled &&
    (selection.kind !== 'none' || noAgentsInstalled) &&
    cliCheckHolds === null &&
    pendingRecipient === null;
  useEffect(() => {
    if (waitingArrival === null || !arrivalCanLand) return;
    setWaitingArrival(null);
    receiveArrival(waitingArrival);
  }, [waitingArrival, arrivalCanLand]);

  useEffect(() => {
    if (heldArrival === null) return;
    return () => releaseHomeArrival(heldArrival);
  }, [heldArrival]);

  useEffect(() => {
    if (arrivalStaged === null || pendingUploads.length > 0) return;
    setArrivalStaged(null);
    sendStagedArrival(arrivalStaged);
  }, [arrivalStaged, pendingUploads.length]);

  useEffect(() => {
    const input = inputRef.current;
    if (input === null) {
      seedHeld.current = false;
      untouchedSeed.current = null;
      return;
    }
    if (noAgentsInstalled) return;
    if (seedText === undefined || seedText === '') {
      if (untouchedSeed.current !== null) input.clear();
      untouchedSeed.current = null;
      return;
    }
    if (input.getContent().instruction.trim() !== '') return;
    seedHeld.current = true;
    untouchedSeed.current = seedText;
    if (seedDoc === undefined || !input.setDoc(seedDoc)) input.setText(seedText);
    attachSeedFiles();
    if (transientDraft) input.focus();
  }, [seedText, seedDoc, noAgentsInstalled, transientDraft]);

  const noticeOnly = noAgentsInstalled && pendingRecipient === null && heldArrival === null;
  const notifyNoticeOnly = useEffectEvent(() => onNoticeOnly?.());
  useLayoutEffect(() => {
    if (noticeOnly) notifyNoticeOnly();
  }, [noticeOnly]);

  function applySuggestion(prompt: string) {
    inputRef.current?.setText(prompt);
    inputRef.current?.focus();
  }

  const noAgentsTestIds = { notice: 'create-no-agents', configure: 'create-configure-agents' };
  const onRetryDiscovery = discoveryFailed ? retryDiscovery : undefined;
  if (noticeOnly) {
    if (actions === undefined && target === undefined)
      return (
        <NoAgentsNotice
          className={className}
          testIds={noAgentsTestIds}
          onRetry={onRetryDiscovery}
        />
      );
    return (
      <div className={cn('flex w-full flex-col gap-3', className)}>
        <NoAgentsNotice testIds={noAgentsTestIds} onRetry={onRetryDiscovery} />
        <div className="flex items-center gap-2">
          {target}
          {actions === undefined ? null : <div className="ms-auto">{actions}</div>}
        </div>
      </div>
    );
  }

  const showsSuggestions = scenario === 'new-project' && suggestions.length > 0;
  const checkingCli = cliCheckHolds?.agentName;

  const canCreate = pendingRecipient !== null || selection.kind !== 'none';

  const takeFiles = (files: readonly File[]): void => {
    if (!acceptsFiles) {
      inputRef.current?.refuseDrop(
        dropRefusalReason ?? t`This composer doesn't accept attachments.`,
      );
      return;
    }
    void ingestFiles(files);
  };
  const addsToPrompt = acceptsFiles || pages.kind !== 'none';

  return (
    <Composer.Provider
      state={{ empty: isEmpty, commands, pages }}
      actions={{ attachFiles: acceptsFiles ? ingestFiles : null }}
      meta={{ inputRef }}
    >
      <div className={cn('flex w-full flex-col gap-3', className)}>
        {noAgentsInstalled ? (
          <NoAgentsNotice testIds={noAgentsTestIds} onRetry={onRetryDiscovery} />
        ) : null}
        <div className={cn('relative isolate', noAgentsInstalled && peek !== undefined && 'mt-5')}>
          {peek}
          <Composer.Frame
            onPasteFiles={takeFiles}
            onDropFiles={takeFiles}
            data-testid="create-prompt-card"
            className={cn(
              'flex w-full flex-col rounded-2xl border border-border/60 bg-card shadow-sm',
              peek !== undefined && 'relative z-10',
            )}
          >
            <div
              className="contents"
              onFocusCapture={(event) => {
                if (isAskBox(event.target)) onInputFocusChange?.(true);
                if (startsEarly && selection.kind === 'thread')
                  prepareChatLaunch(selection.agent, threadClient);
              }}
              onBlurCapture={(event) => {
                if (isAskBox(event.target)) onInputFocusChange?.(false);
              }}
            >
              <Composer.Input
                ariaLabel={
                  scenario === 'skill' ? t`Describe the skill you want to create` : t`Ask an agent`
                }
                placeholder={
                  scenario === 'skill'
                    ? t`A PR reviewer, a release-notes writer, a deploy checklist...`
                    : asksAnything
                      ? t`Ask anything, or describe what you want to make`
                      : t`A team knowledge base, a personal wiki, project docs...`
                }
                attachmentDrop={attachmentDrop}
                onEmptyChange={handleEmptyChange}
                onContentChange={(doc) => {
                  if (transientDraft || arrivalInInput.current !== null) return;
                  if (
                    untouchedSeed.current !== null &&
                    inputRef.current?.getContent().instruction.trim() ===
                      untouchedSeed.current.trim()
                  )
                    return;
                  untouchedSeed.current = null;
                  setComposerDraftDoc(doc);
                }}
                onSubmit={handleSubmit}
                initialDoc={initialDraftDoc}
                className="max-h-96 overflow-y-auto px-4 py-3 text-sm leading-relaxed subtle-scrollbar [&_.ProseMirror]:min-h-16"
              />
            </div>
            {launchError !== null ? (
              <div role="alert" className="text-sm text-destructive">
                {launchError}
              </div>
            ) : null}
            <p
              role="status"
              aria-live="polite"
              className="px-4 text-muted-foreground text-xs not-empty:pb-1"
            >
              {checkingCli === undefined
                ? null
                : t`Checking that ${checkingCli} is on this computer before sending your prompt from Home.`}
            </p>
            {pendingAttachments.length > 0 ||
            pendingUploads.length > 0 ||
            refusedAttachments.length > 0 ? (
              <PendingImageStrip
                testIdPrefix="create-prompt"
                images={pendingAttachments}
                refused={refusedAttachments}
                onRemoveRefused={(id) => {
                  const file = fileOfRefused(id);
                  if (file !== undefined && seedFiles?.includes(file)) onSeedFileRemoved?.(file);
                  removeRefused(id);
                }}
                uploads={pendingUploads}
                onRemove={(index) => {
                  for (const file of filesOf(pendingAttachments.slice(index, index + 1)))
                    if (seedFiles?.includes(file)) onSeedFileRemoved?.(file);
                  removePendingAttachment(index);
                }}
              />
            ) : null}
            {pendingAttachments.length > 0 && dropRefusalReason !== null ? (
              <p aria-hidden="true" className="px-4 pb-1 text-muted-foreground text-xs">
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
            <div className="flex flex-wrap items-center justify-between gap-2 px-2 pb-2">
              <div className="flex min-w-0 items-center gap-1">
                {addsToPrompt ? (
                  <Composer.AddMenu testId="create-add-to-prompt">
                    <Composer.AttachFiles />
                    <Composer.Mention />
                    <Composer.Commands />
                  </Composer.AddMenu>
                ) : null}
                {target}
                {showRequiredError && isEmpty ? (
                  <p
                    role="alert"
                    className="text-1sm text-destructive"
                    data-testid="create-input-required"
                  >
                    {asksAnything ? (
                      <Trans>Type a question or request to continue</Trans>
                    ) : (
                      <Trans>Describe what you want to create to continue</Trans>
                    )}
                  </p>
                ) : null}
              </div>
              {!canCreate ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled
                  className="gap-1.5 text-[13.5px]"
                  data-testid="create-with-agent"
                >
                  <Trans>Create</Trans>
                </Button>
              ) : (
                <div className="flex min-w-0 items-center gap-1">
                  {selection.kind === 'thread' ? (
                    <Composer.NewChatSettings agent={selection.agent} />
                  ) : null}
                  <AgentLauncherButton
                    launcher={launcher}
                    onSend={handleSubmit}
                    sendDisabled={pendingUploads.length > 0}
                    pendingRecipient={pendingRecipient}
                    busy={showSubmissionPending}
                    unavailableTerminals={
                      terminalCliSource === 'window-terminal' && scenario !== 'home'
                        ? clisWithoutTerminal
                        : undefined
                    }
                    testIds={{
                      primary: 'create-with-agent',
                      trigger: 'create-with-agent-menu',
                      menu: 'create-with-agent-options',
                      option: (id) => `create-agent-option-${id}`,
                      threadAgent: (key) => `create-agent-option-thread-${key}`,
                      terminal: (cli) => `create-with-cli-${cli}`,
                      settings: 'create-agent-option-settings',
                    }}
                  />
                </div>
              )}
            </div>
          </Composer.Frame>
        </div>
        {showsSuggestions || actions !== undefined ? (
          <div className="flex flex-wrap items-center gap-2">
            {showsSuggestions ? (
              <>
                <span className="text-1sm text-muted-foreground">
                  <Trans>Try a prompt</Trans>
                </span>
                {suggestions.map((suggestion) => {
                  const Icon = suggestion.icon;
                  return (
                    <Button
                      key={suggestion.id}
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => applySuggestion(suggestion.prompt)}
                      className="gap-1.5 rounded-md font-normal text-muted-foreground hover:text-foreground"
                      data-testid={`create-suggestion-${suggestion.id}`}
                    >
                      <Icon className="size-3.5" aria-hidden="true" />
                      {suggestion.label}
                    </Button>
                  );
                })}
              </>
            ) : null}
            {actions === undefined ? null : <div className="ms-auto">{actions}</div>}
          </div>
        ) : null}
      </div>
    </Composer.Provider>
  );
}
