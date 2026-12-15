import type { HocuspocusProvider } from '@hocuspocus/provider';
import { LINEAGE_DOC_ID_KEY } from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import type {
  SlidevPluginReport,
  SlidevPluginStatus,
} from '@inkeep/openknowledge-core/desktop-bridge';
import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import type { SlidePreviewCopy } from '@inkeep/openknowledge-core/slides-preview';
import { cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { markPageAsCloudWeb } from '@/cloud-web/cloud-web-shell.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { brainCapabilities } from '@/lib/brain-capabilities';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import type { OkSlidesOpenResult } from '@/lib/desktop-bridge-types';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { createSlidevSettingFixture } from '@/settings/root/slidev-setting.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('./NotInSidebarIndicator', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./NotInSidebarIndicator')>();
  return { ...actual, NotInSidebarIndicator: () => null };
});

const BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const DOC = 'talks/Deck';
const DOC_ID = 'deck';
const documents: Y.Doc[] = [];
const pageMarks: HTMLMetaElement[] = [];

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

function deckProvider(): HocuspocusProvider {
  const document = new Y.Doc();
  document.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, DOC_ID);
  documents.push(document);
  document.getText('source').insert(0, '---\nslides: true\n---\nbody\n');
  return { document, on: () => {}, off: () => {} } as unknown as HocuspocusProvider;
}

function showDeviceBrain(server: string, folder: string): void {
  enterListedBrain({
    brain: { host: 'device', brainId: issued(parseDeviceBrainId(BRAIN_ID)) },
    server,
    name: 'notes',
    folder,
  });
}

const DESKTOP_WINDOWS = [
  ['a folder brain', () => showDeviceBrain('http://127.0.0.1:5173', '/Users/ada/notes')],
  [
    'a SQLite brain',
    () => showDeviceBrain('http://127.0.0.1:52001', '/Users/ada/.openknowledge/projects/notes'),
  ],
  [
    'a Cloud brain',
    () =>
      enterBrain({
        brain: {
          host: 'cloud',
          account: { server: issued(parseCloudServer('https://ok.example.com')), accountId: 'a-1' },
          workspaceId: 'w-1',
          brainId: issued(parseCloudBrainId(BRAIN_ID)),
        },
        name: 'Cloud notes',
      }),
  ],
] as const;

const SLIDEV_SIZE = { downloadMB: 164, installedMB: 531 };

function installSlidesBridge(initial: SlidevPluginStatus = { state: 'ready' }) {
  const plugin = { status: initial };
  const openCloud = vi.fn(
    async (_documentId: string, _copy: SlidePreviewCopy): Promise<OkSlidesOpenResult> => ({
      kind: 'open',
      ok: true,
    }),
  );
  const pluginStatus = vi.fn(
    async (): Promise<SlidevPluginReport> => ({ status: plugin.status, size: SLIDEV_SIZE }),
  );
  (window as unknown as { okDesktop?: unknown }).okDesktop = {
    platform: 'darwin',
    slides: { openCloud, pluginStatus },
  };
  return { openCloud, pluginStatus, plugin };
}

async function renderToolbar(
  provider: HocuspocusProvider,
  fixture: Awaited<ReturnType<typeof createSlidevSettingFixture>>,
) {
  const { DocumentPageActions } = await import('./DocumentPageActions');
  const { slideDecks } = brainCapabilities();
  const { Wrapper } = fixture;
  return renderWithI18n(
    <Wrapper>
      <TooltipProvider>
        <DocumentPageActions
          deckSourceOnly={slideDecks !== 'dual-mode'}
          activeDocName={DOC}
          activeProvider={provider}
          isSourceMode={false}
          sourceDisabled={false}
          onModeChange={() => {}}
          showAddPropertyButton={false}
          onAddProperty={() => {}}
        />
      </TooltipProvider>
    </Wrapper>,
  );
}

function expectSourceOnly(): void {
  const toggle = screen.getByRole('button', { name: 'Markdown editor' });
  expect(toggle).toHaveAttribute('aria-pressed', 'true');
  expect(toggle).toHaveAttribute('aria-disabled', 'true');
  expect(toggle).toHaveAccessibleDescription('Slidev decks are edited as Markdown source.');
}

afterEach(() => {
  cleanup();
  switchBrainScope({ brainPath: null });
  for (const document of documents.splice(0)) document.destroy();
  for (const mark of pageMarks.splice(0)) mark.remove();
  (window as unknown as { okDesktop?: unknown }).okDesktop = undefined;
  vi.restoreAllMocks();
});

describe('EditorToolbar — Slidev action gate', () => {
  test('a browser Cloud deck keeps source mode without a presentation action', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    pageMarks.push(markPageAsCloudWeb());
    await renderToolbar(deckProvider(), await createSlidevSettingFixture(true));

    expectSourceOnly();
    expect(screen.queryByTestId('slides-toolbar-action')).toBeNull();
    expect(consoleError).not.toHaveBeenCalled();
  });

  test('a deck in the web app on a local brain keeps both editors and has no presentation action', async () => {
    await renderToolbar(deckProvider(), await createSlidevSettingFixture(true));

    const toggle = screen.getByRole('button', { name: 'Markdown editor' });
    expect(toggle).not.toHaveAttribute('aria-disabled', 'true');
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByTestId('slides-toolbar-action')).toBeNull();
  });

  test.each(DESKTOP_WINDOWS)(
    'a deck in a Desktop window showing %s is source-only and opens the managed presentation by name',
    async (_name, showBrain) => {
      showBrain();
      const { openCloud } = installSlidesBridge();
      await renderToolbar(deckProvider(), await createSlidevSettingFixture(true));

      await userEvent.click(await screen.findByTestId('slides-toolbar-action'));

      await waitFor(() => expect(openCloud).toHaveBeenCalledOnce());
      expect(openCloud.mock.calls[0]?.[0]).toBe(DOC_ID);
      expectSourceOnly();
    },
  );

  test.each(DESKTOP_WINDOWS)(
    'a deck in a Desktop window showing %s waits for the managed Slidev download before offering Open in Slidev',
    async (_name, showBrain) => {
      showBrain();
      const { pluginStatus, plugin } = installSlidesBridge({ state: 'installing' });
      await renderToolbar(deckProvider(), await createSlidevSettingFixture(true));

      await vi.waitFor(() => expect(pluginStatus.mock.calls.length).toBeGreaterThanOrEqual(2), {
        timeout: 5_000,
      });
      expectSourceOnly();
      expect(screen.queryByTestId('slides-toolbar-action')).toBeNull();

      plugin.status = { state: 'ready' };
      expect(
        await screen.findByTestId('slides-toolbar-action', undefined, { timeout: 5_000 }),
      ).toBeVisible();
    },
  );

  test('a local brain deck keeps Open in Slidev after the Slidev download failed', async () => {
    showDeviceBrain('http://127.0.0.1:5173', '/Users/ada/notes');
    const { openCloud } = installSlidesBridge({ state: 'failed', reason: 'network' });
    await renderToolbar(deckProvider(), await createSlidevSettingFixture(true));

    await userEvent.click(await screen.findByTestId('slides-toolbar-action'));

    await waitFor(() => expect(openCloud).toHaveBeenCalledOnce());
  });

  test('a local brain deck loses Open in Slidev after the switch answers Off', async () => {
    showDeviceBrain('http://127.0.0.1:5173', '/Users/ada/notes');
    installSlidesBridge();
    const fixture = await createSlidevSettingFixture(true);
    await renderToolbar(deckProvider(), fixture);
    expect(await screen.findByTestId('slides-toolbar-action')).toBeVisible();
    await vi.waitFor(() =>
      expect(fixture.endpoint.connections.some((connection) => connection.state === 'open')).toBe(
        true,
      ),
    );
    const source = screen.getByRole('button', { name: 'Markdown editor' });
    await fixture.set(false);
    await waitFor(() => expect(screen.queryByTestId('slides-toolbar-action')).toBeNull());
    expect(source).toBeVisible();
  });
});

describe('EditorToolbar — no device place serves the Slidev setting', () => {
  test('the toolbar renders without the Slidev action and without an error', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    showDeviceBrain('http://127.0.0.1:5173', '/Users/ada/notes');
    installSlidesBridge();
    const { DocumentPageActions } = await import('./DocumentPageActions');
    const provider = deckProvider();
    const { QueryClientProvider } = await import('@tanstack/react-query');
    const { createQueryClient } = await import('@/lib/data/query-client');

    renderWithI18n(
      <QueryClientProvider client={createQueryClient()}>
        <TooltipProvider>
          <DocumentPageActions
            deckSourceOnly
            activeDocName={DOC}
            activeProvider={provider}
            isSourceMode={false}
            sourceDisabled={false}
            onModeChange={() => {}}
            showAddPropertyButton={false}
            onAddProperty={() => {}}
          />
        </TooltipProvider>
      </QueryClientProvider>,
    );
    await Promise.resolve();

    expect(screen.getByRole('button', { name: 'Markdown editor' })).toBeVisible();
    expect(screen.queryByTestId('slides-toolbar-action')).toBeNull();
    expect(consoleError).not.toHaveBeenCalled();
  });
});
