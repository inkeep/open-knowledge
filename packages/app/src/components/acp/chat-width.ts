import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { useSyncExternalStore } from 'react';
import { localItem } from '@/lib/browser-storage/web-storage';

export const CHAT_WIDTHS = {
  comfortable: { label: msg({ message: 'Comfortable', context: 'chat width' }), maxWidth: '46rem' },
  wide: { label: msg({ message: 'Wide', context: 'chat width' }), maxWidth: '60rem' },
  full: { label: msg({ message: 'Full', context: 'chat width' }), maxWidth: 'none' },
} as const satisfies Record<string, { label: MessageDescriptor; maxWidth: string }>;

export type ChatWidth = keyof typeof CHAT_WIDTHS;

export const CHAT_COLUMN_CLASS = 'mx-auto w-full max-w-(--ok-chat-column)';

const DEFAULT_CHAT_WIDTH: ChatWidth = 'wide';

const chatWidthItem = localItem('ok-acp-chat-width-v1', {
  per: 'app',
  because: 'the chat width is a personal layout preference for this computer, like the theme',
});

const chatWidthListeners = new Set<() => void>();
// precedent #project-scope-as-one-unit app-wide: mirrors the one chat width this computer keeps in local storage.
let chatWidth: ChatWidth | null = null;

export function isChatWidth(value: unknown): value is ChatWidth {
  return typeof value === 'string' && Object.hasOwn(CHAT_WIDTHS, value);
}

function parseChatWidth(value: string | null): ChatWidth {
  return isChatWidth(value) ? value : DEFAULT_CHAT_WIDTH;
}

function notifyChatWidthListeners(): void {
  for (const listener of chatWidthListeners) listener();
}

function loadChatWidth(): ChatWidth {
  chatWidth ??= parseChatWidth(chatWidthItem.read());
  return chatWidth;
}

export function saveChatWidth(width: ChatWidth): void {
  chatWidth = width;
  chatWidthItem.write(width);
  notifyChatWidthListeners();
}

function subscribeChatWidth(listener: () => void): () => void {
  chatWidthListeners.add(listener);
  return () => chatWidthListeners.delete(listener);
}

if (typeof globalThis.addEventListener === 'function') {
  chatWidthItem.watch((value) => {
    chatWidth = parseChatWidth(value);
    notifyChatWidthListeners();
  });
}

export function useChatWidth(): ChatWidth {
  return useSyncExternalStore(subscribeChatWidth, loadChatWidth, loadChatWidth);
}
