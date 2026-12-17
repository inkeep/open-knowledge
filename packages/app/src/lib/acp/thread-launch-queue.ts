import type { ResolvedNewChatSettings } from '@inkeep/openknowledge-core/acp/new-chat-settings';
import type { AttachmentPart } from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { AgentThreadLaunchDetail } from '@/components/handoff/thread-launch-events';
import { clickStamp } from '@/lib/acp/chat-open-timing';
import { newChatSettingsFor } from '@/lib/acp/held-new-chat-settings';
import type { ChatAgentRef } from '@/lib/acp/new-chat-draft';

export interface ThreadLaunchIntent {
  readonly agent: ChatAgentRef | null;
  readonly prompt: string | null;
  readonly documentPath: string | null;
  readonly titleHint: string | null;
  readonly attachments: readonly AttachmentPart[] | null;
  readonly attachmentDraftId?: string;
  readonly newChatSettings?: AgentThreadLaunchDetail['newChatSettings'];
  readonly settingsPending?: boolean;
  readonly clickedAt?: number;
  readonly entryPoint?: AgentThreadLaunchDetail['entryPoint'];
  readonly onSettled?: AgentThreadLaunchDetail['onSettled'];
  readonly begin?: () => void;
  readonly park?: () => void;
  readonly nonce: number;
}

export interface ThreadLaunchQueue {
  readonly add: (detail: AgentThreadLaunchDetail) => void;
  readonly current: () => ThreadLaunchIntent | null;
  readonly subscribe: (listener: () => void) => () => void;
}

interface QueuedLaunch {
  readonly nonce: number;
  intent: ThreadLaunchIntent;
}

export function createThreadLaunchQueue(
  settingsAtSend: (
    agentId: string,
  ) =>
    | ResolvedNewChatSettings
    | undefined
    | Promise<ResolvedNewChatSettings | undefined> = newChatSettingsFor,
  now: () => number = clickStamp,
): ThreadLaunchQueue {
  let queued: readonly QueuedLaunch[] = [];
  const parked = new Set<number>();
  let lastNonce = 0;
  const listeners = new Set<() => void>();

  const current = (): ThreadLaunchIntent | null =>
    (queued.find((launch) => !parked.has(launch.nonce)) ?? queued[0])?.intent ?? null;

  const change = (apply: () => void): void => {
    const before = current();
    apply();
    if (current() === before) return;
    for (const listener of listeners) listener();
  };

  return {
    add(detail) {
      lastNonce += 1;
      const nonce = lastNonce;
      const clickedAt = detail.clickedAt ?? now();
      const intentWith = (
        settings: Pick<ThreadLaunchIntent, 'newChatSettings' | 'settingsPending'>,
      ): ThreadLaunchIntent => ({
        agent: detail.agent,
        prompt: detail.prompt,
        documentPath: detail.documentPath,
        titleHint: detail.titleHint,
        attachments: detail.attachments ?? null,
        attachmentDraftId: detail.attachmentDraftId,
        clickedAt,
        ...(detail.entryPoint === undefined ? {} : { entryPoint: detail.entryPoint }),
        settingsPending: false,
        ...settings,
        nonce,
        begin: () => change(() => parked.delete(nonce)),
        park: () =>
          change(() => {
            if (queued.includes(launch)) parked.add(nonce);
          }),
        onSettled: (started, message) => {
          change(() => {
            queued = queued.filter((other) => other !== launch);
            parked.delete(nonce);
          });
          detail.onSettled?.(started, message);
        },
      });
      const settings =
        detail.newChatSettings ??
        (detail.agent === null ? undefined : settingsAtSend(detail.agent.id));
      const launch: QueuedLaunch = {
        nonce,
        intent:
          settings instanceof Promise
            ? intentWith({ settingsPending: true })
            : intentWith({ newChatSettings: settings }),
      };
      if (settings instanceof Promise) {
        const ready = (read?: ResolvedNewChatSettings): void =>
          change(() => {
            launch.intent = intentWith({ newChatSettings: read });
          });
        settings.then(ready, () => ready());
      }
      change(() => {
        queued = [...queued, launch];
      });
    },
    current,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
