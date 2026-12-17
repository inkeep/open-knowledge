import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { t } from '@lingui/core/macro';
import { hashKey } from '@tanstack/react-query';
import { preloadThreadView } from '@/components/acp/lazy-thread-view';
import type { AgentThreadLaunchDetail } from '@/components/handoff/thread-launch-events';
import { type ChatEntryPoint, clickStamp } from '@/lib/acp/chat-open-timing';
import { type EnabledOverrides, getEnabledOverrides } from '@/lib/acp/enabled-agents';
import {
  type AgentThreadLaunchRequest,
  launchAgentThread,
  type ThreadLaunchFailure,
} from '@/lib/acp/launch-agent-thread';
import { enabledThreadAgents } from '@/lib/acp/launcher-selection';
import type { ChatAgentRef } from '@/lib/acp/new-chat-draft';
import {
  getDefaultRegisteredAgent,
  getRegisteredAgentOptions,
  pickEffectiveDefaultAgent,
  type RegisteredAgent,
  subscribeToRegisteredAgents,
} from '@/lib/acp/registered-agents';
import type { AgentThreadClient } from '@/lib/acp/thread-client';
import {
  createThreadLaunchQueue,
  type ThreadLaunchIntent,
  type ThreadLaunchQueue,
} from '@/lib/acp/thread-launch-queue';
import { queryClient } from '@/lib/data/query-client';
import { toast } from '@/lib/toast';
import { DEVICE_SETTINGS_KEY } from '@/settings/root/device-settings';

export type ChatLaunchRequest = AgentThreadLaunchRequest & { readonly entryPoint: ChatEntryPoint };

export type ChatLaunchResult =
  | { readonly kind: 'started'; readonly chat: ThreadInfo | null }
  | { readonly kind: 'deduped' }
  | { readonly kind: 'failed'; readonly failure: ThreadLaunchFailure | null };

export function prepareChatLaunch(
  agent: ChatAgentRef,
  client: Pick<AgentThreadClient, 'signalIntent'>,
): void {
  preloadThreadView();
  void client.signalIntent(agent).catch(() => {});
}

export function prepareChatLaunchOutsideComposer(
  agent: ChatAgentRef,
  client: Pick<AgentThreadClient, 'newChat'>,
): (() => void) | null {
  if (client.newChat.composerHoldsFolder()) return null;
  preloadThreadView();
  const ticket = client.newChat.startOutsideComposer(agent);
  return ticket === null ? null : () => client.newChat.releaseIntent(ticket);
}

export function chatAgentKey(agent: ChatAgentRef): string {
  return `${agent.source}:${agent.id}`;
}

export function effectiveChatAgent(
  registered: readonly RegisteredAgent[],
  overrides: EnabledOverrides,
  defaultAgent: RegisteredAgent | null,
): RegisteredAgent | null {
  return pickEffectiveDefaultAgent(enabledThreadAgents(registered, overrides), defaultAgent);
}

function chooseChatAgent(requested: ChatAgentRef | null): ChatAgentRef | null {
  if (requested !== null) return requested;
  const agent = effectiveChatAgent(
    getRegisteredAgentOptions(),
    getEnabledOverrides(),
    getDefaultRegisteredAgent(),
  );
  return agent === null ? null : { source: agent.source, id: agent.id };
}

function watchChatAgent(onChange: () => void): () => void {
  const deviceSettings = hashKey(DEVICE_SETTINGS_KEY);
  const stopAgents = subscribeToRegisteredAgents(onChange);
  const stopSettings = queryClient.getQueryCache().subscribe(({ query }) => {
    if (query.queryHash === deviceSettings) onChange();
  });
  return () => {
    stopAgents();
    stopSettings();
  };
}

export async function launchChat(request: ChatLaunchRequest): Promise<ChatLaunchResult> {
  const clickedAt = request.clickedAt ?? clickStamp();
  let chat: ThreadInfo | null = null;
  let failure: ThreadLaunchFailure | null = null;
  const outcome = await launchAgentThread({
    ...request,
    clickedAt,
    onCreated: (info) => {
      chat = info;
      request.onCreated?.(info);
    },
    onFailure: (message, failed) => {
      failure = failed;
      request.onFailure?.(message, failed);
    },
  });
  if (outcome === 'deduped') {
    const message = t`Already starting a chat with this agent — try again in a moment.`;
    request.onFailure?.(message, { kind: 'busy' });
    if (request.toastOnFailure !== false) toast.show({ title: message, tone: 'error' });
    return { kind: 'deduped' };
  }
  if (outcome === 'started') return { kind: 'started', chat };
  return { kind: 'failed', failure };
}

export interface ChatLaunchHost {
  readonly launch: (
    request: ChatLaunchRequest,
    onSettled: (outcome: ChatLaunchResult['kind']) => void,
  ) => void;
  readonly openAgentSettings: () => void;
}

export interface ChatLaunches {
  readonly request: (detail: AgentThreadLaunchDetail) => void;
  readonly waiting: () => ThreadLaunchIntent | null;
  readonly subscribe: (listener: () => void) => () => void;
  readonly launch: (request: ChatLaunchRequest) => Promise<ChatLaunchResult>;
  readonly serve: (host: ChatLaunchHost) => () => void;
}

export interface ChatLaunchesOptions {
  readonly queue?: ThreadLaunchQueue;
}

export function createChatLaunches({
  queue = createThreadLaunchQueue(),
}: ChatLaunchesOptions = {}): ChatLaunches {
  const inFlight = new Map<string, Promise<ChatLaunchResult>>();
  const settingsShown = new Set<number>();
  const listeners = new Set<() => void>();
  let begunNonce: number | null = null;
  let host: ChatLaunchHost | null = null;
  let awaitedLaunch: Promise<unknown> | null = null;
  let draining = false;
  let drainAgain = false;

  const waiting = (): ThreadLaunchIntent | null => {
    const intent = queue.current();
    return intent === null || intent.nonce === begunNonce ? null : intent;
  };

  const notify = (): void => {
    for (const listener of listeners) listener();
  };

  const launch = (request: ChatLaunchRequest): Promise<ChatLaunchResult> => {
    const launching = launchChat(request);
    const key = chatAgentKey(request.agent);
    if (!inFlight.has(key)) {
      const release = () => inFlight.delete(key);
      inFlight.set(key, launching);
      void launching.then(release, release);
    }
    return launching;
  };

  const drainOnce = (): void => {
    const served = host;
    const intent = waiting();
    if (served === null || intent === null || intent.settingsPending === true) return;
    const agent = chooseChatAgent(intent.agent);
    if (agent === null) {
      if (!settingsShown.has(intent.nonce)) {
        settingsShown.add(intent.nonce);
        served.openAgentSettings();
      }
      intent.park?.();
      return;
    }
    const launchBefore = inFlight.get(chatAgentKey(agent));
    if (launchBefore !== undefined) {
      if (awaitedLaunch !== launchBefore) {
        awaitedLaunch = launchBefore;
        void launchBefore.then(drain, drain);
      }
      return;
    }
    begunNonce = intent.nonce;
    settingsShown.delete(intent.nonce);
    intent.begin?.();
    notify();
    let failureMessage: string | undefined;
    served.launch(
      {
        agent,
        onFailure: (message) => {
          failureMessage = message;
        },
        prompt: intent.prompt,
        documentPath: intent.documentPath,
        titleHint: intent.titleHint,
        attachments: intent.attachments ?? undefined,
        attachmentDraftId: intent.attachmentDraftId,
        newChatSettings: intent.newChatSettings,
        clickedAt: intent.clickedAt,
        entryPoint: intent.entryPoint ?? 'launch-request',
      },
      (outcome) => {
        const message = failureMessage;
        failureMessage = undefined;
        intent.onSettled?.(outcome === 'started', message);
      },
    );
  };

  function drain(): void {
    if (draining) {
      drainAgain = true;
      return;
    }
    draining = true;
    try {
      do {
        drainAgain = false;
        drainOnce();
      } while (drainAgain);
    } finally {
      draining = false;
    }
  }

  queue.subscribe(() => {
    notify();
    drain();
  });

  return {
    request: (detail) => queue.add(detail),
    waiting,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    launch,
    serve(served) {
      host = served;
      const stopWatching = watchChatAgent(drain);
      drain();
      return () => {
        stopWatching();
        if (host === served) host = null;
      };
    },
  };
}
