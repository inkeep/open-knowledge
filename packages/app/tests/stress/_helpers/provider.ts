import type { Page } from '@playwright/test';

export interface WaitForProviderOptions {
  timeout?: number;
}

export async function waitForActiveProviderSynced(
  page: Page,
  options: WaitForProviderOptions = {},
): Promise<void> {
  await page.waitForFunction(() => Boolean(window.__activeProvider?.isSynced), null, {
    timeout: options.timeout ?? 60_000,
  });
}

export async function installClockAfterSync(page: Page): Promise<void> {
  await waitForActiveProviderSynced(page);
  await page.clock.install();
}

export function syncedSystemProvider(page: Page, options: WaitForProviderOptions = {}) {
  return page.waitForFunction(
    () => {
      const providers = window.__providerPool?.session.websocket.configuration.providerMap;
      return [...(providers?.values() ?? [])].find(
        (provider) => provider.configuration.name === '__system__' && provider.isSynced,
      );
    },
    null,
    { timeout: options.timeout ?? 60_000 },
  );
}

export async function waitForSystemProviderSynced(
  page: Page,
  options: WaitForProviderOptions = {},
): Promise<void> {
  const system = await syncedSystemProvider(page, options);
  await system.dispose();
}
