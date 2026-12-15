import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { hostsAgentChats } from '@/lib/acp/agent-host';
import { switchBrainScope } from '@/lib/brain-scope';
import { setBrainRuntime } from '@/lib/runtime-profile';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { PALETTE_COMMANDS, type PaletteCommandContext } from './command-palette-commands';

afterEach(() => {
  __resetServerCapabilitiesStoreForTests();
  vi.unstubAllGlobals();
});

function offeredChatHistoryMoves(chatHistorySide: 'left' | 'right'): string[] {
  const ctx = {
    bridge: null,
    singleFile: false,
    activeDocName: null,
    viewMenuState: {},
    chatHistorySide,
    agentChatsHosted: hostsAgentChats(),
  } as unknown as PaletteCommandContext;
  return PALETTE_COMMANDS.filter(
    (command) => command.id.startsWith('move-chat-history-') && command.available(ctx),
  ).map((command) => command.id);
}

function stubCloudDesktopWindow(): void {
  vi.stubGlobal('window', {
    okDesktop: { config: { mcpLauncher: 'cloud' }, agents: {} },
  });
  onTestFinished(() => switchBrainScope({ brainPath: null }));
  setBrainRuntime(true);
}

describe('chat history side palette commands', () => {
  test.each([
    ['right', ['move-chat-history-left']],
    ['left', ['move-chat-history-right']],
  ] as const)(
    'where the server hosts agent chats, with chat history on the %s, the palette offers only the move to the other side',
    (side, offered) => {
      setAdvertisedServerCapabilities({ agentThreads: true });
      expect(offeredChatHistoryMoves(side)).toEqual(offered);
    },
  );

  test('a Cloud desktop window, whose agent chats run on the desktop, offers the move', () => {
    setAdvertisedServerCapabilities({ agentThreads: false });
    stubCloudDesktopWindow();
    expect(offeredChatHistoryMoves('right')).toEqual(['move-chat-history-left']);
  });

  test.each(['left', 'right'] as const)(
    'a window without agent chats, such as Cloud web, offers neither move with chat history on the %s',
    (side) => {
      setAdvertisedServerCapabilities({ agentThreads: false });
      expect(offeredChatHistoryMoves(side)).toEqual([]);
    },
  );
});
