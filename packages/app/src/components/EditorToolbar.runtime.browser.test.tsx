import type { HocuspocusProvider } from '@hocuspocus/provider';
import { isEditableTextDocFile } from '@inkeep/openknowledge-core';
import { LINEAGE_DOC_ID_KEY } from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import * as actualLinguiMacro from '@lingui/react/macro';
import { act, cleanup, renderHook, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent as browserUser } from 'vitest/browser';
import * as Y from 'yjs';
import { Button } from '@/components/ui/base-button';
import { DropdownMenuItem } from '@/components/ui/base-dropdown-menu';
import { TooltipProvider } from '@/components/ui/tooltip';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainDirectoryScope } from '@/lib/brain-directory-scope';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { filesSettingsFixture } from '@/settings/root/files-settings-fixture.test-helper';
import { createSlidevSettingFixture } from '@/settings/root/slidev-setting.test-helper';
import { useSetting } from '@/settings/root/use-setting';
import { renderLinguiTemplate } from '@/test-utils/lingui-mock';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.doMock('@lingui/react/macro', () => ({
  ...actualLinguiMacro,
  Trans: ({ children }: { children: ReactNode }) => <>{children}</>,
  useLingui: () => ({ t: renderLinguiTemplate }),
}));

describe('EditorToolbar runtime layout', () => {
  afterEach(() => {
    cleanup();
    Reflect.deleteProperty(window, 'okDesktop');
  });

  async function renderToolbar(activePath = 'docs/Page.md') {
    const { DocumentPageActions } = await import('./DocumentPageActions');
    const { Wrapper } = filesSettingsFixture();

    renderWithI18n(
      <Wrapper>
        <TooltipProvider>
          <DocumentPageActions
            activePath={activePath}
            isSourceMode={false}
            sourceDisabled={false}
            onModeChange={() => {}}
            showAddPropertyButton={true}
            onAddProperty={() => {}}
          />
        </TooltipProvider>
      </Wrapper>,
    );
  }

  test('mode toggle is hidden for editable text docs, kept for markdown and Mermaid', async () => {
    await renderToolbar('src/util.ts');
    expect(screen.queryByRole('button', { name: 'Markdown editor' })).toBeNull();
    cleanup();

    await renderToolbar('docs/Page.md');
    expect(screen.getByRole('button', { name: 'Markdown editor' })).toBeTruthy();
    cleanup();

    await renderToolbar('assets/flow.mmd');
    expect(screen.getByRole('button', { name: 'Markdown editor' })).toBeTruthy();
  });

  test.each(['glossary.csv', 'settings.json'])(
    '%s omits the Markdown-only Add properties affordance',
    async (documentPath) => {
      expect(isEditableTextDocFile(documentPath)).toBe(true);
      await renderToolbar(documentPath);

      expect(screen.queryByRole('button', { name: /add properties/i })).toBeNull();
    },
  );

  test('a README the listing has not placed shows no Markdown controls until it is placed as a page', async () => {
    onTestFinished(() => __resetPageListCacheForTests());
    await renderToolbar('README');
    expect(screen.queryByRole('button', { name: 'Markdown editor' })).toBeNull();
    expect(screen.queryByRole('button', { name: /add properties/i })).toBeNull();

    act(() =>
      setPageListCache({
        pages: new Set(['README']),
        folderPaths: new Set(),
        filePaths: new Set(),
        pagesBySlug: new Map(),
        pageExtensions: new Map([['README', '.md']]),
        scope: brainDirectoryScope(),
      }),
    );

    expect(screen.getByRole('button', { name: 'Markdown editor' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /add properties/i })).toBeTruthy();
  });

  test('a Makefile the listing has not placed shows no Markdown controls, and none once placed as a file', async () => {
    onTestFinished(() => __resetPageListCacheForTests());
    await renderToolbar('Makefile');
    expect(screen.queryByRole('button', { name: 'Markdown editor' })).toBeNull();
    expect(screen.queryByRole('button', { name: /add properties/i })).toBeNull();

    act(() =>
      setPageListCache({
        pages: new Set(),
        folderPaths: new Set(),
        filePaths: new Set(['Makefile']),
        pagesBySlug: new Map(),
        scope: brainDirectoryScope(),
      }),
    );

    expect(screen.queryByRole('button', { name: 'Markdown editor' })).toBeNull();
    expect(screen.queryByRole('button', { name: /add properties/i })).toBeNull();
  });

  test('an external skill page offers Markdown mode without offering to add properties', async () => {
    await renderToolbar('__extskill__/writing');
    expect(screen.getByRole('button', { name: 'Markdown editor' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Add properties' })).toBeNull();
  });

  test('carries no document-panel toggle, which lives in the tab bar', async () => {
    await renderToolbar();

    expect(document.querySelector('[data-doc-panel-toggle]')).toBeNull();
  });
});

describe('EditorToolbar Slidev switch on a Cloud deck', () => {
  const documents: Y.Doc[] = [];

  afterEach(() => {
    cleanup();
    setBrainRuntime(false);
    setBrowserBrainId(null);
    switchBrainScope({ brainPath: null });
    for (const deck of documents.splice(0)) deck.destroy();
    Reflect.deleteProperty(window, 'okDesktop');
    localStorage.clear();
  });

  async function renderCloudDeck(enabled: boolean, width = 960) {
    const { Wrapper, set, endpoint } = await createSlidevSettingFixture(enabled);
    const brainId = parseCloudBrainId('11111111-2222-4333-8444-555555555555');
    const server = parseCloudServer('https://cloud.example');
    if (brainId === undefined || server === undefined)
      throw new Error('a fixture value was refused');
    setBrainRuntime(true);
    setBrowserBrainId(brainId);
    bindBrowserBrainPrincipal(brainPrincipalFor('editor'));
    enterBrain({
      brain: { host: 'cloud', account: { server, accountId: 'ada' }, workspaceId: 'w-1', brainId },
      name: 'Cloud brain',
    });
    const openCloud = vi.fn(async () => ({ kind: 'open' as const, ok: true as const }));
    (window as unknown as { okDesktop?: unknown }).okDesktop = {
      windowKind: 'main',
      config: {},
      platform: 'darwin',
      slides: {
        openCloud,
        pluginStatus: async () => ({
          status: { state: 'ready' },
          size: { downloadMB: 164, installedMB: 531 },
        }),
      },
    };
    const deck = new Y.Doc();
    documents.push(deck);
    deck.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, 'deck');
    deck.getText('source').insert(0, '---\nslides: true\n---\n# Deck\n');
    const provider = {
      document: deck,
      on: () => {},
      off: () => {},
    } as unknown as HocuspocusProvider;
    const { DocumentPageActions } = await import('./DocumentPageActions');
    await import('./SlidesToolbarControls');
    renderWithI18n(
      <Wrapper>
        <TooltipProvider>
          <div style={{ position: 'relative', width }}>
            <DocumentPageActions
              deckSourceOnly
              activePath="talks/Deck.md"
              activeProvider={provider}
              isSourceMode={false}
              sourceDisabled={false}
              onModeChange={() => {}}
              showAddPropertyButton={true}
              onAddProperty={() => {}}
              renderExport={(menu) =>
                menu ? <DropdownMenuItem>Copy page</DropdownMenuItem> : <Button>Copy page</Button>
              }
            />
          </div>
        </TooltipProvider>
      </Wrapper>,
    );
    await screen.findByTestId('editor-toolbar');
    await act(async () => {});
    return { openCloud, set, Wrapper, endpoint };
  }

  test('the inline Open in Slidev action launches while the switch is on and is gone once it is off', async () => {
    const { openCloud, set } = await renderCloudDeck(true);
    await browserUser.click(await screen.findByRole('button', { name: 'Open in Slidev' }));
    await waitFor(() => expect(openCloud).toHaveBeenCalledTimes(1));

    await set(false);
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Open in Slidev' })).toBeNull(),
    );
    expect(screen.queryByTestId('slides-toolbar-action')).toBeNull();
  });

  test('the toolbar waits for confirmation of On before offering to launch the deck', async () => {
    const { Wrapper, endpoint, set } = await renderCloudDeck(true);
    expect(await screen.findByRole('button', { name: 'Open in Slidev' })).toBeVisible();
    await set(false);
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Open in Slidev' })).toBeNull(),
    );
    const change = Promise.withResolvers<void>();
    endpoint.answerLocal('device.settings.update', async () => {
      await change.promise;
      return {
        settings: {
          'slides.enabled': {
            source: 'chosen',
            value: true,
            capabilities: { change: { allowed: true, reasons: [] } },
          },
        },
      };
    });
    const view = renderHook(
      () =>
        useSetting('slides.enabled', { setting: 'Slidev', location: 'Plugins', open: () => {} }),
      { wrapper: Wrapper },
    );
    await waitFor(() => expect(view.result.current.canChange).toBe(true));
    try {
      act(() => {
        expect(view.result.current.set(true)).toBe(true);
      });
      await waitFor(() => expect(view.result.current.value).toBe(true));
      expect(screen.getByRole('button', { name: 'Copy page' })).toBeVisible();
      expect(screen.queryByRole('button', { name: 'Open in Slidev' })).toBeNull();
    } finally {
      change.resolve();
    }
    expect(await screen.findByRole('button', { name: 'Open in Slidev' })).toBeVisible();
  });

  test('a Cloud deck opened with Slidev switched off offers no Open in Slidev action', async () => {
    await renderCloudDeck(false);
    expect(screen.getByRole('button', { name: 'Copy page' })).toBeVisible();
    expect(screen.queryByTestId('slides-toolbar-action')).toBeNull();
  });

  test('the compact overflow menu offers Open in Slidev only while the switch is on', async () => {
    const { openCloud, set } = await renderCloudDeck(true, 45);
    await browserUser.click(await screen.findByRole('button', { name: 'More actions' }));
    const mode = await screen.findByRole('menuitemcheckbox', { name: 'Markdown editor' });
    expect(mode).toBeChecked();
    expect(mode).toHaveAttribute('aria-disabled', 'true');
    expect(mode).toHaveAccessibleDescription('Slidev decks are edited as Markdown source.');
    mode.focus();
    await browserUser.keyboard('{Enter}');
    expect(mode).toBeChecked();
    await browserUser.click(await screen.findByRole('menuitem', { name: 'Open in Slidev' }));
    await waitFor(() => expect(openCloud).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());

    await set(false);
    await browserUser.click(screen.getByRole('button', { name: 'More actions' }));
    expect(await screen.findByRole('menuitem', { name: 'Copy page' })).toBeVisible();
    await waitFor(() =>
      expect(screen.queryByRole('menuitem', { name: 'Open in Slidev' })).toBeNull(),
    );
  });
});
