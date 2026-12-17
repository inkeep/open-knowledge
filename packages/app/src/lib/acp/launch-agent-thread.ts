import type { ResolvedNewChatSettings } from '@inkeep/openknowledge-core/acp/new-chat-settings';
import {
  type AttachmentPart,
  launchFirstMessage,
  type ThreadInfo,
  type ThreadInstallFailureReason,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { t } from '@lingui/core/macro';
import { agentDisplayName } from '@/lib/acp/agent-display';
import { agentHostUnavailable, retryAgentHost } from '@/lib/acp/agent-host';
import type { ChatEntryPoint } from '@/lib/acp/chat-open-timing';
import { getRegisteredAgentOptions } from '@/lib/acp/registered-agents';
import {
  getAgentThreadClient,
  ThreadAttachmentsUnavailableError,
  ThreadChannelUnavailableError,
  ThreadCreateError,
  ThreadLaunchAbandonedError,
  threadInstallFailureOf,
} from '@/lib/acp/thread-client';
import {
  isEmptyThreadDraft,
  readThreadDraft,
  stageThreadDraft,
  stageThreadDraftContent,
  type ThreadDraftContent,
} from '@/lib/acp/thread-draft-staging';
import { adoptDraftLeftInUnsentChat } from '@/lib/acp/thread-draft-storage';
import { threadInstallFailureCopy } from '@/lib/acp/thread-install-failure-copy';
import { threadChannelUnavailableCopy } from '@/lib/acp/thread-refusal-copy';
import { holdFirstMessage, worthHolding } from '@/lib/acp/unsent-first-message';
import { getBrainScopeSignal } from '@/lib/brain-scope';
import { toast } from '@/lib/toast';

const IMAGE_CAPABILITY_WATCH_MS = 60_000;
const inflightLaunches = new WeakMap<object, Map<string, AbortSignal>>();

function launchesInFlightAt(client: object): Map<string, AbortSignal> {
  const known = inflightLaunches.get(client);
  if (known !== undefined) return known;
  const launches = new Map<string, AbortSignal>();
  inflightLaunches.set(client, launches);
  return launches;
}

export type ThreadLaunchOutcome = 'started' | 'deduped' | 'failed';

export type ThreadLaunchFailure =
  | { readonly kind: 'busy' }
  | { readonly kind: 'attachments-unavailable' }
  | { readonly kind: 'not-sent' }
  | { readonly kind: 'unconfirmed' }
  | { readonly kind: 'too-large' }
  | {
      readonly kind: 'refused';
      readonly message: string;
      readonly installReason: ThreadInstallFailureReason | null;
    };

function warnWhenLaunchedImagesAreUnsupported(
  info: ThreadInfo,
  attachments: readonly AttachmentPart[] | undefined,
  scope: AbortSignal,
): void {
  if (
    scope.aborted ||
    attachments === undefined ||
    !attachments.some((part) => part.kind === 'image' && part.path === undefined)
  )
    return;
  const client = getAgentThreadClient();
  const agentName = agentDisplayName(info.agent.name);
  const stop = () => {
    clearTimeout(timer);
    unsubscribe();
    scope.removeEventListener('abort', stop);
  };
  const check = () => {
    const capabilities = client.getThread(info.threadId)?.info.promptCapabilities;
    if (capabilities == null) return;
    stop();
    if (capabilities.image !== true)
      toast.show({ title: t`${agentName} doesn't accept image attachments.`, tone: 'error' });
  };
  const unsubscribe = client.subscribe(check);
  const timer = setTimeout(() => {
    console.warn(
      '[agent-threads] image capability still unknown for',
      info.threadId,
      'after the watch window — skipping the attachment warning',
    );
    stop();
  }, IMAGE_CAPABILITY_WATCH_MS);
  scope.addEventListener('abort', stop, { once: true });
  check();
}

function handOverDraftLeftInUnsentChat(threadId: string): void {
  const shown = readThreadDraft(threadId);
  if (shown !== null && !isEmptyThreadDraft(shown)) return;
  const left = adoptDraftLeftInUnsentChat(threadId);
  if (left !== null && shown !== null)
    stageThreadDraftContent(threadId, { doc: left, attachments: [] });
}

export type AgentThreadLaunchRequest = {
  readonly agent: { source: 'registry' | 'custom'; id: string };
  readonly agentName?: string;
  readonly documentPath?: string | null;
  readonly titleHint?: string | null;
  readonly attachments?: readonly AttachmentPart[];
  readonly attachmentDraftId?: string;
  readonly newChatSettings?: ResolvedNewChatSettings | null;
  readonly clickedAt?: number;
  readonly entryPoint?: ChatEntryPoint;
  readonly onFailure?: (message: string, failure: ThreadLaunchFailure) => void;
  readonly onCreated?: (info: ThreadInfo) => void;
  readonly stillWanted?: () => boolean;
  readonly toastOnFailure?: boolean;
} & (
  | { readonly prompt?: string | null; readonly stageDraft?: never }
  | { readonly prompt?: never; readonly stageDraft: string | ThreadDraftContent }
);

function launchFailureKind(
  err: unknown,
): 'attachments-unavailable' | 'channel-dropped' | 'thread-launch-failed' {
  if (err instanceof ThreadAttachmentsUnavailableError) return 'attachments-unavailable';
  if (err instanceof ThreadChannelUnavailableError && err.code === 'channel-dropped')
    return 'channel-dropped';
  return 'thread-launch-failed';
}

export function launchAgentThread({
  agent,
  agentName: givenAgentName,
  prompt = null,
  documentPath = null,
  titleHint = null,
  stageDraft,
  attachments,
  attachmentDraftId,
  newChatSettings,
  clickedAt,
  entryPoint,
  onFailure,
  onCreated,
  stillWanted,
  toastOnFailure = true,
}: AgentThreadLaunchRequest): Promise<ThreadLaunchOutcome> {
  const launchKey = `${agent.source}:${agent.id}`;
  const scope = getBrainScopeSignal();
  const client = getAgentThreadClient();
  const inFlight = launchesInFlightAt(client);
  if (inFlight.get(launchKey) === scope) return Promise.resolve('deduped');
  const opensEmpty = prompt === null && stageDraft == null && (attachments?.length ?? 0) === 0;
  inFlight.set(launchKey, scope);
  const firstMessage = launchFirstMessage({ prompt, titleHint, attachments });
  const fail = (message: string, failure: ThreadLaunchFailure, toastCopy = message) => {
    onFailure?.(message, failure);
    if (toastOnFailure)
      toast.show({
        title: toastCopy,
        tone: 'error',
        ...(agentHostUnavailable()
          ? { actions: { main: { kind: 'retry' as const, onSelect: retryAgentHost } } }
          : {}),
      });
    return 'failed' as const;
  };
  return client
    .createThread(
      {
        agent: { source: agent.source, id: agent.id },
        ...(attachmentDraftId === undefined ? {} : { attachmentDraftId }),
        prompt: prompt ?? undefined,
        documentPath: documentPath ?? undefined,
        titleHint: titleHint ?? undefined,
        ...(newChatSettings == null ? {} : { newChatSettings }),
        ...(attachments !== undefined && attachments.length > 0 ? { attachments } : {}),
      },
      (info) => {
        if (firstMessage !== null && worthHolding(firstMessage) && !scope.aborted)
          holdFirstMessage(info.threadId, firstMessage);
        onCreated?.(info);
      },
      {
        repeatSignal: scope,
        clickedAt,
        ...(entryPoint === undefined ? {} : { entryPoint }),
        ...(stillWanted === undefined ? {} : { stillWanted }),
      },
    )
    .then((info) => {
      warnWhenLaunchedImagesAreUnsupported(info, attachments, scope);
      if (opensEmpty && !scope.aborted) handOverDraftLeftInUnsentChat(info.threadId);
      if (stageDraft != null) {
        try {
          if (typeof stageDraft === 'string') stageThreadDraft(info.threadId, stageDraft);
          else stageThreadDraftContent(info.threadId, stageDraft);
        } catch {
          console.error('[agent-threads] draft staging failed', { kind: 'draft-staging-failed' });
        }
      }
      return 'started' as const;
    })
    .catch((err) => {
      if (scope.aborted || err instanceof ThreadLaunchAbandonedError) {
        console.error('[agent-threads] launch failed', {
          kind: launchFailureKind(err),
          brainLeft: scope.aborted,
        });
        return 'failed' as const;
      }
      if (err instanceof ThreadAttachmentsUnavailableError) {
        console.error('[agent-threads] launch failed', { kind: 'attachments-unavailable' });
        return fail(t`Attachments could not be prepared. Your draft was kept. Try again.`, {
          kind: 'attachments-unavailable',
        });
      }
      if (err instanceof ThreadChannelUnavailableError && err.code === 'channel-dropped') {
        console.error('[agent-threads] launch failed', { kind: 'channel-dropped' });
        return fail(
          t`The connection dropped before the chat started. Your draft was kept. If the chat doesn't appear, try again.`,
          { kind: 'unconfirmed' },
        );
      }
      if (err instanceof ThreadCreateError && err.code === 'unknown-thread') {
        console.error('[agent-threads] launch failed', { kind: 'chat-deleted' });
        return fail(t`This chat was deleted in another window. Your draft was kept.`, {
          kind: 'refused',
          message: err.message,
          installReason: null,
        });
      }
      const installReason = threadInstallFailureOf(err);
      const agentName =
        givenAgentName ??
        getRegisteredAgentOptions().find(
          (registered) => registered.source === agent.source && registered.id === agent.id,
        )?.name;
      const installCopy =
        installReason === null || agentName === undefined
          ? null
          : threadInstallFailureCopy(installReason, agentDisplayName(agentName));
      console.error('[agent-threads] launch failed', { kind: 'thread-launch-failed' });
      return fail(
        err instanceof ThreadCreateError
          ? installCopy === null
            ? err.message
            : `${installCopy} ${err.message}`
          : t`Message not sent. Your draft was kept. Reconnect and try again.`,
        err instanceof ThreadCreateError
          ? err.tooLarge
            ? { kind: 'too-large' }
            : { kind: 'refused', message: err.message, installReason }
          : err instanceof ThreadChannelUnavailableError
            ? { kind: 'not-sent' }
            : { kind: 'unconfirmed' },
        err instanceof ThreadChannelUnavailableError
          ? threadChannelUnavailableCopy()
          : (installCopy ?? t`Couldn't start the agent thread — please try again.`),
      );
    })
    .finally(() => {
      if (inFlight.get(launchKey) === scope) inFlight.delete(launchKey);
    });
}

export function hasInflightThreadLaunch(): boolean {
  return [...launchesInFlightAt(getAgentThreadClient()).values()].includes(getBrainScopeSignal());
}
