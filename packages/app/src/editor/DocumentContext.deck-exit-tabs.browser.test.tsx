import type { HocuspocusProvider } from '@hocuspocus/provider';
import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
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
import { markPageAsCloudWeb } from '@/cloud-web/cloud-web-shell.test-helper';
import { Button } from '@/components/ui/button';
import { brainCapabilities } from '@/lib/brain-capabilities';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients } from '@/lib/data/clients/web-clients';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { serveLocalBrainBootstrap } from '@/test-utils/brain-server-reads.test-helper';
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
const { docNavigationTarget } = await import('@/components/navigation-targets');
const { useFixedEditingSurface } = await import('./use-editing-surface');
const { useBooleanFrontmatterField } = await import('@/lib/use-boolean-frontmatter-field');

const DECK = 'talks/q4-review';
const PLAN = 'notes/plan';
const AGENDA = 'notes/agenda';
const RENAMED_DECK = 'talks/q4-review-final';
const DECK_SOURCE = '---\nslides: true\n---\n# Q4 review\n';
const RAW_BRAIN_ID = 'b1058f9d-ef68-4ce4-88f1-02eab6d09ae4';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

const SERVER = issued(parseCloudServer(location.origin));
const BRAIN_ID = issued(parseCloudBrainId(RAW_BRAIN_ID));
const DEVICE_BRAIN_ID = issued(parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301'));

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

function shownProvider(provider: HocuspocusProvider | null): HocuspocusProvider {
  if (provider === null) throw new Error('No page is shown');
  return provider;
}

function pooledDeck(poolEntries: ReadonlyArray<{ documentPath: string; provider: unknown }>) {
  const entry = poolEntries.find((candidate) => candidate.documentPath === DECK);
  if (entry === undefined) throw new Error('The deck is not in the provider pool');
  return entry.provider as HocuspocusProvider;
}

function typeDeckMarkerOff(shown: HocuspocusProvider | null) {
  const { document } = shownProvider(shown);
  const source = document.getText('source');
  const at = source.toString().indexOf('true');
  for (const [index, key] of [...'false'].entries()) {
    document.transact(() => {
      if (index === 0) source.delete(at, 'true'.length);
      source.insert(at + index, key);
    });
  }
}

function Harness() {
  const ctx = useDocumentContext();
  const surface = useFixedEditingSurface(ctx.activePath, ctx.activeProvider);
  const deckFlag = useBooleanFrontmatterField(ctx.activeProvider, 'slides');
  const fromHash = { disposition: 'permanent', consumeActiveNewTab: false } as const;
  const asPreview = { disposition: 'preview', consumeActiveNewTab: false } as const;
  return (
    <>
      <output data-testid="restored">{String(ctx.tabSessionLoaded)}</output>
      <output data-testid="active-doc">{ctx.activePath ?? ''}</output>
      <output data-testid="active-editor">{providerSerial(ctx.activeProvider)}</output>
      <output data-testid="open-tabs">{ctx.openTabs.join('|')}</output>
      <output data-testid="deck-flag">{String(deckFlag)}</output>
      <output data-testid="surface">{surface ?? 'the window mode'}</output>
      <Button onClick={() => ctx.openTarget(docNavigationTarget(DECK, 'plain'), fromHash)}>
        Open the deck
      </Button>
      <output data-testid="pooled-docs">
        {ctx.poolEntries.map((entry) => entry.documentPath).join('|')}
      </output>
      <Button onClick={() => ctx.openTarget(docNavigationTarget(PLAN, 'plain'), fromHash)}>
        Open the plan
      </Button>
      <Button onClick={() => ctx.openTarget(docNavigationTarget(DECK, 'plain'), asPreview)}>
        Preview the deck
      </Button>
      <Button onClick={() => ctx.openTarget(docNavigationTarget(AGENDA, 'plain'), asPreview)}>
        Preview the agenda
      </Button>
      <Button onClick={() => typeDeckMarkerOff(pooledDeck(ctx.poolEntries))}>
        Type slides: false over slides: true in the deck outside its tab
      </Button>
      <Button
        onClick={() =>
          ctx.remapTabIds((tabId) => (tabId === docTabId(DECK) ? docTabId(RENAMED_DECK) : tabId))
        }
      >
        Rename the deck
      </Button>
      <Button
        onClick={() =>
          shownProvider(ctx.activeProvider).document.getText('source').insert(0, DECK_SOURCE)
        }
      >
        Write the deck
      </Button>
      <Button onClick={() => typeDeckMarkerOff(ctx.activeProvider)}>
        Type slides: false over slides: true
      </Button>
      <Button onClick={() => ctx.activateTab(docTabId(DECK))}>Show the deck</Button>
      <Button onClick={() => ctx.activateTab(docTabId(PLAN))}>Show the plan</Button>
      <Button onClick={() => ctx.closeTab(docTabId(DECK))}>Close the deck</Button>
      <Button onClick={() => ctx.reopenClosedTab()}>Reopen the closed tab</Button>
    </>
  );
}

function shown(testId: string): string {
  return screen.getByTestId(testId).textContent ?? '';
}

async function click(name: string) {
  await userEvent.click(screen.getByRole('button', { name }));
}

async function openDeckBesidePlan(opening = 'Open the deck'): Promise<string> {
  renderWithI18n(
    <DocumentProvider>
      <Harness />
    </DocumentProvider>,
  );
  await waitFor(() => expect(shown('restored')).toBe('true'));
  await click('Open the plan');
  await waitFor(() => expect(shown('active-doc')).toBe(PLAN));
  await click(opening);
  await waitFor(() => expect(shown('active-doc')).toBe(DECK));
  expect(shown('active-editor')).not.toBe('');
  await click('Write the deck');
  await waitFor(() => expect(shown('surface')).toBe('source'));
  return shown('active-editor');
}

beforeEach(() => {
  serveLocalBrainBootstrap();
});

let cloudWebMark: HTMLMetaElement | null = null;

beforeAll(() => {
  installClients(
    createWebClients({
      cloudServer: SERVER,
      onSignedIn: () => {},
      holdsAccountSettings: () => false,
    }),
  );
});

function enterCloudWebBrain() {
  cloudWebMark = markPageAsCloudWeb();
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: SERVER, accountId: 'acct' },
      workspaceId: 'acme',
      brainId: BRAIN_ID,
    },
    name: 'Shared',
  });
  expect(brainCapabilities().slideDecks).toBe('source-only');
}

function enterDesktopBrain() {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: {
      platform: 'darwin',
      windowKind: 'main',
      config: {},
      editor: { notifyViewMenuStateChanged: () => {} },
    },
  });
  onTestFinished(() => {
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      writable: true,
      value: undefined,
    });
  });
  enterListedBrain({
    brain: { host: 'device', brainId: DEVICE_BRAIN_ID },
    server: 'http://127.0.0.1:5173',
    name: 'notes',
    folder: '/Users/ada/notes',
  });
  expect(brainCapabilities().slideDecks).toBe('preview');
}

afterEach(() => {
  cleanup();
  cloudWebMark?.remove();
  cloudWebMark = null;
  switchBrainScope({ brainPath: null });
  window.localStorage.clear();
  window.location.hash = '';
});

describe('a deck page typed out of being a deck while its tab is open', () => {
  beforeEach(enterCloudWebBrain);

  test('stays on its source editor after showing another tab and coming back to it', async () => {
    const deckEditor = await openDeckBesidePlan();

    await click('Type slides: false over slides: true');
    await waitFor(() => expect(shown('deck-flag')).toBe('false'));
    expect(shown('surface')).toBe('source');

    await click('Show the plan');
    await waitFor(() => expect(shown('active-doc')).toBe(PLAN));
    await click('Show the deck');
    await waitFor(() => expect(shown('active-doc')).toBe(DECK));

    expect(shown('active-editor')).toBe(deckEditor);
    expect(shown('surface')).toBe('source');
  });

  test('opens in the window mode when its tab is closed and reopened', async () => {
    await openDeckBesidePlan();

    await click('Type slides: false over slides: true');
    await waitFor(() => expect(shown('deck-flag')).toBe('false'));
    expect(shown('surface')).toBe('source');

    await click('Close the deck');
    await waitFor(() => expect(shown('open-tabs')).toBe(docTabId(PLAN)));
    await click('Reopen the closed tab');
    await waitFor(() => expect(shown('active-doc')).toBe(DECK));

    expect(shown('surface')).toBe('the window mode');
  });

  test('stays on its source editor after the pool closes its editor connection while another tab is shown', async () => {
    const deckEditor = await openDeckBesidePlan();
    await click('Type slides: false over slides: true');
    await waitFor(() => expect(shown('deck-flag')).toBe('false'));
    await click('Show the plan');
    await waitFor(() => expect(shown('active-doc')).toBe(PLAN));

    act(() => window.__providerPool?.close(DECK));
    await waitFor(() => expect(shown('pooled-docs').split('|')).not.toContain(DECK));
    expect(shown('open-tabs').split('|')).toContain(docTabId(DECK));
    await click('Show the deck');
    await waitFor(() => expect(shown('active-doc')).toBe(DECK));

    expect(shown('active-editor')).not.toBe(deckEditor);
    expect(shown('active-editor')).not.toBe('');
    expect(shown('surface')).toBe('source');
  });

  test('stays on its source editor when its tab is renamed', async () => {
    const deckEditor = await openDeckBesidePlan();
    await click('Type slides: false over slides: true');
    await waitFor(() => expect(shown('deck-flag')).toBe('false'));

    await click('Rename the deck');
    await waitFor(() => expect(shown('active-doc')).toBe(RENAMED_DECK));

    expect(shown('active-editor')).not.toBe(deckEditor);
    expect(shown('surface')).toBe('source');
  });
});

describe('a deck page in a Desktop brain whose preview tab is replaced while its editor stays loaded', () => {
  beforeEach(enterDesktopBrain);

  test('opens in the window mode when it stopped being a deck outside its tab and is opened again', async () => {
    const deckEditor = await openDeckBesidePlan('Preview the deck');
    await click('Preview the agenda');
    await waitFor(() => expect(shown('active-doc')).toBe(AGENDA));
    expect(shown('open-tabs').split('|')).not.toContain(docTabId(DECK));
    expect(shown('pooled-docs').split('|')).toContain(DECK);

    await click('Type slides: false over slides: true in the deck outside its tab');
    await click('Preview the deck');
    await waitFor(() => expect(shown('active-doc')).toBe(DECK));

    expect(shown('active-editor')).toBe(deckEditor);
    expect(shown('deck-flag')).toBe('false');
    expect(shown('surface')).toBe('the window mode');
  });

  test('stays on its source editor when it is opened again as a deck and then typed out of being a deck', async () => {
    await openDeckBesidePlan('Preview the deck');
    await click('Preview the agenda');
    await waitFor(() => expect(shown('active-doc')).toBe(AGENDA));
    expect(shown('open-tabs').split('|')).not.toContain(docTabId(DECK));
    await click('Preview the deck');
    await waitFor(() => expect(shown('active-doc')).toBe(DECK));
    expect(shown('surface')).toBe('source');

    await click('Type slides: false over slides: true');
    await waitFor(() => expect(shown('deck-flag')).toBe('false'));

    expect(shown('surface')).toBe('source');
  });
});
