import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  parseCloudBrainId,
  parseCloudServer,
  storageNameBase,
} from '@inkeep/openknowledge-core/names';
import { cleanup, screen, waitFor } from '@testing-library/react';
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
import { hashFromDocPath, hashFromStudioDocName } from '@/lib/doc-hash';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { brainStorageScope } from '@/lib/storage-scope';
import { isStudioDoc, useStudioDocNames } from '@/lib/studio-doc-views';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

function pageHash(path: string, anchor?: string | null): string {
  return hashFromDocPath(storedDocumentPath(path), anchor);
}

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
const { documentIndexOf } = await import('./document-index');
const { __resetPageListCacheForTests, setPageListCache } = await import('./page-list-cache');

function listPages(...docNames: readonly string[]): void {
  setPageListCache({
    pages: new Set(docNames),
    folderPaths: new Set(),
    pagesBySlug: new Map(),
    documentIndex: documentIndexOf(
      new Map(docNames.map((path) => [path, storedDocumentPath(path)])),
      true,
    ),
  });
}
const { docNavigationTarget, documentViewOfTarget } = await import(
  '@/components/navigation-targets'
);
const { useManagedArtifactRetarget } = await import('@/components/ManagedArtifactProperties');

const SKILL = '.claude/skills/triage/SKILL.md';
const RENAMED = '.claude/skills/triage-v2/SKILL.md';
const NOT_A_SKILL = '.claude/skills/triage/OLD.md';
const PLAN = 'notes/plan.md';
const RAW_BRAIN_ID = 'b1058f9d-ef68-4ce4-88f1-02eab6d09ae4';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

const SERVER = issued(parseCloudServer(location.origin));
const BRAIN_ID = issued(parseCloudBrainId(RAW_BRAIN_ID));

const providerSerials = new WeakMap<object, number>();
let providersSeen = 0;
function providerSerial(provider: object | null): string {
  if (provider === null) return '';
  if (!providerSerials.has(provider)) {
    providersSeen += 1;
    providerSerials.set(provider, providersSeen);
  }
  return String(providerSerials.get(provider));
}

function Harness() {
  const ctx = useDocumentContext();
  const retarget = useManagedArtifactRetarget();
  const target = ctx.activeTarget;
  const fromHash = { disposition: 'permanent', consumeActiveNewTab: false } as const;
  return (
    <>
      <output data-testid="open-tabs">{ctx.openTabs.join('|')}</output>
      <output data-testid="active-target">
        {target?.kind === 'doc' ? `${target.docName} in ${target.view ?? 'plain'}` : ''}
      </output>
      <output data-testid="active-editor">{providerSerial(ctx.activeProvider)}</output>
      <output data-testid="chrome-studio-docs">{[...useStudioDocNames()].join('|')}</output>
      <output data-testid="restored">{String(ctx.tabSessionLoaded)}</output>
      <output data-testid="panes">
        {ctx.panes
          .map((pane) => `${pane.openTabs.join(',')} in ${documentViewOfTarget(pane.activeTarget)}`)
          .join(' | ')}
      </output>
      <Button
        onClick={() =>
          ctx.openTargetTransition(docNavigationTarget(SKILL, 'studio'), {
            ...fromHash,
            preserveActiveTarget: true,
          })
        }
      >
        Open triage at its Studio address
      </Button>
      <Button
        onClick={() =>
          ctx.openTargetTransition(docNavigationTarget(SKILL, 'plain'), {
            ...fromHash,
            preserveActiveTarget: true,
          })
        }
      >
        Open triage at its file address
      </Button>
      <Button onClick={() => ctx.openTarget(docNavigationTarget(PLAN, 'plain'), fromHash)}>
        Open the plan
      </Button>
      <Button onClick={() => ctx.activateTab(docTabId(SKILL))}>Show triage</Button>
      <Button onClick={() => ctx.closeTab(docTabId(SKILL))}>Close triage</Button>
      <Button onClick={() => void ctx.moveTabToNewPane(docTabId(SKILL), 'right')}>
        Move triage to a new pane
      </Button>
      <Button onClick={() => ctx.focusPane(ctx.panes[0]?.id ?? '')}>Focus the first pane</Button>
      <Button onClick={() => ctx.activateTab(docTabId(PLAN))}>Show the plan</Button>
      <Button
        onClick={() => ctx.remapTabIds((tabId) => (tabId === docTabId(SKILL) ? RENAMED : tabId))}
      >
        Rename triage on the server
      </Button>
      <Button
        onClick={() =>
          ctx.remapTabIds((tabId) => (tabId === docTabId(SKILL) ? docTabId(NOT_A_SKILL) : tabId))
        }
      >
        Rename SKILL.md so the folder is no longer a skill
      </Button>
      <Button onClick={() => ctx.reopenClosedTab()}>Reopen the closed tab</Button>
      <Button onClick={() => retarget(SKILL, RENAMED)}>Rename triage from Skills Studio</Button>
      <Button onClick={() => retarget(SKILL, RENAMED, { sourceWasActive: true })}>
        Rename the open triage from Skills Studio
      </Button>
    </>
  );
}

function shown(testId: string): string {
  return screen.getByTestId(testId).textContent ?? '';
}

async function click(name: string) {
  await userEvent.click(screen.getByRole('button', { name }));
}

async function openApp() {
  renderWithI18n(
    <DocumentProvider>
      <Harness />
    </DocumentProvider>,
  );
  await waitFor(() => expect(shown('restored')).toBe('true'));
}

function savedTabSessions(): string[] {
  return Object.keys(window.localStorage)
    .filter((key) => storageNameBase(key)?.startsWith('editor-tabs') === true)
    .map((key) => window.localStorage.getItem(key) ?? '');
}

async function closeAppAfterSaving(saved: (session: string) => boolean) {
  await waitFor(() => expect(savedTabSessions().some(saved)).toBe(true));
  cleanup();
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
  const beneath = globalThis.fetch;
  const me = brainPrincipalFor('editor');
  const answers: Record<string, unknown> = {
    '/v1/brains/local/bootstrap': {
      projectId: RAW_BRAIN_ID,
      projectName: 'Shared',
      collabUrl: null,
      previewUrl: null,
      port: 443,
      singleFile: false,
      runtimeProfile: 'store-backed',
      localIdentity: {
        id: me.id,
        displayName: me.display_name,
        displayEmail: me.display_email,
        source: 'authenticated',
      },
    },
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
  listPages(SKILL, RENAMED, NOT_A_SKILL, PLAN);
});

afterEach(() => {
  cleanup();
  __resetPageListCacheForTests();
  switchBrainScope({ brainPath: null });
  window.localStorage.clear();
  window.location.hash = '';
});

describe("a skill's SKILL.md has one tab that records which view it is in", () => {
  test('opening its other address switches that tab in place, on the same editor', async () => {
    await openApp();
    await click('Open triage at its Studio address');
    await waitFor(() => expect(shown('active-target')).toBe(`${SKILL} in studio`));
    const editor = shown('active-editor');
    expect(editor).not.toBe('');

    await click('Open triage at its file address');
    await waitFor(() => expect(shown('active-target')).toBe(`${SKILL} in plain`));
    expect(shown('open-tabs')).toBe(docTabId(SKILL));
    expect(shown('active-editor')).toBe(editor);

    await click('Open triage at its Studio address');
    await waitFor(() => expect(shown('active-target')).toBe(`${SKILL} in studio`));
    expect(shown('open-tabs')).toBe(docTabId(SKILL));
    expect(shown('active-editor')).toBe(editor);
  });

  test('opening its other address switches the tab in the pane that holds it', async () => {
    await openApp();
    await click('Open the plan');
    await click('Open triage at its Studio address');
    await click('Move triage to a new pane');
    await waitFor(() => expect(shown('panes')).toBe(`${PLAN} in plain | ${SKILL} in studio`));
    await click('Focus the first pane');

    await click('Open triage at its file address');

    await waitFor(() => expect(shown('panes')).toBe(`${PLAN} in plain | ${SKILL} in plain`));
    expect(shown('active-target')).toBe(`${SKILL} in plain`);
  });

  test('the address bar shows the address of the view the active tab is in', async () => {
    await openApp();
    await click('Open triage at its Studio address');
    await click('Open the plan');
    await click('Show triage');
    await waitFor(() => expect(window.location.hash).toBe(hashFromStudioDocName(SKILL)));

    await click('Show the plan');
    await waitFor(() => expect(window.location.hash).toBe(pageHash(PLAN)));

    await click('Open triage at its file address');
    await click('Show the plan');
    await click('Show triage');
    await waitFor(() => expect(window.location.hash).toBe(pageHash(SKILL)));
  });

  test.each([
    { address: 'kept', when: 'reloaded with its address' },
    { address: 'cleared', when: 'reopened without an address' },
  ] as const)('the Studio view comes back when the app is $when', async ({ address }) => {
    await openApp();
    await click('Open triage at its Studio address');
    await click('Open the plan');
    await click('Show triage');
    await waitFor(() => expect(window.location.hash).toBe(hashFromStudioDocName(SKILL)));
    await closeAppAfterSaving((session) =>
      session.includes(`"studioTabIds":[${JSON.stringify(SKILL)}]`),
    );

    if (address === 'cleared') window.location.hash = '';
    await openApp();

    await waitFor(() => expect(shown('active-target')).toBe(`${SKILL} in studio`));
    await waitFor(() => expect(window.location.hash).toBe(hashFromStudioDocName(SKILL)));
    await click('Show the plan');
    await click('Show triage');
    await waitFor(() => expect(window.location.hash).toBe(hashFromStudioDocName(SKILL)));
  });

  test('a tab session saved before tabs recorded their view restores SKILL.md in the plain view', async () => {
    issued(localItem('editor-tabs-v3', issued(brainStorageScope()))).write(
      JSON.stringify({
        updatedAt: '2026-11-16T09:00:00.000Z',
        panes: [
          { id: 'pane-main', openTabs: [SKILL], pinnedTabIds: [], activeTabId: SKILL, size: 100 },
        ],
        focusedPaneId: 'pane-main',
      }),
    );

    await openApp();

    await waitFor(() => expect(shown('active-target')).toBe(`${SKILL} in plain`));
    expect(window.location.hash).toBe(pageHash(SKILL));
  });

  test('the editor chrome sees the Studio view only while the tab is open in it', async () => {
    await openApp();
    await click('Open the plan');
    await click('Open triage at its Studio address');
    await waitFor(() => expect(shown('chrome-studio-docs')).toBe(SKILL));

    await click('Open triage at its file address');
    await waitFor(() => expect(shown('active-target')).toBe(`${SKILL} in plain`));
    expect(shown('chrome-studio-docs')).toBe('');

    await click('Open triage at its Studio address');
    await waitFor(() => expect(shown('chrome-studio-docs')).toBe(SKILL));
    await click('Close triage');
    await waitFor(() => expect(shown('open-tabs')).toBe(docTabId(PLAN)));
    expect(shown('chrome-studio-docs')).toBe('');
  });

  test.each([
    { view: 'studio', open: 'Open triage at its Studio address', address: hashFromStudioDocName },
    { view: 'plain', open: 'Open triage at its file address', address: pageHash },
  ] as const)(
    'a closed tab reopens in the $view view it was closed in',
    async ({ view, open, address }) => {
      await openApp();
      await click('Open the plan');
      await click(open);
      await waitFor(() => expect(shown('active-target')).toBe(`${SKILL} in ${view}`));
      await click('Close triage');
      await waitFor(() => expect(shown('open-tabs')).toBe(docTabId(PLAN)));

      await click('Reopen the closed tab');

      await waitFor(() => expect(shown('active-target')).toBe(`${SKILL} in ${view}`));
      expect(window.location.hash).toBe(address(SKILL));
      expect(shown('chrome-studio-docs')).toBe(view === 'studio' ? SKILL : '');
    },
  );

  test('renaming SKILL.md so the folder is no longer a skill drops its tab to the plain view everywhere', async () => {
    await openApp();
    await click('Open triage at its Studio address');
    await waitFor(() => expect(shown('chrome-studio-docs')).toBe(SKILL));

    await click('Rename SKILL.md so the folder is no longer a skill');

    await waitFor(() => expect(shown('open-tabs')).toBe(docTabId(NOT_A_SKILL)));
    expect(shown('active-target')).toBe(`${NOT_A_SKILL} in plain`);
    expect(shown('chrome-studio-docs')).toBe('');
    expect(isStudioDoc(NOT_A_SKILL)).toBe(false);
  });

  test('a brain switch clears the Studio view the editor chrome sees', async () => {
    await openApp();
    await click('Open triage at its Studio address');
    await waitFor(() => expect(isStudioDoc(SKILL)).toBe(true));

    switchBrainScope({ brainPath: null });

    expect(isStudioDoc(SKILL)).toBe(false);
  });

  test('the Studio view follows the document through a rename the server reports', async () => {
    await openApp();
    await click('Open triage at its Studio address');
    await waitFor(() => expect(shown('active-target')).toBe(`${SKILL} in studio`));

    await click('Rename triage on the server');

    await waitFor(() => expect(shown('active-target')).toBe(`${RENAMED} in studio`));
    expect(shown('open-tabs')).toBe(docTabId(RENAMED));
    await waitFor(() => expect(window.location.hash).toBe(hashFromStudioDocName(RENAMED)));
  });

  test.each([
    { view: 'studio', open: 'Open triage at its Studio address', address: hashFromStudioDocName },
    { view: 'plain', open: 'Open triage at its file address', address: pageHash },
  ] as const)(
    'a rename from Skills Studio keeps the tab in the $view view',
    async ({ view, open, address }) => {
      await openApp();
      await click(open);
      await waitFor(() => expect(shown('active-target')).toBe(`${SKILL} in ${view}`));

      await click('Rename triage from Skills Studio');

      await waitFor(() => expect(shown('active-target')).toBe(`${RENAMED} in ${view}`));
      expect(window.location.hash).toBe(address(RENAMED));
    },
  );

  test('a rename from Skills Studio that the server reports first keeps the tab in the Studio view', async () => {
    await openApp();
    await click('Open triage at its Studio address');
    await waitFor(() => expect(shown('active-target')).toBe(`${SKILL} in studio`));
    await click('Rename triage on the server');
    await waitFor(() => expect(shown('active-target')).toBe(`${RENAMED} in studio`));

    await click('Rename the open triage from Skills Studio');

    expect(shown('active-target')).toBe(`${RENAMED} in studio`);
    expect(shown('open-tabs')).toBe(docTabId(RENAMED));
    expect(window.location.hash).toBe(hashFromStudioDocName(RENAMED));
  });
});
