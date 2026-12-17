import type { ResolvedNewChatSettings } from '@inkeep/openknowledge-core/acp/new-chat-settings';
import type { AttachmentPart } from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { OkNoteWindowMainAction } from '@inkeep/openknowledge-core/desktop-bridge';
import type { ChatEntryPoint } from '@/lib/acp/chat-open-timing';
import { heldNewChatSettings } from '@/lib/acp/held-new-chat-settings';
import type { ChatAgentRef } from '@/lib/acp/new-chat-draft';
import { routeNoteWindowActionToMain } from '@/lib/note-window-main-actions';

const THREAD_LAUNCH_EVENT = 'openknowledge:agent-thread-launch';

export interface AgentThreadLaunchDetail {
  readonly agent: ChatAgentRef | null;
  readonly prompt: string | null;
  readonly documentPath: string | null;
  readonly titleHint: string | null;
  readonly attachments: readonly AttachmentPart[] | null;
  readonly attachmentDraftId?: string;
  readonly newChatSettings?: ResolvedNewChatSettings | null;
  readonly clickedAt?: number;
  readonly entryPoint?: ChatEntryPoint;
  readonly onSettled?: (started: boolean | 'forwarded', message?: string) => void;
}

type NoteWindowAgentThreadAction = Extract<OkNoteWindowMainAction, { kind: 'agent-thread' }>;

function toNoteWindowAgentThreadAction(
  detail: AgentThreadLaunchDetail,
): NoteWindowAgentThreadAction {
  const { agent, prompt, documentPath, titleHint } = detail;
  return {
    kind: 'agent-thread',
    agentSource: agent?.source ?? 'registry',
    agentId: agent?.id ?? '',
    prompt,
    documentPath,
    titleHint,
    newChatSettings: heldNewChatSettings(agent?.id ?? ''),
  };
}

const OPENING_WINDOW_ONLY_KEYS: ReadonlySet<string> = new Set([
  'onSettled',
  'clickedAt',
  'entryPoint',
]);

function warnDroppedByNoteWindowChannel(
  detail: AgentThreadLaunchDetail,
  forwarded: NoteWindowAgentThreadAction,
): void {
  const forwardedKeys = new Set([...Object.keys(forwarded), 'agent']);
  for (const [key, value] of Object.entries(detail)) {
    if (forwardedKeys.has(key) || OPENING_WINDOW_ONLY_KEYS.has(key)) continue;
    const droppedCount = Array.isArray(value) ? value.length : value == null ? 0 : 1;
    if (droppedCount > 0) {
      console.warn(
        `[agent-threads] the note-window launch channel carries no ${key} — dropping`,
        droppedCount,
        'value(s) from the forwarded launch',
      );
    }
  }
}

export function requestAgentThreadLaunch(
  detail: AgentThreadLaunchDetail,
  target: Pick<Window, 'dispatchEvent'> | EventTarget = typeof window === 'undefined'
    ? new EventTarget()
    : window,
): void {
  const action = toNoteWindowAgentThreadAction(detail);
  if (
    routeNoteWindowActionToMain(action, target, (forwarded) =>
      detail.onSettled?.(forwarded ? 'forwarded' : false),
    )
  ) {
    warnDroppedByNoteWindowChannel(detail, action);
    return;
  }
  target.dispatchEvent(new CustomEvent<AgentThreadLaunchDetail>(THREAD_LAUNCH_EVENT, { detail }));
}

export function subscribeToAgentThreadLaunchRequests(
  onRequest: (detail: AgentThreadLaunchDetail) => void,
  target: Pick<Window, 'addEventListener' | 'removeEventListener'> | EventTarget = typeof window ===
  'undefined'
    ? new EventTarget()
    : window,
): () => void {
  const listener = (event: Event) => {
    const detail =
      event instanceof CustomEvent
        ? (event as CustomEvent<AgentThreadLaunchDetail>).detail
        : undefined;
    if (detail != null && 'agent' in detail) onRequest(detail);
  };
  target.addEventListener(THREAD_LAUNCH_EVENT, listener as EventListener);
  return () => target.removeEventListener(THREAD_LAUNCH_EVENT, listener as EventListener);
}
