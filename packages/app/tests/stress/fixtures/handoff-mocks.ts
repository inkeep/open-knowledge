import { AGENT_REGISTRY, type HostSnapshot } from '@inkeep/openknowledge-core';
import type { Page } from '@playwright/test';

export interface InstallMap {
  readonly claude: boolean;
  readonly codex: boolean;
  readonly cursor: boolean;
}

export interface HandoffMockConfig {
  readonly install: InstallMap;
}

export interface CapturedHandoff {
  readonly anchorClicks: ReadonlyArray<string>;
  readonly openExternalCalls: ReadonlyArray<string>;
  readonly handoffApiCalls: ReadonlyArray<{
    readonly target: string;
    readonly url: string;
    readonly workspacePath?: string;
  }>;
}

function connectedAgentSnapshot(): HostSnapshot {
  return {
    probes: {
      env: 'desktop',
      satisfiers: Object.fromEntries(
        Object.values(AGENT_REGISTRY).flatMap((agent) =>
          agent.satisfiers
            .filter((satisfier) => satisfier.probe.mode === 'probeable')
            .map((satisfier) => [satisfier.id, { state: 'satisfied', strictness: [] }] as const),
        ),
      ),
    },
    detection: { detected: ['claude', 'codex', 'cursor'], probed: true },
  };
}

export async function installHandoffMocks(page: Page, cfg: HandoffMockConfig): Promise<void> {
  const connectionSnapshot = connectedAgentSnapshot();
  await page.route('**/v1/local/agents/hand-off', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({}),
    });
  });
  await page.route('**/v1/local/agents/apply-integrations', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        actions: [],
        conflicts: [],
        withheld: [],
        snapshot: connectionSnapshot,
      }),
    });
  });
  await page.route('**/v1/local/agents/installed', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(cfg.install),
    });
  });

  await page.addInitScript(() => {
    interface HandoffApiCall {
      target: string;
      url: string;
      workspacePath?: string;
    }
    interface HandoffMocksState {
      anchorClicks: string[];
      openExternalCalls: string[];
      handoffApiCalls: HandoffApiCall[];
      fakeTimeOffset: number;
      installedAgentsFetchResolved: boolean;
    }
    const mocks: HandoffMocksState = {
      anchorClicks: [],
      openExternalCalls: [],
      handoffApiCalls: [],
      fakeTimeOffset: 0,
      installedAgentsFetchResolved: false,
    };
    // biome-ignore lint/suspicious/noExplicitAny: test-only global attachment.
    (window as any).__handoffMocks__ = mocks;

    const originalFetch = window.fetch.bind(window);
    const wrappedFetch = async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<Response> => {
      try {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : (input as Request).url;
        if (new URL(url, window.location.href).pathname === '/v1/local/agents/hand-off') {
          if (init?.body && typeof init.body === 'string') {
            try {
              const parsed = JSON.parse(init.body) as {
                target?: string;
                url?: string;
                workspacePath?: string;
              };
              mocks.handoffApiCalls.push({
                target: parsed.target ?? '',
                url: parsed.url ?? '',
                ...(parsed.workspacePath !== undefined
                  ? { workspacePath: parsed.workspacePath }
                  : {}),
              });
            } catch {
              mocks.handoffApiCalls.push({ target: '', url: '' });
            }
          }
        }
      } catch {}
      const res = await originalFetch(input, init);
      try {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : (input as Request).url;
        if (new URL(url, window.location.href).pathname === '/v1/local/agents/installed') {
          mocks.installedAgentsFetchResolved = true;
        }
      } catch {}
      return res;
    };
    window.fetch = wrappedFetch as unknown as typeof window.fetch;

    const HANDOFF_SCHEMES = new Set(['claude:', 'codex:', 'cursor:']);
    const HANDOFF_HOSTS = new Set(['claude.ai']);
    const originalAnchorClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
      try {
        const u = new URL(this.href);
        if (HANDOFF_SCHEMES.has(u.protocol) || HANDOFF_HOSTS.has(u.hostname)) {
          mocks.anchorClicks.push(this.href);
          return;
        }
      } catch {}
      return originalAnchorClick.call(this);
    };

    const realDateNow = Date.now.bind(Date);
    Date.now = () => realDateNow() + mocks.fakeTimeOffset;
  });
}

export async function readCapturedHandoff(page: Page): Promise<CapturedHandoff> {
  return await page.evaluate(() => {
    // biome-ignore lint/suspicious/noExplicitAny: test-only global attachment.
    const mocks = (window as any).__handoffMocks__ as {
      anchorClicks: string[];
      openExternalCalls: string[];
      handoffApiCalls: { target: string; url: string; workspacePath?: string }[];
    };
    return {
      anchorClicks: [...mocks.anchorClicks],
      openExternalCalls: [...mocks.openExternalCalls],
      handoffApiCalls: mocks.handoffApiCalls.map((c) => ({ ...c })),
    };
  });
}

export async function updateWebInstallMap(page: Page, install: InstallMap): Promise<void> {
  await page.unroute('**/v1/local/agents/installed');
  await page.route('**/v1/local/agents/installed', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(install),
    });
  });
}

export async function advanceHandoffFakeTime(page: Page, ms: number): Promise<void> {
  await page.evaluate((delta) => {
    // biome-ignore lint/suspicious/noExplicitAny: test-only global attachment.
    const mocks = (window as any).__handoffMocks__;
    mocks.fakeTimeOffset += delta;
  }, ms);
}
