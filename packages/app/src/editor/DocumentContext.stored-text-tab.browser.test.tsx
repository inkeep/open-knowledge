import { cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Button } from '@/components/ui/base-button';
import { installSettingsApi, type SettingsApiFake } from '@/lib/data/settings-api.test-helper';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('@/lib/use-collab-url', () => ({
  useCollabUrl: () => ({
    collabUrl: 'ws://localhost:1/collab',
    attempts: 0,
    terminal: false,
    lastError: null,
    retry: () => {},
  }),
}));

setBrainRuntime(false);

const { DocumentProvider, useDocumentContext } = await import('./DocumentContext');
const { docTabId } = await import('./editor-tabs');

const STORED_TEXT = 'notes/latin1.txt';
const PAGE = 'notes/alpha';
const REMOVED_PAGE = 'notes/beta';
const ADDED_PAGE = 'notes/gamma';

function Harness() {
  const ctx = useDocumentContext();
  const list = (pages: readonly string[]) =>
    ctx.syncOpenTabsWithKnownTargets({
      pages: new Set(pages),
      pageExtensions: new Map(pages.map((page) => [page, '.md'])),
      folderPaths: new Set(['notes']),
      assetPaths: new Set([STORED_TEXT]),
      filePaths: new Set<string>(),
    });
  const open = (documentPath: string) =>
    ctx.openTarget(
      { kind: 'doc', target: documentPath, documentPath },
      { disposition: 'permanent', consumeActiveNewTab: false },
    );
  return (
    <>
      <span data-testid="open-tabs">{ctx.openTabs.join('|')}</span>
      <span data-testid="active-tab">{ctx.activeTabId ?? ''}</span>
      <Button onClick={() => open(STORED_TEXT)}>Open latin1.txt</Button>
      <Button onClick={() => open(REMOVED_PAGE)}>Open the page beta.md</Button>
      <Button onClick={() => open(PAGE)}>Open the page alpha.md</Button>
      <Button onClick={() => list([PAGE, REMOVED_PAGE])}>List the folder</Button>
      <Button onClick={() => list([PAGE, ADDED_PAGE])}>
        List the folder after beta.md is replaced by gamma.md
      </Button>
    </>
  );
}

async function click(name: string) {
  await userEvent.click(screen.getByRole('button', { name }));
}

let settingsApi: SettingsApiFake | undefined;

beforeEach(() => {
  settingsApi = installSettingsApi();
});

afterEach(() => {
  cleanup();
  settingsApi?.uninstall();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  window.location.hash = '';
});

describe('a local text file the listing stores, open in a background tab', () => {
  test('stays open when the listing drops another page and adds one', async () => {
    renderWithI18n(
      <DocumentProvider>
        <Harness />
      </DocumentProvider>,
    );
    await click('List the folder');
    await click('Open latin1.txt');
    await click('Open the page beta.md');
    await click('Open the page alpha.md');
    await waitFor(() =>
      expect(screen.getByTestId('open-tabs').textContent).toBe(
        `${docTabId(STORED_TEXT)}|${docTabId(REMOVED_PAGE)}|${docTabId(PAGE)}`,
      ),
    );
    expect(screen.getByTestId('active-tab').textContent).toBe(docTabId(PAGE));

    await click('List the folder after beta.md is replaced by gamma.md');

    await waitFor(() =>
      expect(screen.getByTestId('open-tabs').textContent).toBe(
        `${docTabId(STORED_TEXT)}|${docTabId(PAGE)}`,
      ),
    );
    expect(screen.getByTestId('active-tab').textContent).toBe(docTabId(PAGE));
  });
});
