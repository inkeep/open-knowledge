import { useEffect, useState } from 'react';
import {
  agentThreadEndpoint,
  desktopHostsAgents,
  noteAgentHostAnswer,
  subscribeWindowReportTaken,
} from '@/lib/acp/agent-host';
import { startAgentSessionBanners } from '@/lib/acp/agent-session-banners';
import {
  bindAgentThreadAddress,
  getAgentThreadClient,
  threadUrlFromCollabUrl,
  useAppliedWindowView,
} from '@/lib/acp/thread-client';
import { useServerServesAgentThreads } from '@/lib/brain-capabilities';
import { useShownBrain } from '@/lib/brain-scope';
import { useCollabUrl } from '@/lib/use-collab-url';

async function loadDevThreadHarnessInstaller(): Promise<
  typeof import('@/lib/acp/dev-thread-harness').installAcpThreadHarness
> {
  const mod = await import('@/lib/acp/dev-thread-harness');
  return mod.installAcpThreadHarness;
}

export function AgentThreadClientBinder(): null {
  const { collabUrl, localServer } = useCollabUrl();
  const servesAgentThreads = useServerServesAgentThreads();
  const shownBrain = useShownBrain();
  const client = getAgentThreadClient(shownBrain, useAppliedWindowView());
  const [windowReportsTaken, setWindowReportsTaken] = useState(0);

  useEffect(
    () => subscribeWindowReportTaken(() => setWindowReportsTaken((taken) => taken + 1)),
    [],
  );

  useEffect(() => {
    if (!desktopHostsAgents()) {
      bindAgentThreadAddress(
        client,
        servesAgentThreads ? threadUrlFromCollabUrl(collabUrl, localServer) : null,
      );
      return;
    }
    void windowReportsTaken;
    let cancelled = false;
    void agentThreadEndpoint(shownBrain).then((endpoint) => {
      if (cancelled || endpoint === undefined) return;
      noteAgentHostAnswer(endpoint);
      bindAgentThreadAddress(client, endpoint?.threadUrl ?? null);
    });
    return () => {
      cancelled = true;
    };
  }, [client, collabUrl, localServer, servesAgentThreads, shownBrain, windowReportsTaken]);

  useEffect(() => {
    const notifications = window.okDesktop?.notifications;
    if (notifications === undefined) return;
    return startAgentSessionBanners({
      source: client,
      notifications,
      isFocused: () => document.hasFocus(),
    });
  }, [client]);

  useEffect(() => {
    if (!import.meta.env.DEV) return;
    let uninstall: (() => void) | null = null;
    let unmounted = false;
    loadDevThreadHarnessInstaller()
      .then((install) => {
        if (unmounted) return;
        uninstall = install(client);
      })
      .catch((err: unknown) => {
        console.warn(
          '[acp] dev thread harness unavailable; window.__acpThreadHarness will not be published',
          err,
        );
      });
    return () => {
      unmounted = true;
      uninstall?.();
    };
  }, [client]);

  return null;
}
