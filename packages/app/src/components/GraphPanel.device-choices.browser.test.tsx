import { I18nProvider } from '@lingui/react';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { i18n } from '@/lib/i18n';
import { DEVICE_SETTINGS_KEY } from '@/settings/root/device-settings';
import { createDeviceSettingsFixture } from '@/settings/root/device-settings-fixture.test-helper';
import { brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';

vi.mock('@/components/PageListContext', () => {
  const pages = pageListDouble({ pages: new Set(['docs/Active']) });
  return { usePageList: () => pages };
});
vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'light' }) }));

const { GraphPanel } = await import('./GraphPanel');

beforeEach(() => {
  localStorage.clear();
  const realFetch = globalThis.fetch;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      switch (brainApiRoute(input)) {
        case 'links/graph':
          return Response.json({ nodes: [], links: [], truncated: false });
        case 'links/hubs':
          return Response.json({ items: [] });
        case 'links/orphans':
          return Response.json({ items: [] });
        default:
          return realFetch(input, init);
      }
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

test('an open Graph follows a node choice another desktop window makes, and its own choice lands on this Mac', async () => {
  const device = createDeviceSettingsFixture();
  function Window({ children }: { children: ReactNode }) {
    return (
      <device.Wrapper>
        <I18nProvider i18n={i18n}>{children}</I18nProvider>
      </device.Wrapper>
    );
  }
  render(<GraphPanel activeDocName="docs/Active" />, { wrapper: Window });
  await vi.waitFor(() =>
    expect(device.client.getQueryState(DEVICE_SETTINGS_KEY)?.status).toBe('success'),
  );
  await userEvent.click(screen.getByRole('button', { name: 'Expand graph' }));
  await userEvent.click(await screen.findByRole('button', { name: 'Show external URL nodes' }));

  await vi.waitFor(async () =>
    expect((await device.settings.get()).settings['graph.urlNodesFullscreen']).toMatchObject({
      value: true,
      source: 'chosen',
    }),
  );
  expect(localStorage.getItem('ok-graph-fullscreen-url-nodes-v1')).toBeNull();

  await device.settings.update({ set: { 'graph.skillNodesFullscreen': false } });
  device.endpoint.sendEvent('settings');

  await screen.findByRole('button', { name: 'Show skill nodes' });
});
