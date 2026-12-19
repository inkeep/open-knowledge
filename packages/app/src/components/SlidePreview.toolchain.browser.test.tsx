import type { HocuspocusProvider } from '@hocuspocus/provider';
import { LINEAGE_DOC_ID_KEY } from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import type { SlidevPluginStatus } from '@inkeep/openknowledge-core/desktop-bridge';
import {
  createMemoryHistory,
  createRootRouteWithContext,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { useOpenSettingsPage } from '@/cloud-web/account-settings-opener';
import type { ShellRouterContext } from '@/cloud-web/router-context';
import { SettingsPageOpenerContext } from '@/components/settings/settings-page-opener';
import { createSlidevSettingFixture } from '@/settings/root/slidev-setting.test-helper';
import { PluginsSection } from '@/settings/sections/PluginsSection';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { SlidePreview } from './SlidePreview';
import { SLIDE_DECK_GRID_CLASS, SLIDE_DECK_SOURCE_CLASS } from './slide-deck-layout';

const operations: string[] = [];
const dispatch = vi.fn(async () => undefined);
const disposers: (() => void)[] = [];
let pluginStatus: SlidevPluginStatus = { state: 'absent' };
const SIZE = { downloadMB: 164, installedMB: 531 };

beforeEach(() => {
  operations.length = 0;
  dispatch.mockClear();
  pluginStatus = { state: 'absent' };
  vi.stubGlobal('okDesktop', {
    windowKind: 'note',
    menu: { dispatch },
    slides: {
      preview: vi.fn(async (body: { operation: string }) => {
        operations.push(body.operation);
        return body.operation === 'release'
          ? { ok: true, kind: 'released' }
          : { ok: false, retryable: false, diagnostic: { code: 'toolchain' } };
      }),
      pluginStatus: vi.fn(async () => ({ status: pluginStatus, size: SIZE })),
      installPlugin: vi.fn(async () => ({ status: pluginStatus, size: SIZE })),
    },
  });
});

afterEach(() => {
  cleanup();
  for (const dispose of disposers.splice(0)) dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function deckProvider(): HocuspocusProvider {
  const document = new Y.Doc();
  document.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, 'deck');
  disposers.push(() => document.destroy());
  return { document, on: () => {}, off: () => {} } as unknown as HocuspocusProvider;
}

async function openDeckPreview(slidesEnabled = false) {
  const provider = deckProvider();
  const { Wrapper } = await createSlidevSettingFixture(slidesEnabled);
  renderWithI18n(
    <Wrapper>
      <SlidePreview provider={provider} visible />
    </Wrapper>,
  );
  return provider.document;
}

test('a missing toolchain explains itself and is not reopened on timers or source edits', async () => {
  vi.useFakeTimers();
  const deck = await openDeckPreview(true);
  expect(
    await vi.waitFor(() => screen.getByText("Slidev isn't installed on this computer.")),
  ).toBeTruthy();
  await act(async () => {
    deck.getText('source').insert(0, 'Edit');
    await vi.advanceTimersByTimeAsync(60000);
  });
  expect(operations.filter((operation) => operation === 'open')).toHaveLength(1);
  expect(screen.queryByTestId('slide-preview-frame')).toBeNull();
});

test('a deck opens Plugins and waits for an On answer when the person returns', async () => {
  vi.stubGlobal('okDesktop', { ...window.okDesktop, windowKind: 'main' });
  const { Wrapper, endpoint } = await createSlidevSettingFixture();
  const change = Promise.withResolvers<void>();
  endpoint.answerLocal('device.settings.update', async () => {
    await change.promise;
    return {
      settings: {
        'slides.enabled': {
          value: true,
          source: 'chosen',
          capabilities: { change: { allowed: true, reasons: [] } },
        },
      },
    };
  });
  const provider = deckProvider();
  function Deck() {
    const openSettings = useOpenSettingsPage();
    return (
      <SettingsPageOpenerContext value={openSettings}>
        <SlidePreview provider={provider} visible />
      </SettingsPageOpenerContext>
    );
  }
  const root = createRootRouteWithContext<Pick<ShellRouterContext, 'windowKind'>>()({
    component: Outlet,
  });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: '/$workspace/$brain/', component: Deck }),
      createRoute({
        getParentRoute: () => root,
        path: '/~/account/plugins',
        component: () => <PluginsSection open={() => {}} />,
      }),
    ]),
    history: createMemoryHistory({ initialEntries: ['/acme/notes/'] }),
    context: { windowKind: 'main' },
  });
  renderWithI18n(
    <Wrapper>
      <RouterProvider router={router} />
    </Wrapper>,
  );
  expect(
    await screen.findByText(
      'Turn on the Slidev plugin in Settings to download Slidev for slide previews.',
    ),
  ).toBeTruthy();
  await userEvent.click(screen.getByRole('button', { name: 'Open Slidev settings' }));
  const toggle = await screen.findByRole('switch', { name: /^Slidev/ });
  expect(toggle).toBeVisible();
  expect(router.state.location.pathname).toBe('/~/account/plugins');
  expect(router.state.location.state.accountReturn).toMatchObject({
    workspace: 'acme',
    project: 'notes',
  });
  try {
    await userEvent.click(toggle);
    await vi.waitFor(() => expect(toggle).toBeChecked());
    await act(async () => router.history.back());
    expect(await screen.findByRole('button', { name: 'Open Slidev settings' })).toBeVisible();
    expect(operations).toEqual([]);
  } finally {
    change.resolve();
  }
  expect(await screen.findByText("Slidev isn't installed on this computer.")).toBeVisible();
  expect(operations).toEqual(['open']);
});

test('a missing toolchain in a note window requests Plugins in a main window', async () => {
  vi.stubGlobal('okDesktop', { ...window.okDesktop, config: { mcpLauncher: 'standard' } });
  await openDeckPreview(true);
  expect(await screen.findByText("Slidev isn't installed on this computer.")).toBeVisible();
  await userEvent.click(screen.getByRole('button', { name: 'Open Slidev settings' }));
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({
    kind: 'command',
    command: 'open-settings',
    section: 'plugins',
  });
});

test('with the plugin off the preview starts no Slidev, even when Slidev is installed', async () => {
  pluginStatus = { state: 'ready' };
  const { Wrapper } = await createSlidevSettingFixture();
  renderWithI18n(
    <Wrapper>
      <SlidePreview provider={deckProvider()} visible />
      <PluginsSection open={() => {}} />
    </Wrapper>,
  );
  expect(await screen.findByRole('switch', { name: /^Slidev/ })).not.toBeChecked();
  expect(
    await screen.findByText(
      'Turn on the Slidev plugin in Settings to download Slidev for slide previews.',
    ),
  ).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Open Slidev settings' })).toBeTruthy();
  expect(operations).toEqual([]);
});

test('a missing toolchain reopens the preview by itself once the plugin finishes installing', async () => {
  pluginStatus = { state: 'installing' };
  await openDeckPreview(true);
  expect((await screen.findByTestId('slidev-plugin-installing')).textContent).toBe(
    'Downloading Slidev (about 164 MB)',
  );
  expect(operations.filter((operation) => operation === 'open')).toHaveLength(1);

  pluginStatus = { state: 'ready' };

  await vi.waitFor(
    () => expect(operations.filter((operation) => operation === 'open')).toHaveLength(2),
    { timeout: 5000 },
  );
});

test('with the plugin off at the smallest Desktop window the Off message and its button fit the stacked preview', async () => {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(720, 480);
  const { Wrapper } = await createSlidevSettingFixture();
  renderWithI18n(
    <Wrapper>
      <div style={{ width: 357, height: 320 }}>
        <div className={SLIDE_DECK_GRID_CLASS} style={{ paddingBottom: 146 }}>
          <div className={SLIDE_DECK_SOURCE_CLASS} data-testid="deck-source">
            <div style={{ height: 500 }} />
          </div>
          <SlidePreview provider={deckProvider()} visible />
        </div>
      </div>
    </Wrapper>,
  );
  const button = await screen.findByRole('button', { name: 'Open Slidev settings' });
  const preview = screen.getByRole('region', { name: 'Slide preview' });
  const box = button.getBoundingClientRect();
  const pane = preview.getBoundingClientRect();
  const source = screen.getByTestId('deck-source').getBoundingClientRect();

  expect(box.bottom).toBeLessThanOrEqual(pane.bottom);
  expect(box.top).toBeGreaterThanOrEqual(pane.top);
  expect(source.bottom).toBeLessThanOrEqual(pane.top);
  expect(source.height).toBeGreaterThan(0);
});
