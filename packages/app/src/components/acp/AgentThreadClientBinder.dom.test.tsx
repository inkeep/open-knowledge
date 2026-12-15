import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { agentHostEndpoint, desktopHostsAgents } from '@/lib/acp/agent-host';
import {
  QUICK_AGENT,
  type RealAgentHost,
  startRealAgentHost,
} from '@/lib/acp/real-agent-host.test-helper';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { getShownBrain } from '@/lib/brain-scope';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { setBrainRuntime } from '@/lib/runtime-profile';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { AgentThreadClientBinder } from './AgentThreadClientBinder';

let host: RealAgentHost | null = null;

afterEach(async () => {
  cleanup();
  act(() => {
    getAgentThreadClient().setUrl(null);
  });
  delete window.okDesktop;
  setBrainRuntime(false);
  __resetServerCapabilitiesStoreForTests();
  vi.restoreAllMocks();
  await host?.close();
  host = null;
});

describe.skipIf(process.platform === 'win32')(
  'a Cloud folder window whose desktop agent host has no endpoint for it',
  () => {
    function cloudFolderWindow(): void {
      window.okDesktop = {
        config: {
          collabUrl: 'ws://localhost:5173/collab',
          apiOrigin: 'http://localhost:5173',
          projectPath: '/tmp/opened-folder',
          projectName: 'opened-folder',
          mode: 'editor',
          mcpLauncher: 'cloud',
        },
        agents: { endpoint: async () => ({ brainId: null, endpoint: null }) },
      } as unknown as OkDesktopBridge;
      setBrainRuntime(true);
    }

    function recordSocketUrls(): string[] {
      const opened: string[] = [];
      const Bridged = globalThis.WebSocket;
      vi.stubGlobal(
        'WebSocket',
        class extends Bridged {
          constructor(url: string) {
            super(url);
            opened.push(url);
          }
        },
      );
      return opened;
    }

    test('a standard window whose server runs no agents opens no agent channel of its own', async () => {
      host = await startRealAgentHost({ agents: [QUICK_AGENT] });
      const opened = recordSocketUrls();
      cloudFolderWindow();
      setAdvertisedServerCapabilities({ agentThreads: false });

      render(<AgentThreadClientBinder />);
      expect(desktopHostsAgents()).toBe(true);
      expect(await agentHostEndpoint(getShownBrain())).toBeNull();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });

      expect(opened).toEqual([]);
      expect(getAgentThreadClient().getConnectionStatus()).toBe('idle');
    }, 60_000);
  },
);
