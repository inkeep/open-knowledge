import { cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Button } from '@/components/ui/base-button';
import { createPageRequest } from '@/lib/create-page-request';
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
const { assetTabId, docTabId } = await import('./editor-tabs');

const README = 'guide/README';
const DRAFT = 'guide/draft';

type Listing = {
  pageExtension: string;
  storedFile: boolean;
  draft?: boolean;
};

function Harness() {
  const ctx = useDocumentContext();
  const list = ({ pageExtension, storedFile, draft = false }: Listing) =>
    ctx.syncOpenTabsWithKnownTargets({
      pages: new Set(draft ? [README, DRAFT] : [README]),
      pageExtensions: new Map(
        draft
          ? [
              [README, pageExtension],
              [DRAFT, '.md'],
            ]
          : [[README, pageExtension]],
      ),
      folderPaths: new Set(['guide']),
      assetPaths: new Set(storedFile ? [README] : []),
      filePaths: new Set<string>(),
    });
  const open = (docName: string) =>
    ctx.openTarget(
      { kind: 'doc', target: docName, docName },
      { disposition: 'permanent', consumeActiveNewTab: false },
    );
  return (
    <>
      <span data-testid="open-tabs">{ctx.openTabs.join('|')}</span>
      <span data-testid="visible-tabs">{ctx.visibleTabIds.join('|')}</span>
      <span data-testid="active-tab">{ctx.activeTabId ?? ''}</span>
      <span data-testid="active-target">
        {ctx.activeTarget ? `${ctx.activeTarget.kind}:${ctx.activeTarget.target}` : ''}
      </span>
      <Button onClick={() => open(README)}>Open README</Button>
      <Button onClick={() => open(DRAFT)}>Open the page draft.md</Button>
      <Button
        onClick={async () => {
          const created = await createPageRequest({ path: `${README}.md` });
          if (created.ok) open(created.docName);
        }}
      >
        Create the page README.md here and open it
      </Button>
      <Button
        onClick={() => {
          void ctx.reconcileLocalRename({ renamed: [{ fromDocName: DRAFT, toDocName: README }] });
        }}
      >
        Rename draft.md to README.md
      </Button>
      <Button onClick={() => list({ pageExtension: '', storedFile: false })}>
        List README as a text document
      </Button>
      <Button onClick={() => list({ pageExtension: '', storedFile: false, draft: true })}>
        List README as a text document beside the page draft.md
      </Button>
      <Button onClick={() => list({ pageExtension: '.md', storedFile: false })}>
        List README.md as a page
      </Button>
      <Button onClick={() => list({ pageExtension: '.md', storedFile: true })}>
        List README.md as a page beside the stored file README
      </Button>
    </>
  );
}

function renderHarness() {
  renderWithI18n(
    <DocumentProvider>
      <Harness />
    </DocumentProvider>,
  );
}

async function click(name: string) {
  await userEvent.click(screen.getByRole('button', { name }));
}

async function openReadmeListedAs(firstListing: string) {
  renderHarness();
  await click(firstListing);
  await click('Open README');
  await waitFor(() => expect(screen.getByTestId('active-tab').textContent).toBe(docTabId(README)));
  await click(firstListing);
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

describe('an open tab when the page README.md takes the name README', () => {
  test('keeps the text document it was opened on, now the read-only stored file README', async () => {
    await openReadmeListedAs('List README as a text document');

    await click('List README.md as a page beside the stored file README');

    await waitFor(() =>
      expect(screen.getByTestId('active-target').textContent).toBe(`asset:${README}`),
    );
    expect(screen.getByTestId('open-tabs').textContent).toBe(assetTabId(README));
    expect(screen.getByTestId('active-tab').textContent).toBe(assetTabId(README));
    expect(window.location.hash).toBe(`#/__asset__/${README}`);
  });

  test('stays on the page it was opened on when a stored file README appears beside it', async () => {
    await openReadmeListedAs('List README.md as a page');

    await click('List README.md as a page beside the stored file README');

    await waitFor(() =>
      expect(screen.getByTestId('active-target').textContent).toBe(`doc:${README}`),
    );
    expect(screen.getByTestId('open-tabs').textContent).toBe(docTabId(README));
    expect(screen.getByTestId('active-tab').textContent).toBe(docTabId(README));
  });

  test('opened before the first listing, keeps the text document it was opened on', async () => {
    renderHarness();
    await click('Open README');
    await waitFor(() =>
      expect(screen.getByTestId('active-tab').textContent).toBe(docTabId(README)),
    );
    await click('List README as a text document');

    await click('List README.md as a page beside the stored file README');

    await waitFor(() =>
      expect(screen.getByTestId('active-target').textContent).toBe(`asset:${README}`),
    );
    expect(screen.getByTestId('open-tabs').textContent).toBe(assetTabId(README));
  });

  test('stays on the page README.md that this person created and opened', async () => {
    const realFetch = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) =>
        String(input) === '/api/create-page'
          ? Promise.resolve(Response.json({ docName: README }))
          : realFetch(input, init),
      ),
    );
    renderHarness();
    await click('List README as a text document');
    await click('Create the page README.md here and open it');
    await waitFor(() =>
      expect(screen.getByTestId('active-tab').textContent).toBe(docTabId(README)),
    );

    await click('List README.md as a page beside the stored file README');

    await waitFor(() =>
      expect(screen.getByTestId('active-target').textContent).toBe(`doc:${README}`),
    );
    expect(screen.getByTestId('open-tabs').textContent).toBe(docTabId(README));
  });

  test('stays on the page draft.md after it is renamed to README.md', async () => {
    renderHarness();
    await click('List README as a text document beside the page draft.md');
    await click('Open the page draft.md');
    await waitFor(() => expect(screen.getByTestId('active-tab').textContent).toBe(docTabId(DRAFT)));
    await click('Rename draft.md to README.md');
    await waitFor(() =>
      expect(screen.getByTestId('active-tab').textContent).toBe(docTabId(README)),
    );

    await click('List README.md as a page beside the stored file README');

    await waitFor(() =>
      expect(screen.getByTestId('active-target').textContent).toBe(`doc:${README}`),
    );
    expect(screen.getByTestId('open-tabs').textContent).toBe(docTabId(README));
  });

  test('keeps both tabs when draft.md is renamed to README.md while README is open', async () => {
    renderHarness();
    await click('List README as a text document beside the page draft.md');
    await click('Open README');
    await click('Open the page draft.md');
    await waitFor(() =>
      expect(screen.getByTestId('open-tabs').textContent).toBe(
        `${docTabId(README)}|${docTabId(DRAFT)}`,
      ),
    );
    await click('Rename draft.md to README.md');
    await waitFor(() =>
      expect(screen.getByTestId('visible-tabs').textContent).toBe(
        `${assetTabId(README)}|${docTabId(README)}`,
      ),
    );
    expect(screen.getByTestId('active-tab').textContent).toBe(docTabId(README));

    await click('List README.md as a page beside the stored file README');

    await waitFor(() =>
      expect(screen.getByTestId('visible-tabs').textContent).toBe(
        `${assetTabId(README)}|${docTabId(README)}`,
      ),
    );
    expect(screen.getByTestId('active-tab').textContent).toBe(docTabId(README));
    expect(screen.getByTestId('active-target').textContent).toBe(`doc:${README}`);
  });
});
