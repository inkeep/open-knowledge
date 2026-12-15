import type { CloudAccountRef } from '@inkeep/openknowledge-core/names';
import type { AppChat, MenuAgent } from '@inkeep/openknowledge-core/server';

export interface AppChatsCloud {
  readonly signedOut: boolean;
  readonly listed: ReadonlySet<string> | null;
  readonly account: CloudAccountRef | null;
}

export interface AppChats {
  report(connection: number, chats: readonly AppChat[]): void;
  drop(connection: number): boolean;
  agents(cloud: AppChatsCloud): MenuAgent[];
}

function inScope(chat: AppChat, cloud: AppChatsCloud): boolean {
  switch (chat.brain.kind) {
    case 'folder':
      return true;
    case 'home': {
      const { place } = chat.brain;
      if (place.host === 'device') return true;
      if (cloud.signedOut) return false;
      return (
        cloud.account === null ||
        (cloud.account.server === place.account.server &&
          cloud.account.accountId === place.account.accountId)
      );
    }
    case 'cloud':
      if (cloud.signedOut) return false;
      return cloud.listed === null || cloud.listed.has(chat.brain.brainId);
  }
}

function chatAgent(chat: AppChat): MenuAgent {
  return {
    id: `chat:${chat.threadId}`,
    name: chat.title.trim() || chat.agentName,
    clientName: chat.agentId,
    lastSeen: chat.lastActivityAt,
    chatState: chat.state,
    cwd: null,
    pid: null,
    inApp: true,
    threadId: chat.threadId,
    projectSelector: null,
    ...(chat.brain.kind === 'home'
      ? {
          projectId: null,
          home: chat.brain.place,
          ...(chat.brain.name === undefined ? {} : { homeName: chat.brain.name }),
        }
      : { projectId: chat.brain.kind === 'cloud' ? chat.brain.brainId : chat.brain.projectId }),
  };
}

export function createAppChats(): AppChats {
  const reports = new Map<number, readonly AppChat[]>();
  return {
    report(connection, chats) {
      reports.set(connection, chats);
    },
    drop: (connection) => reports.delete(connection),
    agents(cloud) {
      const byThread = new Map<string, MenuAgent>();
      for (const chats of reports.values())
        for (const chat of chats)
          if (inScope(chat, cloud)) byThread.set(chat.threadId, chatAgent(chat));
      return [...byThread.values()].sort((a, b) => b.lastSeen - a.lastSeen);
    },
  };
}
