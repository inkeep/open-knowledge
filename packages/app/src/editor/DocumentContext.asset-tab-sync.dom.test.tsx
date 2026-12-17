import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { setBrainRuntime } from '@/lib/runtime-profile';

vi.doMock('@/lib/use-collab-url', () => ({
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
const { assetTabId, docTabId } = await import('./editor-tabs');
const { documentIndexOf } = await import('./document-index');
const { __resetPageListCacheForTests, setPageListCache } = await import('./page-list-cache');

const CONFIG = 'package.json';

function Harness() {
  const ctx = useDocumentContext();
  const sync = (listed: { pages?: string[]; assetPaths?: string[]; filePaths?: string[] }) => {
    const listing = {
      pages: new Set(listed.pages ?? []),
      folderPaths: new Set<string>(),
      assetPaths: new Set(listed.assetPaths ?? []),
      filePaths: new Set(listed.filePaths ?? []),
    };
    setPageListCache({
      ...listing,
      pagesBySlug: new Map(),
      documentIndex: documentIndexOf(
        new Set([...listing.pages].map((documentPath) => storedDocumentPath(documentPath))),
        true,
      ),
    });
    ctx.syncOpenTabsWithKnownTargets(listing);
  };
  return (
    <>
      <span data-testid="open-tabs">{ctx.openTabs.join('|')}</span>
      <span data-testid="visible-tabs">{ctx.visibleTabIds.join('|')}</span>
      <span data-testid="active-tab">{ctx.activeTabId ?? ''}</span>
      <span data-testid="active-target">
        {ctx.activeTarget ? `${ctx.activeTarget.kind}:${ctx.activeTarget.target}` : ''}
      </span>
      <button
        type="button"
        onClick={() =>
          ctx.openTarget(
            { kind: 'asset', target: CONFIG, assetPath: CONFIG, mediaKind: 'text' },
            { disposition: 'permanent', consumeActiveNewTab: false },
          )
        }
      >
        Open config as a file
      </button>
      <button
        type="button"
        onClick={() =>
          ctx.openTarget(
            { kind: 'doc', target: CONFIG, documentPath: CONFIG },
            { disposition: 'permanent', consumeActiveNewTab: false },
          )
        }
      >
        Open config as a document
      </button>
      <button
        type="button"
        onClick={() =>
          ctx.openTarget(
            { kind: 'asset', target: 'logo.png', assetPath: 'logo.png', mediaKind: 'image' },
            { disposition: 'permanent', consumeActiveNewTab: false },
          )
        }
      >
        Open logo
      </button>
      <button type="button" onClick={() => sync({ pages: [CONFIG], assetPaths: ['logo.png'] })}>
        Sync config as a document
      </button>
      <button
        type="button"
        onClick={() => sync({ pages: [CONFIG], filePaths: [CONFIG], assetPaths: ['logo.png'] })}
      >
        Sync config as a file
      </button>
      <button type="button" onClick={() => sync({ assetPaths: ['logo.png'] })}>
        Sync without config
      </button>
    </>
  );
}

async function renderHarness() {
  render(
    <DocumentProvider>
      <Harness />
    </DocumentProvider>,
  );
  await act(async () => {});
}

async function openConfigThenSync(syncLabel: string) {
  const user = userEvent.setup();
  await renderHarness();
  await user.click(screen.getByRole('button', { name: 'Open logo' }));
  await user.click(screen.getByRole('button', { name: 'Open config as a file' }));
  expect(screen.getByTestId('active-tab').textContent).toBe(assetTabId(CONFIG));
  await user.click(screen.getByRole('button', { name: syncLabel }));
  await act(async () => {});
}

afterEach(() => {
  cleanup();
  __resetPageListCacheForTests();
  window.localStorage.clear();
  window.location.hash = '';
});

describe('an open file tab after the page list loads', () => {
  test('becomes the document tab when the listing knows its path only as a document', async () => {
    await openConfigThenSync('Sync config as a document');

    expect(screen.getByTestId('open-tabs').textContent).toBe(
      [assetTabId('logo.png'), docTabId(CONFIG)].join('|'),
    );
    expect(screen.getByTestId('active-tab').textContent).toBe(docTabId(CONFIG));
    expect(screen.getByTestId('active-target').textContent).toBe(`doc:${CONFIG}`);
    expect(window.location.hash).toBe(`#/${CONFIG}`);
  });

  test('stays a file tab when the listing knows its path as a file', async () => {
    await openConfigThenSync('Sync config as a file');

    expect(screen.getByTestId('open-tabs').textContent).toBe(
      [assetTabId('logo.png'), assetTabId(CONFIG)].join('|'),
    );
    expect(screen.getByTestId('active-target').textContent).toBe(`asset:${CONFIG}`);
  });

  test('is still closed when the listing does not know its path', async () => {
    await openConfigThenSync('Sync without config');

    expect(screen.getByTestId('open-tabs').textContent).toBe(assetTabId('logo.png'));
  });

  test('keeps its place among the open tabs when it becomes the document tab', async () => {
    const user = userEvent.setup();
    await renderHarness();
    await user.click(screen.getByRole('button', { name: 'Open config as a file' }));
    await user.click(screen.getByRole('button', { name: 'Open logo' }));
    await user.click(screen.getByRole('button', { name: 'Sync config as a document' }));
    await act(async () => {});

    const order = [docTabId(CONFIG), assetTabId('logo.png')].join('|');
    expect(screen.getByTestId('open-tabs').textContent).toBe(order);
    expect(screen.getByTestId('visible-tabs').textContent).toBe(order);
    expect(screen.getByTestId('active-tab').textContent).toBe(assetTabId('logo.png'));
  });

  test('hands focus and the hash to the document tab it merges into', async () => {
    const user = userEvent.setup();
    await renderHarness();
    await user.click(screen.getByRole('button', { name: 'Open logo' }));
    await user.click(screen.getByRole('button', { name: 'Open config as a document' }));
    await user.click(screen.getByRole('button', { name: 'Open config as a file' }));
    expect(screen.getByTestId('open-tabs').textContent).toBe(
      [assetTabId('logo.png'), docTabId(CONFIG), assetTabId(CONFIG)].join('|'),
    );
    expect(screen.getByTestId('active-tab').textContent).toBe(assetTabId(CONFIG));

    await user.click(screen.getByRole('button', { name: 'Sync config as a document' }));
    await act(async () => {});

    expect(screen.getByTestId('open-tabs').textContent).toBe(
      [assetTabId('logo.png'), docTabId(CONFIG)].join('|'),
    );
    expect(screen.getByTestId('active-tab').textContent).toBe(docTabId(CONFIG));
    expect(screen.getByTestId('active-target').textContent).toBe(`doc:${CONFIG}`);
    expect(window.location.hash).toBe(`#/${CONFIG}`);
  });
});
