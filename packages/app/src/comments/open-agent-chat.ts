import type { BrainKey, HomeKey } from '@inkeep/openknowledge-core/names';

export type AgentChatHost = BrainKey | HomeKey;

interface OpenAgentChatRequest {
  readonly host: AgentChatHost;
  readonly chatId: string;
}

const OPEN_AGENT_CHAT_EVENT = 'openknowledge:open-agent-chat';

const bus: EventTarget = typeof window === 'undefined' ? new EventTarget() : window;

const subscribers = new Map<AgentChatHost, number>();
let pending: OpenAgentChatRequest | null = null;

export function requestOpenAgentChat(chatId: string, host: AgentChatHost): void {
  if (!subscribers.has(host)) {
    pending = { host, chatId };
    return;
  }
  bus.dispatchEvent(
    new CustomEvent<OpenAgentChatRequest>(OPEN_AGENT_CHAT_EVENT, { detail: { host, chatId } }),
  );
}

export function subscribeToOpenAgentChatRequests(
  onRequest: (chatId: string) => void,
  host: AgentChatHost,
): () => void {
  const handler = (event: Event): void => {
    const request: OpenAgentChatRequest | null = event instanceof CustomEvent ? event.detail : null;
    if (request?.host === host && request.chatId !== '') onRequest(request.chatId);
  };
  bus.addEventListener(OPEN_AGENT_CHAT_EVENT, handler);
  subscribers.set(host, (subscribers.get(host) ?? 0) + 1);
  if (pending?.host === host) {
    const { chatId } = pending;
    pending = null;
    onRequest(chatId);
  }
  return () => {
    const remaining = (subscribers.get(host) ?? 1) - 1;
    if (remaining === 0) subscribers.delete(host);
    else subscribers.set(host, remaining);
    bus.removeEventListener(OPEN_AGENT_CHAT_EVENT, handler);
  };
}
