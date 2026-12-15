import type { HocuspocusProvider } from '@hocuspocus/provider';
import { LINEAGE_DOC_ID_KEY } from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent as browserUser, page } from 'vitest/browser';
import * as Y from 'yjs';
import { installShellClients } from '@/cloud-web/shell-data';
import { DocumentPageActions } from '@/components/DocumentPageActions';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { DocumentExport } from '@/components/publish/PageExportActions';
import { PublishSiteProvider } from '@/components/publish/PublishSite';
import { BaseToaster } from '@/components/ui/base-toast';
import { __resetPageListCacheForTests } from '@/editor/page-list-cache';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { enterBrain, initializeBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { presentPendingBrain } from '@/lib/pending-brain-presentation';
import { publishStudioDocNames } from '@/lib/studio-doc-views';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { DocumentShare } from './DocumentShare';
import {
  BRAIN_ID,
  BRAIN_PATH,
  DOCUMENT_ID,
  fakeShareApi,
  MAYA,
  SARAH,
} from './share-api.test-helper';
import { shareMenu } from './share-menu.test-helper';

const clipboard = vi.hoisted(() => ({ writes: [] as string[] }));
vi.mock('@/lib/share/clipboard-adapter', () => ({
  scheduleClipboardWrite: async (text: string) => {
    clipboard.writes.push(text);
  },
}));
vi.mock('@/components/PageListContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/PageListContext')>()),
  useOptionalPageList: () => pageListDouble({ pages: new Set(Object.keys(LISTED_DOCUMENTS)) }),
}));
vi.mock('@/editor/DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
  useDocumentContext: () => ({ principal: { id: 'usr_sarah' } }),
}));

const LISTED_DOCUMENTS = {
  'launch-plan': 'launch-plan.md',
  '.claude/skills/triage/SKILL': '.claude/skills/triage/SKILL.md',
};

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

function openDesktopCloudWindow(): void {
  const server = issued(parseCloudServer('https://cloud.example.com'));
  vi.stubGlobal('okDesktop', { config: {} });
  installClients(
    createDesktopClients({
      cloudServer: server,
      ...createLocalEndpointStandIn().inputs,
      fetch: (url, init) => fetch(url, init),
      backgroundHost: { status: async () => null, onStatus: () => () => undefined },
    }),
  );
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server, accountId: SARAH.userId },
      workspaceId: 'workspace',
      brainId: issued(parseCloudBrainId(BRAIN_ID)),
    },
    name: 'Product specs',
  });
}

function openBrowserCloudPage(): void {
  const originalUrl = location.href;
  vi.stubGlobal('okDesktop', undefined);
  history.replaceState(null, '', `${BRAIN_PATH}/launch-plan`);
  switchBrainScope({ brainPath: BRAIN_PATH });
  setBrowserBrainId(BRAIN_ID);
  installShellClients();
  onTestFinished(() => history.replaceState(null, '', originalUrl));
}

beforeEach(() => {
  i18n.loadAndActivate({ locale: 'en', messages: {} });
  queryClient.clear();
  clipboard.writes.length = 0;
  initializeBrainScope({ brainPath: null });
  openDesktopCloudWindow();
  publishListedDocuments(LISTED_DOCUMENTS);
});

afterEach(() => {
  publishStudioDocNames(new Set());
  presentPendingBrain(null);
  cleanup();
  __resetPageListCacheForTests();
  queryClient.clear();
  vi.unstubAllGlobals();
  switchBrainScope({ brainPath: null });
  initializeBrainScope({ brainPath: null });
});

function sharePage(document: Y.Doc, labelled: boolean | 'menu') {
  return (
    <I18nProvider i18n={i18n}>
      <PublishSiteProvider>
        <DocumentShare
          docName="launch-plan"
          provider={{ document } as unknown as HocuspocusProvider}
          labelled={labelled === true}
        >
          {labelled === 'menu' ? shareMenu : undefined}
        </DocumentShare>
      </PublishSiteProvider>
    </I18nProvider>
  );
}

test('Share discloses no audience until access answers, with a tooltip only for the icon', async () => {
  openBrowserCloudPage();
  const api = fakeShareApi({
    role: 'owner',
    audience: 'restricted',
    access: [{ ...SARAH, role: 'owner', inheritedFrom: 'brain' }],
  });
  const brainRequested = Promise.withResolvers<void>();
  const brain = Promise.withResolvers<void>();
  const access = Promise.withResolvers<void>();
  onTestFinished(() => {
    brain.resolve();
    access.resolve();
  });
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const { pathname } = new URL(request.url);
    if (pathname === `/v1/brains/${BRAIN_ID}`) {
      brainRequested.resolve();
      await brain.promise;
    }
    if (pathname === `${BRAIN_PATH}/v1/brains/${BRAIN_ID}/documents/${DOCUMENT_ID}/access`)
      await access.promise;
    return api.fetch(request);
  });
  const document = new Y.Doc();
  document.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, DOCUMENT_ID);
  onTestFinished(() => document.destroy());
  const view = render(sharePage(document, true));
  const share = page.getByRole('button', { name: 'Share', exact: true });
  const tooltip = page.getByRole('tooltip');

  await brainRequested.promise;
  expect(page.getByRole('button', { name: /^(Share|Copy link)\b/ }).query()).toBeNull();
  brain.resolve();
  await expect.element(share).toBeVisible();
  await browserUser.tab();
  expect(share.element()).toHaveFocus();
  expect(tooltip.query()).toBeNull();

  view.rerender(sharePage(document, false));
  await share.hover();
  await expect.element(tooltip).toHaveTextContent('Share');
  access.resolve();
  await expect
    .element(page.getByRole('button', { name: 'Share. Only people with access', exact: true }))
    .toBeVisible();
  await expect.element(tooltip).toHaveTextContent('Share · Only people with access');
});

test.for([
  {
    audience: 'project',
    generalAccess: 'restricted',
    shared: [],
    words: 'Only people with access',
  },
  {
    audience: 'people',
    generalAccess: 'restricted',
    shared: [{ ...MAYA, role: 'viewer', inheritedFrom: 'document' }],
    words: 'Shared with people',
  },
  { audience: 'workspace', generalAccess: 'workspace', shared: [], words: 'Everyone in Inkeep' },
] as const)(
  "Share's icon shows $audience access beside its label and in More actions, never on its own",
  async ({ audience, generalAccess, shared, words }) => {
    openBrowserCloudPage();
    const api = fakeShareApi({
      role: 'owner',
      audience: 'restricted',
      generalAccess,
      access: [{ ...SARAH, role: 'owner', inheritedFrom: 'brain' }, ...shared],
    });
    vi.stubGlobal('fetch', api.fetch);
    const document = new Y.Doc();
    document.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, DOCUMENT_ID);
    onTestFinished(() => document.destroy());
    const view = render(sharePage(document, true));
    const share = page.getByRole('button', { name: `Share. ${words}`, exact: true });
    await expect.element(share).toBeVisible();
    expect(share.element().textContent).toBe('Share');
    expect(share.element().querySelector('svg')).toHaveAttribute('data-audience', audience);

    view.rerender(sharePage(document, false));
    await expect.poll(() => share.element().textContent).toBe('');
    expect(share.element().querySelector('svg')).toBeVisible();
    expect(share.element().querySelector('svg[data-audience]')).toBeNull();

    view.rerender(sharePage(document, 'menu'));
    await page.getByRole('button', { name: 'More actions' }).click();
    const row = page.getByRole('menuitem', { name: `Share. ${words}`, exact: true });
    await expect.element(row.getByText('Share', { exact: true })).toBeVisible();
    await expect.element(row.getByText(words, { exact: true })).toBeVisible();
    expect(row.element().querySelector('svg')).toHaveAttribute('data-audience', audience);
  },
);

async function openPendingShare(result: 'share' | 'hidden' | 'copy') {
  openBrowserCloudPage();
  const role = result === 'hidden' ? 'viewer' : 'owner';
  const api = fakeShareApi({
    role,
    audience: 'restricted',
    access: [{ ...SARAH, role, inheritedFrom: 'brain' }],
  });
  if (result === 'copy') {
    api.failNextRead('project', publicApiError(500, 'INTERNAL_SERVER_ERROR', 'Brain unavailable'));
  }
  const brain = Promise.withResolvers<void>();
  const access = Promise.withResolvers<void>();
  const brainRequested = Promise.withResolvers<void>();
  onTestFinished(() => {
    brain.resolve();
    access.resolve();
  });
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const { pathname } = new URL(request.url);
    if (pathname === `/v1/brains/${BRAIN_ID}`) {
      brainRequested.resolve();
      await brain.promise;
    }
    if (pathname === `${BRAIN_PATH}/v1/brains/${BRAIN_ID}/documents/${DOCUMENT_ID}/access`)
      await access.promise;
    return api.fetch(request);
  });
  const document = new Y.Doc();
  onTestFinished(() => document.destroy());
  document.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, DOCUMENT_ID);
  presentPendingBrain(BRAIN_ID);
  const provider = { document } as unknown as HocuspocusProvider;
  render(
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={queryClient}>
        <PublishSiteProvider>
          <div style={{ width: 48 }}>
            <DocumentShare docName="launch-plan" provider={provider} labelled={false}>
              {(sharing) => (
                <DocumentPageActions
                  activeDocName="launch-plan"
                  activeProvider={provider}
                  sharing={sharing}
                  isSourceMode={false}
                  sourceDisabled={false}
                  onModeChange={() => {}}
                  showAddPropertyButton={false}
                  onAddProperty={() => {}}
                  renderExport={(menu) => (
                    <DocumentExport
                      docName="launch-plan"
                      provider={provider}
                      printable
                      menu={menu}
                    />
                  )}
                />
              )}
            </DocumentShare>
          </div>
        </PublishSiteProvider>
      </QueryClientProvider>
    </I18nProvider>,
  );
  await page.getByRole('button', { name: 'More actions' }).click();
  const menu = page.getByRole('menu');
  const item = menu.getByRole('menuitem', { name: 'Share', exact: true });
  await expect.element(item).toHaveAccessibleDescription('Available when setup finishes.');
  await browserUser.keyboard('{ArrowDown}');
  await expect.element(item).toHaveFocus();
  const focusedRow = item.element();
  await browserUser.keyboard('{Enter}');
  expect(item.element()).toHaveAttribute('aria-disabled', 'true');
  expect(page.getByRole('dialog').query()).toBeNull();
  presentPendingBrain(null);
  await brainRequested.promise;
  expect(focusedRow).toHaveFocus();
  await expect.element(item).toHaveAccessibleDescription('Checking sharing permissions…');
  expect(item.element()).toBe(focusedRow);
  expect(focusedRow).toHaveAttribute('aria-disabled', 'true');
  await browserUser.keyboard('{Enter}');
  expect(focusedRow).toHaveFocus();
  expect(page.getByRole('dialog').query()).toBeNull();
  return { brain, access, menu, item, focusedRow };
}

test('folded Share exposes setup, loading and known access through the same menu item', async () => {
  const { brain, access, menu, item, focusedRow } = await openPendingShare('share');
  brain.resolve();
  await expect.element(item).not.toHaveAttribute('aria-disabled', 'true');
  expect(item.element()).toBe(focusedRow);
  access.resolve();
  const allowed = menu.getByRole('menuitem', { name: 'Share. Only people with access' });
  await expect.element(allowed).toHaveFocus();
  expect(allowed.element()).toBe(focusedRow);
  expect(menu.getByRole('menuitem', { name: /^Share/ }).elements()).toHaveLength(1);
});

test('when sharing is denied the next page action takes focus', async () => {
  const { brain, menu, item } = await openPendingShare('hidden');
  const next = menu.getByRole('menuitem', { name: 'Copy page' });
  await expect.element(next).toBeVisible();
  brain.resolve();
  await expect.element(next).toHaveFocus();
  expect(item.query()).toBeNull();
  await browserUser.keyboard('{ArrowRight}');
  await expect.element(page.getByTestId('page-export-copy-link')).toHaveFocus();
});

test('the focused Share row becomes Copy link when the brain read fails', async () => {
  const { brain, menu, focusedRow } = await openPendingShare('copy');
  brain.resolve();
  const copy = menu.getByRole('menuitem', { name: 'Copy link', exact: true });
  await expect.element(copy).toBeVisible();
  expect(copy.element()).toBe(focusedRow);
  expect(focusedRow).toHaveFocus();
});

test('reopening More actions while access is undecided omits Share', async () => {
  const { brain, access, menu, item } = await openPendingShare('share');
  const more = page.getByRole('button', { name: 'More actions' });
  await browserUser.keyboard('{Escape}');
  await expect.element(more).toHaveFocus();
  await browserUser.keyboard('{Enter}');
  await expect.element(menu.getByRole('menuitem', { name: 'Copy page' })).toBeVisible();
  expect(item.query()).toBeNull();
  brain.resolve();
  access.resolve();
  await expect
    .element(menu.getByRole('menuitem', { name: 'Share. Only people with access' }))
    .toBeVisible();
});

test('Copy link can be focused and explains why it is unavailable while the address is pending', async () => {
  const api = fakeShareApi({ role: 'owner', audience: 'restricted', access: [] });
  api.failNextRead('project', publicApiError(500, 'INTERNAL_SERVER_ERROR', 'Brain unavailable'));
  const workspaces = Promise.withResolvers<void>();
  onTestFinished(() => workspaces.resolve());
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    if (new URL(request.url).pathname === '/v1/workspaces') await workspaces.promise;
    return api.fetch(request);
  });
  const document = new Y.Doc();
  document.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, DOCUMENT_ID);
  onTestFinished(() => document.destroy());
  const view = render(sharePage(document, false));

  const copy = page.getByRole('button', { name: 'Copy link', exact: true });
  await expect.element(copy).toBeVisible();
  await browserUser.tab();
  expect(copy.element()).toHaveFocus();
  expect(copy.element()).toHaveAttribute('aria-disabled', 'true');
  expect(copy.element()).toHaveAccessibleDescription('The page link is still being prepared.');
  await expect
    .element(page.getByRole('tooltip'))
    .toHaveTextContent('The page link is still being prepared.');
  await browserUser.keyboard('{Enter} ');
  expect(clipboard.writes).toEqual([]);
  expect(screen.getByRole('status')).toBeEmptyDOMElement();
  view.rerender(sharePage(document, 'menu'));
  await page.getByRole('button', { name: 'More actions' }).click();
  const foldedCopy = page.getByRole('menuitem', { name: 'Copy link', exact: true });
  await expect
    .element(foldedCopy)
    .toHaveAccessibleDescription('The page link is still being prepared.');
  await browserUser.keyboard('{ArrowDown}{Enter}');
  expect(foldedCopy.element()).toHaveFocus();
  expect(clipboard.writes).toEqual([]);
  workspaces.resolve();
  await expect.element(foldedCopy).not.toHaveAttribute('aria-disabled', 'true');
  render(
    <I18nProvider i18n={i18n}>
      <BaseToaster />
    </I18nProvider>,
  );
  await foldedCopy.click();
  await expect
    .element(page.getByText("Couldn't copy the link", { exact: true }).first())
    .toBeVisible();
  await expect.element(page.getByRole('menu')).not.toBeInTheDocument();
  expect(clipboard.writes).toEqual([]);
  view.rerender(sharePage(document, false));
  await expect.element(copy).not.toHaveAttribute('aria-disabled', 'true');
});

test('a copy that cannot find the page\'s address keeps the icon-only Copy link tooltip open, saying "Couldn\'t copy"', async () => {
  const api = fakeShareApi({ role: 'owner', audience: 'restricted', access: [] });
  api.failNextRead('project', publicApiError(500, 'INTERNAL_SERVER_ERROR', 'Brain unavailable'));
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
    api.fetch(input instanceof Request ? input : new Request(String(input), init)),
  );
  const document = new Y.Doc();
  document.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, DOCUMENT_ID);
  onTestFinished(() => document.destroy());
  render(sharePage(document, false));
  const copy = page.getByRole('button', { name: 'Copy link', exact: true });
  await expect.element(copy).not.toHaveAttribute('aria-disabled', 'true');

  await copy.hover();
  await expect.element(page.getByRole('tooltip')).toHaveTextContent('Copy link');
  await copy.click();

  await expect.element(page.getByRole('status')).toHaveTextContent("Couldn't copy");
  await expect.element(page.getByRole('tooltip')).toHaveTextContent("Couldn't copy");
  await expect.element(page.getByRole('tooltip')).not.toHaveTextContent('Copy link');
  expect(clipboard.writes).toEqual([]);
});

test.each(['owner'] as const)(
  'Desktop %s cannot copy until its address resolves, then copies the readable page link',
  async (role) => {
    const api = fakeShareApi({
      role,
      audience: 'restricted',
      access: [{ ...SARAH, role, inheritedFrom: 'brain' }],
    });
    const workspace = Promise.withResolvers<void>();
    const requested = Promise.withResolvers<void>();
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(request.url);
      if (url.pathname === '/v1/workspaces') {
        requested.resolve();
        await workspace.promise;
      }
      return api.fetch(request);
    });
    const document = new Y.Doc();
    document.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, DOCUMENT_ID);
    render(
      <I18nProvider i18n={i18n}>
        <PublishSiteProvider>
          <DocumentShare
            docName="launch-plan"
            provider={{ document } as unknown as HocuspocusProvider}
          />
        </PublishSiteProvider>
      </I18nProvider>,
    );
    await requested.promise;
    await userEvent.click(await screen.findByTestId('share-control'));
    const copy = await screen.findByRole('button', { name: 'Copy link', exact: true });
    expect(copy).toBeDisabled();
    expect(clipboard.writes).toEqual([]);
    workspace.resolve();
    await waitFor(() => expect(copy).toBeEnabled());
    await userEvent.click(copy);
    await waitFor(() =>
      expect(clipboard.writes).toEqual([
        'https://cloud.example.com/inkeep/product-specs/~/launch-plan.md',
      ]),
    );
    document.destroy();
  },
);

test.each([
  { view: 'Studio', studio: true, address: '~/skills/.claude/skills/triage/SKILL' },
  { view: 'plain', studio: false, address: '~/.claude/skills/triage/SKILL.md' },
])("Desktop copies a skill's SKILL.md link at its $view address", async ({ studio, address }) => {
  const skillDoc = '.claude/skills/triage/SKILL';
  publishStudioDocNames(new Set(studio ? [skillDoc] : []));
  const api = fakeShareApi({
    role: 'owner',
    audience: 'restricted',
    access: [{ ...SARAH, role: 'owner', inheritedFrom: 'brain' }],
  });
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
    api.fetch(input instanceof Request ? input : new Request(String(input), init)),
  );
  const document = new Y.Doc();
  document.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, DOCUMENT_ID);
  render(
    <I18nProvider i18n={i18n}>
      <PublishSiteProvider>
        <DocumentShare
          docName={skillDoc}
          provider={{ document } as unknown as HocuspocusProvider}
        />
      </PublishSiteProvider>
    </I18nProvider>,
  );
  await userEvent.click(await screen.findByTestId('share-control'));
  const copy = await screen.findByRole('button', { name: 'Copy link', exact: true });
  await waitFor(() => expect(copy).toBeEnabled());
  await userEvent.click(copy);
  await waitFor(() =>
    expect(clipboard.writes).toEqual([`https://cloud.example.com/inkeep/product-specs/${address}`]),
  );
  document.destroy();
});

test.for([
  { labelled: true, tooltip: 'Available when setup finishes.' },
  { labelled: false, tooltip: 'Share · Available when setup finishes.' },
])(
  'while the brain is being set up, Share explains why it is unavailable (labelled=$labelled)',
  async ({ labelled, tooltip }) => {
    openBrowserCloudPage();
    const requests: string[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      requests.push(String(input));
      return new Response(null, { status: 404 });
    });
    presentPendingBrain(BRAIN_ID);
    const document = new Y.Doc();
    render(
      <I18nProvider i18n={i18n}>
        <PublishSiteProvider>
          <DocumentShare
            docName="launch-plan"
            provider={{ document } as unknown as HocuspocusProvider}
            labelled={labelled}
          />
        </PublishSiteProvider>
      </I18nProvider>,
    );

    const share = page.getByRole('button', {
      name: 'Share. Available when setup finishes.',
      exact: true,
    });
    await expect.element(share).toBeVisible();
    expect(share.element()).toHaveAttribute('aria-disabled', 'true');
    await browserUser.tab();
    expect(share.element()).toHaveFocus();
    await expect.element(page.getByRole('tooltip')).toHaveTextContent(tooltip);
    await browserUser.keyboard('{Enter} ');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(requests).toEqual([]);
    document.destroy();
  },
);

test('a Desktop viewer gets neither Share nor Copy link once its access is known', async () => {
  const api = fakeShareApi({
    role: 'viewer',
    audience: 'restricted',
    access: [{ ...SARAH, role: 'viewer', inheritedFrom: 'brain' }],
  });
  let brainAnswered = false;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const response = await api.fetch(request);
    if (new URL(request.url).pathname === `/v1/brains/${BRAIN_ID}`) brainAnswered = true;
    return response;
  });
  const document = new Y.Doc();
  document.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, DOCUMENT_ID);
  const view = render(sharePage(document, true));
  await waitFor(() => expect(brainAnswered).toBe(true));
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));

  expect(screen.queryByTestId('share-control')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Copy link', exact: true })).toBeNull();
  view.rerender(sharePage(document, 'menu'));
  await page.getByRole('button', { name: 'More actions' }).click();
  const menu = page.getByRole('menu');
  await expect.element(menu).toBeVisible();
  expect(menu.getByRole('menuitem').elements()).toHaveLength(0);
  document.destroy();
});
