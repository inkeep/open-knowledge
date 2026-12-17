import {
  parseCloudBrainId,
  parseCloudServer,
  storageNameBase,
} from '@inkeep/openknowledge-core/names';
import { cleanup, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
  vi,
} from 'vitest';
import { userEvent } from 'vitest/browser';
import { Button } from '@/components/ui/base-button';
import {
  accountAnswerFor,
  brainAnswerFor,
  brainPrincipalFor,
} from '@/lib/brain-role-principal.test-helper';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { localItem } from '@/lib/browser-storage/web-storage';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients } from '@/lib/data/clients/web-clients';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { brainStorageScope } from '@/lib/storage-scope';
import { serveLocalBrainBootstrap } from '@/test-utils/brain-server-reads.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const READY_COLLAB_URL = 'ws://localhost:1/collab';
let collabUrl: string | null = READY_COLLAB_URL;

vi.mock('@/lib/use-collab-url', () => ({
  useCollabUrl: () => ({
    collabUrl,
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
const README_PAGE = 'guide/README.md';
const PLAN = 'guide/plan.md';
const RAW_BRAIN_ID = 'b1058f9d-ef68-4ce4-88f1-02eab6d09ae4';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

const SERVER = issued(parseCloudServer(location.origin));
const BRAIN_ID = issued(parseCloudBrainId(RAW_BRAIN_ID));

type Listing = {
  readme: 'text document' | 'page';
  storedReadme: boolean;
};

function Harness() {
  const ctx = useDocumentContext();
  const [listings, setListings] = useState(0);
  const list = ({ readme, storedReadme }: Listing) => {
    const listedReadme = readme === 'page' ? README_PAGE : README;
    ctx.syncOpenTabsWithKnownTargets({
      pages: new Set([listedReadme, PLAN]),
      pageExtensions: new Map([
        [listedReadme, readme === 'page' ? '.md' : ''],
        [PLAN, '.md'],
      ]),
      folderPaths: new Set(['guide']),
      assetPaths: new Set(storedReadme ? [README] : []),
      filePaths: new Set<string>(),
    });
    setListings((count) => count + 1);
  };
  const open = (documentPath: string) =>
    ctx.openTarget(
      { kind: 'doc', target: documentPath, documentPath },
      { disposition: 'permanent', consumeActiveNewTab: false },
    );
  return (
    <>
      <output data-testid="open-tabs">{ctx.openTabs.join('|')}</output>
      <output data-testid="active-target">
        {ctx.activeTarget ? `${ctx.activeTarget.kind}:${ctx.activeTarget.target}` : ''}
      </output>
      <output data-testid="automatic-sidebar-activation">
        {String(ctx.isAutomaticSidebarActivation)}
      </output>
      <output data-testid="restored">{String(ctx.tabSessionLoaded)}</output>
      <output data-testid="listings">{listings}</output>
      <Button onClick={() => open(README)}>Open README</Button>
      <Button onClick={() => open(README_PAGE)}>Open the page README.md</Button>
      <Button onClick={() => open(PLAN)}>Open the page plan.md</Button>
      <Button onClick={() => list({ readme: 'text document', storedReadme: false })}>
        List README as a text document
      </Button>
      <Button onClick={() => list({ readme: 'page', storedReadme: false })}>
        List README.md as a page
      </Button>
      <Button onClick={() => list({ readme: 'page', storedReadme: true })}>
        List README.md as a page beside the stored file README
      </Button>
    </>
  );
}

function renderHarness() {
  return renderWithI18n(
    <DocumentProvider>
      <Harness />
    </DocumentProvider>,
  );
}

function shown(testId: string): string {
  return screen.getByTestId(testId).textContent ?? '';
}

async function click(name: string) {
  await userEvent.click(screen.getByRole('button', { name }));
}

async function list(name: string) {
  const before = Number(shown('listings'));
  await click(name);
  await waitFor(() => expect(shown('listings')).toBe(String(before + 1)));
}

function savedTabSessions(): string[] {
  return Object.keys(window.localStorage)
    .filter((key) => storageNameBase(key)?.startsWith('editor-tabs') === true)
    .map((key) => window.localStorage.getItem(key) ?? '');
}

async function openApp() {
  renderHarness();
  await waitFor(() => expect(shown('restored')).toBe('true'));
}

async function closeAppAfterSaving(tabId: string) {
  const savedForm = JSON.stringify(tabId).slice(1, -1);
  await waitFor(() =>
    expect(savedTabSessions().some((session) => session.includes(savedForm))).toBe(true),
  );
  cleanup();
}

async function reopenApp({ address }: { address: 'kept' | 'cleared' }) {
  if (address === 'cleared') window.location.hash = '';
  await openApp();
  await waitFor(() => expect(shown('open-tabs')).not.toBe(''));
}

function saveTabSessionFromBeforeTextMarks(tabId: string) {
  issued(localItem('editor-tabs-v3', issued(brainStorageScope()))).write(
    JSON.stringify({
      updatedAt: '2026-11-16T09:00:00.000Z',
      panes: [
        { id: 'pane-main', openTabs: [tabId], pinnedTabIds: [], activeTabId: tabId, size: 100 },
      ],
      focusedPaneId: 'pane-main',
    }),
  );
}

async function openReadmeListedAs(listing: string) {
  await openApp();
  await list(listing);
  await click('Open README');
  await waitFor(() => expect(shown('open-tabs')).toBe(docTabId(README)));
  await list(listing);
}

beforeAll(() => {
  installClients(
    createWebClients({
      cloudServer: SERVER,
      onSignedIn: () => {},
      holdsAccountSettings: () => false,
    }),
  );
});

beforeEach(() => {
  const me = brainPrincipalFor('editor');
  serveLocalBrainBootstrap({
    projectId: RAW_BRAIN_ID,
    projectName: 'Shared',
    localIdentity: {
      id: me.id,
      displayName: me.display_name,
      displayEmail: me.display_email,
      source: 'authenticated',
    },
  });
  const beneath = globalThis.fetch;
  const answers: Record<string, unknown> = {
    '/v1/me': accountAnswerFor(me),
    '/v1/brains/local': brainAnswerFor(RAW_BRAIN_ID, me),
  };
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const answer =
      (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase() === 'GET'
        ? answers[
            new URL(input instanceof Request ? input.url : String(input), location.href).pathname
          ]
        : undefined;
    return answer === undefined ? beneath(input, init) : Promise.resolve(Response.json(answer));
  });
  onTestFinished(() => vi.stubGlobal('fetch', beneath));
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: SERVER, accountId: 'acct' },
      workspaceId: 'acme',
      brainId: BRAIN_ID,
    },
    name: 'Shared',
  });
});

afterEach(() => {
  cleanup();
  collabUrl = READY_COLLAB_URL;
  switchBrainScope({ brainPath: null });
  window.localStorage.clear();
  window.location.hash = '';
});

describe('a tab restored after the page README.md took the name README while the app was closed', () => {
  test.each([
    { address: 'kept', when: 'reloaded with its address' },
    { address: 'cleared', when: 'reopened without an address' },
  ] as const)('keeps the text document it was opened on when $when', async ({ address }) => {
    await openReadmeListedAs('List README as a text document');
    await closeAppAfterSaving(docTabId(README));

    await reopenApp({ address });
    expect(shown('active-target')).toBe(`doc:${README}`);
    expect(shown('automatic-sidebar-activation')).toBe('true');
    await list('List README.md as a page beside the stored file README');

    expect(shown('active-target')).toBe(`asset:${README}`);
    expect(shown('open-tabs')).toBe(assetTabId(README));
    expect(shown('automatic-sidebar-activation')).toBe('true');
  });

  test('keeps the text document it was opened on when nothing was listed after it was opened', async () => {
    await openApp();
    await list('List README as a text document');
    await click('Open README');
    await waitFor(() => expect(shown('open-tabs')).toBe(docTabId(README)));
    await closeAppAfterSaving(docTabId(README));

    await reopenApp({ address: 'kept' });
    await list('List README.md as a page beside the stored file README');

    expect(shown('active-target')).toBe(`asset:${README}`);
    expect(shown('open-tabs')).toBe(assetTabId(README));
  });

  test('keeps the text document it was opened on after a reopening that listed nothing before the app closed again', async () => {
    await openReadmeListedAs('List README as a text document');
    await closeAppAfterSaving(docTabId(README));

    await reopenApp({ address: 'kept' });
    await closeAppAfterSaving(docTabId(README));

    await reopenApp({ address: 'kept' });
    await list('List README.md as a page beside the stored file README');

    expect(shown('active-target')).toBe(`asset:${README}`);
    expect(shown('open-tabs')).toBe(assetTabId(README));
  });

  test('keeps the text document it was opened on when another tab is the active one', async () => {
    await openApp();
    await list('List README as a text document');
    await click('Open README');
    await click('Open the page plan.md');
    await waitFor(() => expect(shown('open-tabs')).toBe(`${docTabId(README)}|${docTabId(PLAN)}`));
    expect(shown('active-target')).toBe(`doc:${PLAN}`);
    expect(shown('automatic-sidebar-activation')).toBe('false');
    await list('List README as a text document');
    await closeAppAfterSaving(docTabId(PLAN));

    await reopenApp({ address: 'kept' });
    await list('List README.md as a page beside the stored file README');

    expect(shown('open-tabs')).toBe(`${assetTabId(README)}|${docTabId(PLAN)}`);
    expect(shown('active-target')).toBe(`doc:${PLAN}`);
  });

  test('stays on the stored file README it had already moved to before the app was closed', async () => {
    await openReadmeListedAs('List README as a text document');
    await list('List README.md as a page beside the stored file README');
    expect(shown('open-tabs')).toBe(assetTabId(README));
    await closeAppAfterSaving(assetTabId(README));

    await reopenApp({ address: 'kept' });
    await list('List README.md as a page beside the stored file README');

    expect(shown('active-target')).toBe(`asset:${README}`);
    expect(shown('open-tabs')).toBe(assetTabId(README));
  });

  test('stays on the page README.md it was opened on when a stored file README appears beside it', async () => {
    await openApp();
    await list('List README.md as a page');
    await click('Open the page README.md');
    await waitFor(() => expect(shown('open-tabs')).toBe(docTabId(README_PAGE)));
    await list('List README.md as a page');
    await closeAppAfterSaving(docTabId(README_PAGE));

    await reopenApp({ address: 'kept' });
    await list('List README.md as a page beside the stored file README');

    expect(shown('active-target')).toBe(`doc:${README_PAGE}`);
    expect(shown('open-tabs')).toBe(docTabId(README_PAGE));
  });
});

test('a tab session saved before tabs recorded what they were opened on still restores its page tab', async () => {
  saveTabSessionFromBeforeTextMarks(docTabId(PLAN));

  await reopenApp({ address: 'cleared' });
  await list('List README.md as a page');

  expect(shown('active-target')).toBe(`doc:${PLAN}`);
  expect(shown('open-tabs')).toBe(docTabId(PLAN));
});

test('a session restored after collaboration becomes available activates its tab automatically', async () => {
  collabUrl = null;
  const view = renderHarness();
  expect(shown('restored')).toBe('false');
  expect(shown('active-target')).toBe('');
  saveTabSessionFromBeforeTextMarks(docTabId(PLAN));

  collabUrl = READY_COLLAB_URL;
  view.rerender(
    <DocumentProvider>
      <Harness />
    </DocumentProvider>,
  );

  await waitFor(() => expect(shown('restored')).toBe('true'));
  expect(shown('active-target')).toBe(`doc:${PLAN}`);
  expect(shown('open-tabs')).toBe(docTabId(PLAN));
  expect(shown('automatic-sidebar-activation')).toBe('true');
});

test('a text document tab from a tab session saved before tabs recorded what they were opened on stays on its file once it has been listed', async () => {
  saveTabSessionFromBeforeTextMarks(docTabId(README));

  await reopenApp({ address: 'cleared' });
  await list('List README as a text document');
  await closeAppAfterSaving(docTabId(README));

  await reopenApp({ address: 'cleared' });
  await list('List README.md as a page beside the stored file README');

  expect(shown('active-target')).toBe(`asset:${README}`);
  expect(shown('open-tabs')).toBe(assetTabId(README));
});
