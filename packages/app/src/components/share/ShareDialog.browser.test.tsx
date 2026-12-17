import type { HocuspocusProvider } from '@hocuspocus/provider';
import { LINEAGE_DOC_ID_KEY } from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { FALLBACK_LOCALE } from '@inkeep/openknowledge-core/i18n/resolve-locale';
import { documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import { i18n, type Messages } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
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
import { userEvent as browserUser, page } from 'vitest/browser';
import * as Y from 'yjs';
import { FileAccessContext } from '@/cloud-web/file-access';
import { ManagePeopleLink } from '@/cloud-web/ManagePeopleLink';
import { installShellClients } from '@/cloud-web/shell-data';
import { PublishSiteProvider } from '@/components/publish/PublishSite';
import { BaseToaster } from '@/components/ui/base-toast';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { initializeBrainScope } from '@/lib/brain-scope';
import { brainSettingsSearch } from '@/lib/brain-settings-address';
import { queryClient, refreshReads } from '@/lib/data/query-client';
import {
  invalidateChannelResources,
  resourceFamilyKey,
  useResourceQuery,
} from '@/lib/data/resource';
import { documentAccess, shareBrain } from '@/lib/share/share-reads';
import { type Notice, type NoticeTone, toast } from '@/lib/toast';
import spanishCatalog from '@/locales/es/messages.json';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { pasteText } from '@/test-utils/chip-fields.test-helper';
import { exactTextContent } from '@/test-utils/exact-text.test-helper';
import { renderedMessageText } from '@/test-utils/rendered-message.test-helper';
import {
  clickAndFlush,
  useControlledTime,
} from '../../../tests/foundation/controlled-time.test-helper';
import { DocumentShare } from './DocumentShare';
import { ManagePeopleLinkContext } from './manage-people-link';
import {
  BRAIN_ID,
  BRAIN_PATH,
  brainAccessBlocked,
  clientOutdated,
  DANA,
  DOCUMENT_ID,
  type FakeShareApi,
  fakeShareApi,
  JAMIE,
  MAYA,
  OTHER_DOCUMENT_ID,
  SARAH,
  sharingConflict,
} from './share-api.test-helper';
import { shareMenu } from './share-menu.test-helper';

const DOC_LINK = 'https://app.openknowledge.com/projects/p#launch-plan';
const published = vi.hoisted(() => vi.fn<(notice: Notice, quiet: boolean) => void>());

function notices(tone: NoticeTone) {
  return published.mock.calls.flatMap(([notice]) =>
    notice.tone === tone
      ? [
          {
            ...notice,
            title: renderedMessageText(notice.title),
            description:
              notice.description === undefined
                ? undefined
                : renderedMessageText(notice.description),
          },
        ]
      : [],
  );
}

function titles(tone: NoticeTone) {
  return notices(tone).map(({ title }) => title);
}
const clipboard = vi.hoisted(() => ({ writes: [] as string[], refuses: false }));
const link = vi.hoisted(() => ({ current: null as string | null }));
const principal = vi.hoisted(() => ({ id: 'usr_sarah' as string | null }));

vi.mock(import('@/lib/toast'), async (load) => {
  const actual = await load();
  return {
    ...actual,
    showQuietFailure(notice) {
      published({ ...notice, tone: 'error' }, true);
      return actual.showQuietFailure(notice);
    },
    toast: {
      ...actual.toast,
      show(notice) {
        published(notice, false);
        return actual.toast.show(notice);
      },
    },
  };
});
vi.mock('@/lib/share/clipboard-adapter', () => ({
  scheduleClipboardWrite: async (text: string) => {
    if (clipboard.refuses) throw new DOMException('Write permission denied.', 'NotAllowedError');
    clipboard.writes.push(text);
  },
}));
vi.mock('@/lib/document-link', () => ({
  documentLink: () => link.current,
  useDocumentLinkAddress: () => null,
  useDocumentLinkAddressPending: () => false,
}));
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ principal: principal.id === null ? null : { id: principal.id } }),
}));

let api: FakeShareApi;

function providerFor(documentId: string): HocuspocusProvider {
  const document = new Y.Doc();
  document.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, documentId);
  return { document } as unknown as HocuspocusProvider;
}

async function renderShare(
  fake: FakeShareApi,
  {
    documentPath = 'launch-plan',
    path = `${BRAIN_PATH}/launch-plan`,
    alongside,
    labelled = true,
    folded = false,
  }: {
    documentPath?: string;
    path?: string;
    labelled?: boolean;
    folded?: boolean;
    alongside?:
      | { readonly kind: 'project-read' }
      | { readonly kind: 'doc'; readonly name: string; readonly documentId?: string };
  } = {},
) {
  api = fake;
  vi.stubGlobal('fetch', vi.fn(fake.fetch));
  window.history.pushState(null, '', path);
  function BrainReadDone() {
    const brain = useResourceQuery(shareBrain, {});
    return brain.data === undefined ? null : <span data-testid="project-read-done" />;
  }
  render(
    <I18nProvider i18n={i18n}>
      <PublishSiteProvider>
        <DocumentShare
          documentPath={documentPath}
          provider={providerFor(DOCUMENT_ID)}
          labelled={labelled}
        >
          {folded ? shareMenu : undefined}
        </DocumentShare>
        {alongside?.kind === 'project-read' ? <BrainReadDone /> : null}
        {alongside?.kind === 'doc' ? (
          <DocumentShare
            documentPath={alongside.name}
            provider={providerFor(alongside.documentId ?? DOCUMENT_ID)}
          />
        ) : null}
      </PublishSiteProvider>
    </I18nProvider>,
  );
}

async function renderShareInShell(fake: Pick<FakeShareApi, 'fetch'>) {
  vi.stubGlobal('fetch', vi.fn(fake.fetch));
  window.history.pushState(null, '', `${BRAIN_PATH}/launch-plan`);
  const root = createRootRoute({ component: () => <Outlet /> });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({
        getParentRoute: () => root,
        path: '/$workspace/$brain/',
        validateSearch: brainSettingsSearch,
        component: () => (
          <ManagePeopleLinkContext value={ManagePeopleLink}>
            <DocumentShare documentPath="launch-plan" provider={providerFor(DOCUMENT_ID)} />
          </ManagePeopleLinkContext>
        ),
      }),
    ]),
    history: createMemoryHistory({ initialEntries: [`${BRAIN_PATH}/`] }),
    trailingSlash: 'preserve',
    scrollRestoration: false,
  });
  render(
    <I18nProvider i18n={i18n}>
      <PublishSiteProvider>
        <RouterProvider router={router} />
      </PublishSiteProvider>
    </I18nProvider>,
  );
  return router;
}

function linkAudience(dialog: HTMLElement): string | null {
  return within(dialog).queryByTestId('share-link-audience')?.textContent ?? null;
}

const ADD_PEOPLE = 'Add people by name or email';
const ACCESS_PATH = `/v1/brains/${BRAIN_ID}/documents/${DOCUMENT_ID}/access`;
const UNCONFIRMED_CHANGE =
  'Could not confirm the change. Check who has access before trying again.';

function failAccessAfterWrite(fake: FakeShareApi, write: string, failedReads = 2) {
  const statuses: number[] = [];
  const accessReads = Promise.withResolvers<void>();
  const server: FakeShareApi = {
    ...fake,
    fetch: async (input, init) => {
      const request = input instanceof Request ? input : new Request(String(input), init);
      const pathname = new URL(request.url).pathname;
      const path = pathname.startsWith(`${BRAIN_PATH}/`)
        ? pathname.slice(BRAIN_PATH.length)
        : pathname;
      const response = await fake.fetch(request);
      if (`${request.method} ${path}` === write) {
        const unavailable = publicApiError(503, 'SERVICE_UNAVAILABLE', 'Access is still applying');
        unavailable.headers.set('Retry-After', '1');
        fake.failNextRead('access', unavailable, failedReads);
        statuses.push(response.status);
      } else if (statuses.length > 0 && request.method === 'GET' && path === ACCESS_PATH) {
        statuses.push(response.status);
        if (statuses.length === failedReads + 1) accessReads.resolve();
      }
      return response;
    },
  };
  return { server, statuses, accessReads: accessReads.promise };
}

async function waitForShareFeedback() {
  await waitFor(
    () => expect(notices('success').length + notices('error').length).toBeGreaterThan(0),
    { timeout: 10_000 },
  );
}

async function sendFromPageLeft(
  signal: AbortSignal,
  accessRead: 'answers' | 'fails',
  leaving: 'for another page' | 'share mode' = 'for another page',
  moment: 'before acceptance' | 'during the confirming read' = 'before acceptance',
): Promise<number[]> {
  const fake = ownerWithMembers();
  const writeSent = Promise.withResolvers<void>();
  const letWriteFinish = Promise.withResolvers<void>();
  const confirmingRead = Promise.withResolvers<AbortSignal | null>();
  const letConfirmingReadFinish = Promise.withResolvers<void>();
  const releaseAll = () => {
    writeSent.resolve();
    letWriteFinish.resolve();
    confirmingRead.resolve(null);
    letConfirmingReadFinish.resolve();
  };
  signal.addEventListener('abort', releaseAll, { once: true });
  onTestFinished(releaseAll);
  const pageAccessPath = `${BRAIN_PATH}${ACCESS_PATH}`;
  let accepted = false;
  let heldConfirmingRead = false;
  const readsAfterAcceptance: number[] = [];
  const server: FakeShareApi = {
    ...fake,
    fetch: async (input, init) => {
      const request = input instanceof Request ? input : new Request(String(input), init);
      if (request.url.includes(OTHER_DOCUMENT_ID))
        return fake.fetch(
          new Request(request.url.replaceAll(OTHER_DOCUMENT_ID, DOCUMENT_ID), request),
        );
      const pathname = new URL(request.url).pathname;
      if (request.method === 'POST' && pathname === pageAccessPath) {
        writeSent.resolve();
        await letWriteFinish.promise;
        const response = await fake.fetch(request);
        accepted = response.status === 200;
        if (accepted && accessRead === 'fails')
          fake.failNextRead(
            'access',
            publicApiError(503, 'SERVICE_UNAVAILABLE', 'Access is still applying'),
            2,
          );
        return response;
      }
      if (
        accepted &&
        moment === 'during the confirming read' &&
        request.method === 'GET' &&
        pathname === pageAccessPath &&
        !heldConfirmingRead
      ) {
        heldConfirmingRead = true;
        confirmingRead.resolve(request.signal);
        await letConfirmingReadFinish.promise;
        request.signal.throwIfAborted();
      }
      const response = await fake.fetch(request);
      if (accepted && request.method === 'GET' && pathname === pageAccessPath)
        readsAfterAcceptance.push(response.status);
      return response;
    },
  };
  api = server;
  vi.stubGlobal('fetch', vi.fn(server.fetch));
  window.history.pushState(null, '', `${BRAIN_PATH}/launch-plan`);
  const launchPlan = providerFor(DOCUMENT_ID);
  const roadmap = providerFor(OTHER_DOCUMENT_ID);
  const onPage = (documentPath: string, provider: HocuspocusProvider) => (
    <I18nProvider i18n={i18n}>
      <PublishSiteProvider>
        <DocumentShare documentPath={documentPath} provider={provider} />
      </PublishSiteProvider>
    </I18nProvider>
  );
  const pageAccess = () =>
    queryClient
      .getQueryCache()
      .findAll({ queryKey: resourceFamilyKey(documentAccess) })
      .filter((query) => JSON.stringify(query.queryKey).includes(DOCUMENT_ID));
  const { rerender } = render(onPage('launch-plan', launchPlan));
  const dialog = await openDialog();
  await chooseDana(dialog);
  const leavePage = async () => {
    rerender(
      leaving === 'share mode'
        ? onPage('__skill__/project/demo', launchPlan)
        : onPage('roadmap', roadmap),
    );
    await waitFor(() => expect(screen.queryByTestId('share-dialog')).toBeNull());
    expect(pageAccess()).toHaveLength(1);
    await waitFor(() => expect(pageAccess()[0]?.isActive()).toBe(false));
  };
  try {
    await userEvent.click(within(dialog).getByTestId('share-send'));
    await writeSent.promise;
    signal.throwIfAborted();
    if (moment === 'before acceptance') {
      await leavePage();
      letWriteFinish.resolve();
    } else {
      letWriteFinish.resolve();
      const readSignal = await confirmingRead.promise;
      signal.throwIfAborted();
      await leavePage();
      expect(readSignal?.aborted).toBe(true);
      letConfirmingReadFinish.resolve();
    }
    await waitForShareFeedback();
    return readsAfterAcceptance;
  } finally {
    releaseAll();
  }
}

function accessWrites(): string[] {
  return api.requests.filter((request) => request === `POST ${ACCESS_PATH}`);
}

async function chooseDana(dialog: HTMLElement) {
  await within(dialog).findByText('Sarah');
  await userEvent.type(within(dialog).getByRole('combobox', { name: ADD_PEOPLE }), 'dana');
  await userEvent.click(await screen.findByRole('option', { name: /Dana Kim/ }));
}

function ownerWithMembers() {
  return fakeShareApi({
    role: 'owner',
    audience: 'restricted',
    workspaceRole: 'admin',
    members: [SARAH, DANA],
    access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
  });
}

async function confirmIn(title: string, action: string) {
  const confirmation = await screen.findByRole('dialog', { name: title });
  await userEvent.click(within(confirmation).getByRole('button', { name: action }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: title })).toBeNull());
}

async function clickOutsideDialog() {
  const backdrop = document.querySelector<HTMLElement>('[data-slot="dialog-overlay"]');
  if (backdrop === null) throw new Error('Dialog backdrop is missing');
  await userEvent.click(backdrop);
}

async function openDialog() {
  await userEvent.click(await screen.findByTestId('share-control'));
  return screen.findByTestId('share-dialog');
}

function switchToSpanish() {
  i18n.load('es', spanishCatalog.messages as unknown as Messages);
  onTestFinished(() => act(() => i18n.activate(FALLBACK_LOCALE)));
  act(() => i18n.activate('es'));
}

async function tabTo(target: HTMLElement) {
  for (let step = 0; step < 30 && document.activeElement !== target; step++)
    await browserUser.keyboard('{Tab}');
  expect(document.activeElement).toBe(target);
}

beforeEach(() => {
  i18n.loadAndActivate({ locale: 'en', messages: {} });
  queryClient.clear();
  setBrowserBrainId(BRAIN_ID);
  initializeBrainScope({ brainPath: BRAIN_PATH });
  principal.id = SARAH.userId;
  clipboard.writes.length = 0;
  clipboard.refuses = false;
  link.current = DOC_LINK;
  published.mockClear();
});

afterEach(() => {
  toast.clearAll();
  cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.pushState(null, '', '/');
  setBrowserBrainId(null);
  initializeBrainScope({ brainPath: null });
});

describe('where the Share control appears', () => {
  test('a local brain shows neither Share nor Copy link and reads no sharing data', async () => {
    await renderShare(fakeShareApi({ role: 'owner', audience: 'restricted', access: [] }), {
      path: '/',
      alongside: { kind: 'project-read' },
    });
    await screen.findByTestId('project-read-done');
    expect(screen.queryByTestId('share-control')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Copy link' })).toBeNull();
    expect(api.requests).toContain(`GET /v1/brains/${BRAIN_ID}`);
    expect(
      api.requests.filter((request) => /\/(documents|members|invitations|site)/.test(request)),
    ).toEqual([]);
  });

  test('a managed skill file on Cloud shows neither Share nor Copy link', async () => {
    installShellClients();
    await renderShare(fakeShareApi({ role: 'owner', audience: 'restricted', access: [] }), {
      documentPath: '__skill__/project/demo',
      alongside: { kind: 'doc', name: 'launch-plan' },
    });
    await screen.findByTestId('share-control');
    expect(screen.getAllByTestId('share-control')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Copy link' })).toBeNull();
  });
});

describe('who gets Share and who gets Copy link', () => {
  beforeAll(() => {
    installShellClients();
  });

  test('a brain Viewer gets neither Share nor Copy link', async () => {
    principal.id = 'usr_priya';
    await renderShare(fakeShareApi({ role: 'viewer', audience: 'restricted', access: [] }), {
      alongside: { kind: 'project-read' },
    });
    expect(await screen.findByTestId('project-read-done')).toBeTruthy();
    expect(screen.queryByTestId('share-control')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Copy link' })).toBeNull();
    expect(api.requests.some((request) => request.includes('/access'))).toBe(false);
  });

  test('a reader of a shared file gets neither Share nor Copy link', async () => {
    principal.id = JAMIE.userId;
    api = fakeShareApi({ role: 'guest', audience: 'restricted', access: [] });
    vi.stubGlobal('fetch', vi.fn(api.fetch));
    window.history.pushState(null, '', `${BRAIN_PATH}/launch-plan`);
    render(
      <I18nProvider i18n={i18n}>
        <FileAccessContext
          value={{
            kind: 'file',
            workspaceId: 'inkeep',
            brainId: BRAIN_ID,
            documentId: DOCUMENT_ID,
            documentPath: 'launch-plan',
            docExt: '.md',
            principalId: JAMIE.userId,
            capabilities: documentCapabilities({ kind: 'file_share', workspaceReadOnly: false })
              .capabilities,
          }}
        >
          <PublishSiteProvider>
            <DocumentShare documentPath="launch-plan" provider={providerFor(DOCUMENT_ID)} />
            <button type="button">Rendered</button>
          </PublishSiteProvider>
        </FileAccessContext>
      </I18nProvider>,
    );
    expect(screen.getByRole('button', { name: 'Rendered' })).toBeTruthy();
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(screen.queryByTestId('share-control')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Copy link' })).toBeNull();
  });

  test('a Guest, who cannot read the brain, gets a Copy link button', async () => {
    principal.id = JAMIE.userId;
    await renderShare(fakeShareApi({ role: 'guest', audience: 'restricted', access: [] }));
    expect(await screen.findByRole('button', { name: 'Copy link' })).toBeTruthy();
    expect(screen.queryByTestId('share-control')).toBeNull();
  });

  test('a brain read that fails without a refusal still offers Copy link', async () => {
    const fake = fakeShareApi({ role: 'owner', audience: 'restricted', access: [] });
    fake.failNextRead('project', publicApiError(500, 'INTERNAL_SERVER_ERROR', 'Boom'));
    await renderShare(fake);
    expect(await screen.findByRole('button', { name: 'Copy link' })).toBeTruthy();
    expect(screen.queryByTestId('share-control')).toBeNull();
  });

  test('an Editor gets Share, and the dialog lists the brain owner as inherited', async () => {
    principal.id = MAYA.userId;
    await renderShare(
      fakeShareApi({
        role: 'editor',
        audience: 'team',
        access: [
          { ...SARAH, role: 'owner', accessFrom: 'brain' },
          { ...MAYA, role: 'editor', accessFrom: 'workspace' },
        ],
      }),
    );
    const dialog = await openDialog();
    expect(await within(dialog).findByText('Sarah')).toBeTruthy();
    expect(within(dialog).getByText('From the brain')).toBeTruthy();
    expect(within(dialog).getByText('Owner')).toBeTruthy();
    expect(within(dialog).queryByText('Maya Chen')).toBeNull();
    expect(within(dialog).getByTestId('share-general-access').textContent).toContain(
      'Everyone in Inkeep',
    );
  });

  test('people with access through the brain show their brain role', async () => {
    principal.id = SARAH.userId;
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        access: [
          { ...SARAH, role: 'owner', accessFrom: 'brain' },
          { ...MAYA, role: 'editor', accessFrom: 'brain' },
          { ...DANA, role: 'viewer', accessFrom: 'brain' },
          { ...JAMIE, role: 'viewer', accessFrom: 'document' },
        ],
      }),
    );
    const dialog = await openDialog();
    await within(dialog).findByText('Dana Kim');
    expect(personRow(dialog, 'Sarah').textContent).toContain('Owner');
    expect(personRow(dialog, 'Maya Chen').textContent).toContain('Editor');
    expect(personRow(dialog, 'Dana Kim').textContent).toContain('Viewer');
    const headings = within(dialog)
      .getAllByRole('heading', { level: 3 })
      .map((heading) => heading.textContent);
    expect(headings).toEqual(expect.arrayContaining(['From the brain', 'Shared directly']));
    expect(within(dialog).getByRole('button', { name: 'Jamie: Viewer' })).toBeTruthy();
    expect(dialog.textContent).not.toContain('has no effect right now');
  });

  test('a brain open to everyone keeps its brain people and direct shares in the list, with a mark and the reason', async () => {
    principal.id = SARAH.userId;
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'team',
        access: [
          { ...SARAH, role: 'owner', accessFrom: 'brain' },
          { ...MAYA, role: 'editor', accessFrom: 'workspace' },
          { ...DANA, role: 'editor', accessFrom: 'workspace' },
          { ...JAMIE, kind: 'member', role: 'editor', accessFrom: 'workspace', direct: true },
        ],
        brainMembers: [
          { userId: SARAH.userId, name: SARAH.name, email: SARAH.email ?? '', role: 'owner' },
          { userId: MAYA.userId, name: MAYA.name, email: MAYA.email ?? '', role: 'editor' },
          { userId: DANA.userId, name: DANA.name, email: DANA.email ?? '', role: 'viewer' },
        ],
      }),
    );
    const dialog = await openDialog();
    await within(dialog).findByText(DANA.name);
    expect(personRow(dialog, MAYA.name).textContent).toContain('Editor');
    expect(personRow(dialog, DANA.name).textContent).toContain('Editor');
    expect(personRow(dialog, DANA.name).textContent).not.toContain('Viewer');
    expect(dialog.textContent).toContain(
      'Everyone in Inkeep can edit this brain, so Viewer has no effect right now.',
    );
    const jamie = within(dialog).getByRole('button', {
      name: 'Jamie: Editor. Everyone in Inkeep can edit this brain.',
    });
    await userEvent.click(jamie);
    const menu = await screen.findByRole('menu', { name: 'Jamie' });
    const viewer = within(menu).getByRole('menuitemradio', { name: 'Viewer' });
    expect(viewer.getAttribute('aria-checked')).toBe('true');
    expect(viewer.getAttribute('aria-disabled')).toBe('true');
    expect(within(menu).getByRole('menuitem', { name: 'Remove' })).toBeTruthy();
  });

  const publicBrain = (
    extra: { brainMembers?: Parameters<typeof fakeShareApi>[0]['brainMembers'] } = {},
  ) =>
    fakeShareApi({
      role: 'owner',
      audience: 'team',
      access: [
        { ...SARAH, role: 'owner', accessFrom: 'brain' },
        { ...MAYA, role: 'editor', accessFrom: 'workspace' },
        { ...JAMIE, kind: 'member', role: 'editor', accessFrom: 'workspace', direct: true },
      ],
      brainMembers: [
        { userId: SARAH.userId, name: SARAH.name, email: SARAH.email ?? '', role: 'owner' },
        { userId: MAYA.userId, name: MAYA.name, email: MAYA.email ?? '', role: 'editor' },
      ],
      ...extra,
    });

  test('an unfamiliar workspace shows the reported editor and viewer roles without inferring workspace-wide editing', async () => {
    principal.id = SARAH.userId;
    const fake = publicBrain();
    fake.access.push({ ...DANA, role: 'viewer', accessFrom: 'workspace', direct: true });
    fake.failNextRead(
      'workspaces',
      Response.json({
        items: [{ id: 'ws_inkeep', name: 'Inkeep', alias: 'inkeep', kind: 'organization' }],
        nextCursor: null,
      }),
    );
    await renderShare(fake);
    const dialog = await openDialog();
    await within(dialog).findByText(JAMIE.name);
    const jamie = within(dialog).getByRole('button', { name: 'Jamie: Editor' });
    expect(jamie).toHaveTextContent('Editor');
    expect(within(dialog).getByRole('button', { name: 'Dana Kim: Viewer' })).toBeVisible();
    expect(within(dialog).queryByText('Can edit')).toBeNull();
    expect(dialog.textContent).not.toContain('Everyone in Inkeep can edit');
    await userEvent.click(jamie);
    const viewer = await screen.findByRole('menuitemradio', { name: 'Viewer' });
    expect(viewer).toHaveAttribute('aria-disabled', 'true');
  });

  test('a workspace editor with an unfamiliar direct grant gets no Viewer option or explanation', async () => {
    principal.id = SARAH.userId;
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'team',
        access: [
          { ...SARAH, role: 'owner', accessFrom: 'brain' },
          {
            ...DANA,
            role: 'editor',
            accessFrom: 'workspace',
            direct: true,
            directRole: 'commenter',
          },
        ],
      }),
    );
    const dialog = await openDialog();
    await userEvent.click(await within(dialog).findByRole('button', { name: /^Dana Kim: Editor/ }));
    const menu = await screen.findByRole('menu', { name: 'Dana Kim' });
    expect(within(menu).getByRole('menuitem', { name: 'Remove' })).toBeVisible();
    expect(within(menu).queryByRole('menuitemradio')).toBeNull();
    expect(screen.queryByText(/Viewer has no effect/)).toBeNull();
  });

  test('in a public brain the list waits for the brain member list instead of showing it partly', async () => {
    principal.id = SARAH.userId;
    const fake = publicBrain();
    const release = fake.holdMembersRead();
    await renderShare(fake);
    const dialog = await openDialog();
    await waitFor(() => expect(within(dialog).getByRole('status', { busy: true })).toBeTruthy());
    expect(within(dialog).queryByText('Shared directly')).toBeNull();
    expect(within(dialog).queryByText('Jamie')).toBeNull();
    release();
    expect(await within(dialog).findByText(MAYA.name)).toBeTruthy();
    expect(personRow(dialog, MAYA.name).textContent).toContain('Editor');
    expect(within(dialog).getByText('Shared directly')).toBeTruthy();
  });

  test('a list a blocked brain access stops says why and offers no retry', async () => {
    const fake = ownerWithMembers();
    fake.failNextRead('access', brainAccessBlocked(null), 3);
    await renderShare(fake);
    const dialog = await openDialog();
    expect(
      await within(dialog).findByText(
        "Access to this page can't change until we fix a problem with its brain.",
        {},
        { timeout: 5000 },
      ),
    ).toBeTruthy();
    expect(within(dialog).queryByText('Could not load who has access.')).toBeNull();
    expect(within(dialog).queryByRole('button', { name: 'Try again' })).toBeNull();
  });

  test('in a public brain a failed brain member list says so, and Try again reads it again', async () => {
    principal.id = SARAH.userId;
    const fake = publicBrain();
    fake.failNextRead('members', new Response(null, { status: 503 }), 2);
    await renderShare(fake);
    const dialog = await openDialog();
    expect(
      await within(dialog).findByText('Could not load who has access.', {}, { timeout: 5000 }),
    ).toBeTruthy();
    expect(within(dialog).queryByText('Jamie')).toBeNull();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Try again' }));
    expect(await within(dialog).findByText(MAYA.name)).toBeTruthy();
    expect(within(dialog).getByText('Jamie')).toBeTruthy();
  });

  test('in a public brain a failed workspace list says so instead of showing stored roles as final, and Try again reads it again', async () => {
    principal.id = SARAH.userId;
    const fake = publicBrain();
    fake.failNextRead('workspaces', new Response(null, { status: 503 }), 2);
    await renderShare(fake);
    const dialog = await openDialog();
    expect(
      await within(dialog).findByText('Could not load who has access.', {}, { timeout: 5000 }),
    ).toBeTruthy();
    expect(within(dialog).queryByText('Jamie')).toBeNull();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Try again' }));
    expect(
      await within(dialog).findByRole('button', {
        name: 'Jamie: Editor. Everyone in Inkeep can edit this brain.',
      }),
    ).toBeTruthy();
  });

  test('a page shared directly stays in the short list when the brain has many members', async () => {
    principal.id = SARAH.userId;
    const many = Array.from({ length: 6 }, (_, index) => ({
      userId: `usr_member_${index}`,
      name: `Member ${index}`,
      email: `member${index}@example.test`,
      kind: 'member' as const,
    }));
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        access: [
          { ...SARAH, role: 'owner', accessFrom: 'brain' },
          ...many.map((person) => ({
            ...person,
            role: 'editor' as const,
            accessFrom: 'brain' as const,
          })),
          { ...JAMIE, role: 'viewer', accessFrom: 'document' },
        ],
      }),
    );
    const dialog = await openDialog();
    expect(await within(dialog).findByText('Jamie')).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: /See all/ })).toBeTruthy();
  });
});

function personRow(dialog: HTMLElement, name: string): HTMLElement {
  const row = within(dialog).getByText(name).closest<HTMLElement>('.min-h-12');
  if (row === null) throw new Error(`No row for ${name}`);
  return row;
}

function copiedWordShown(button: HTMLElement): boolean {
  return within(button).getByText('Copied', { exact: true }).checkVisibility({
    visibilityProperty: true,
  });
}

describe('when access changes while Share is open', () => {
  beforeAll(() => {
    installShellClients();
  });

  test('a dialog that closed because share access went away stays closed when it comes back', async () => {
    const fake = fakeShareApi({
      role: 'editor',
      audience: 'restricted',
      access: [{ ...SARAH, role: 'editor', accessFrom: 'brain' }],
    });
    await renderShare(fake);
    await openDialog();
    fake.setRole('viewer');
    act(() => invalidateChannelResources(['project-authorization']));
    await waitFor(() => expect(screen.queryByTestId('share-control')).toBeNull());
    await waitFor(() => expect(screen.queryByTestId('share-dialog')).toBeNull());
    fake.setRole('editor');
    act(() => invalidateChannelResources(['project-authorization']));
    await screen.findByTestId('share-control');
    expect(screen.queryByTestId('share-dialog')).toBeNull();
  });

  test('a dialog left open on one page does not open again when you come back to that page', async () => {
    const fake = fakeShareApi({
      role: 'owner',
      audience: 'restricted',
      access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
    });
    api = fake;
    vi.stubGlobal('fetch', vi.fn(fake.fetch));
    window.history.pushState(null, '', `${BRAIN_PATH}/launch-plan`);
    const provider = providerFor(DOCUMENT_ID);
    const onPage = (documentPath: string) => (
      <I18nProvider i18n={i18n}>
        <PublishSiteProvider>
          <DocumentShare documentPath={documentPath} provider={provider} />
        </PublishSiteProvider>
      </I18nProvider>
    );
    const { rerender } = render(onPage('launch-plan'));
    await openDialog();
    rerender(onPage('roadmap'));
    await waitFor(() => expect(screen.queryByTestId('share-dialog')).toBeNull());
    rerender(onPage('launch-plan'));
    await screen.findByTestId('share-control');
    expect(screen.queryByTestId('share-dialog')).toBeNull();
  });

  test('closing from See all keeps showing the full list while the dialog fades out', async () => {
    const guests = ['Ana', 'Ben', 'Cy', 'Di', 'Ed'].map((name) => ({
      userId: `usr_${name.toLowerCase()}`,
      name,
      email: `${name.toLowerCase()}@acme.co`,
      kind: 'guest' as const,
      role: 'viewer' as const,
      accessFrom: 'document' as const,
    }));
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }, ...guests],
      }),
    );
    const dialog = await openDialog();
    await userEvent.click(await within(dialog).findByRole('button', { name: /See all 6/ }));
    await waitFor(() => expect(within(dialog).queryByTestId('share-send')).toBeNull());
    const shareTabShown: boolean[] = [];
    const observer = new MutationObserver(() => {
      shareTabShown.push(document.querySelector('[data-testid="share-send"]') !== null);
    });
    observer.observe(document.body, { subtree: true, childList: true, attributes: true });
    onTestFinished(() => observer.disconnect());
    await clickOutsideDialog();
    await waitFor(() => expect(screen.queryByTestId('share-dialog')).toBeNull());
    expect(shareTabShown).not.toContain(true);
  });

  test('a brain access change refreshes who has access and the pending invites in an open dialog', async () => {
    const fake = fakeShareApi({
      role: 'owner',
      audience: 'restricted',
      access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
    });
    await renderShare(fake);
    const dialog = await openDialog();
    await within(dialog).findByText('Sarah');
    fake.access.push({ ...MAYA, role: 'viewer', accessFrom: 'document' });
    fake.invitations.push({ invitationId: 'inv_lee', email: 'lee@northwind.com' });
    act(() => invalidateChannelResources(['project-authorization']));
    expect(await within(dialog).findByText('Maya Chen')).toBeVisible();
    expect(await within(dialog).findByText('lee@northwind.com')).toBeVisible();
  });
});

describe('what Share says about who can open the page', () => {
  beforeAll(() => {
    installShellClients();
  });

  const others = {
    'only you': { access: [], invitations: [] },
    'a brain member': {
      access: [{ ...MAYA, role: 'editor' as const, accessFrom: 'brain' as const }],
      invitations: [],
    },
    'someone added': {
      access: [{ ...JAMIE, role: 'viewer' as const, accessFrom: 'document' as const }],
      invitations: [],
    },
    'someone invited': {
      access: [],
      invitations: [{ invitationId: 'inv_lee', email: 'lee@northwind.com' }],
    },
  };
  type Others = keyof typeof others;
  type Said = {
    readonly icon: string;
    readonly tooltip: string;
    readonly footnote: string;
    readonly generalAccess: string | null;
  };
  const restrictedTeam = (said: Pick<Said, 'icon' | 'footnote'>): Said => ({
    ...said,
    tooltip:
      said.icon === 'people' ? 'Share. Shared with people' : 'Share. Only people with access',
    generalAccess: 'Only people with access',
  });
  const everyone: Said = {
    icon: 'workspace',
    tooltip: 'Share. Everyone in Inkeep',
    footnote: 'Everyone in Inkeep can open this link',
    generalAccess: 'Everyone in InkeepCan edit',
  };
  const openedToWorkspace: Said = { ...everyone, generalAccess: 'Everyone in InkeepCan view' };
  const personal = (icon: string, footnote: string): Said => ({
    icon,
    tooltip: icon === 'people' ? 'Share. Shared with people' : 'Share. Only people with access',
    footnote,
    generalAccess: null,
  });
  const cases: readonly {
    readonly workspaceKind: 'team' | 'personal';
    readonly audience: 'team' | 'restricted';
    readonly generalAccess: 'restricted' | 'workspace';
    readonly others: Others;
    readonly said: Said;
  }[] = [
    ...(['only you', 'a brain member', 'someone added', 'someone invited'] as const).flatMap(
      (who) =>
        (['restricted', 'workspace'] as const).map((generalAccess) => ({
          workspaceKind: 'team' as const,
          audience: 'team' as const,
          generalAccess,
          others: who,
          said: everyone,
        })),
    ),
    ...(['only you', 'a brain member', 'someone added', 'someone invited'] as const).map((who) => ({
      workspaceKind: 'team' as const,
      audience: 'restricted' as const,
      generalAccess: 'workspace' as const,
      others: who,
      said: openedToWorkspace,
    })),
    {
      workspaceKind: 'team',
      audience: 'restricted',
      generalAccess: 'restricted',
      others: 'only you',
      said: restrictedTeam({ icon: 'project', footnote: 'Only you can open this link' }),
    },
    {
      workspaceKind: 'team',
      audience: 'restricted',
      generalAccess: 'restricted',
      others: 'a brain member',
      said: restrictedTeam({
        icon: 'project',
        footnote: 'Only people with access can open this link',
      }),
    },
    {
      workspaceKind: 'team',
      audience: 'restricted',
      generalAccess: 'restricted',
      others: 'someone added',
      said: restrictedTeam({
        icon: 'people',
        footnote: 'Only people with access can open this link',
      }),
    },
    {
      workspaceKind: 'team',
      audience: 'restricted',
      generalAccess: 'restricted',
      others: 'someone invited',
      said: restrictedTeam({
        icon: 'people',
        footnote: 'Only people with access can open this link',
      }),
    },
    ...(['team', 'restricted'] as const).flatMap((audience) =>
      (['restricted', 'workspace'] as const).flatMap((generalAccess) => [
        {
          workspaceKind: 'personal' as const,
          audience,
          generalAccess,
          others: 'only you' as const,
          said: personal('project', 'Only you can open this link'),
        },
        {
          workspaceKind: 'personal' as const,
          audience,
          generalAccess,
          others: 'a brain member' as const,
          said: personal('project', 'Only people invited can open this link'),
        },
        {
          workspaceKind: 'personal' as const,
          audience,
          generalAccess,
          others: 'someone added' as const,
          said: personal('people', 'Only people invited can open this link'),
        },
        {
          workspaceKind: 'personal' as const,
          audience,
          generalAccess,
          others: 'someone invited' as const,
          said: personal('people', 'Only people invited can open this link'),
        },
      ]),
    ),
  ];

  test.each(cases)(
    'a $audience brain in a $workspaceKind workspace, file set to $generalAccess, shared with $others',
    async ({ workspaceKind, audience, generalAccess, others: who, said }) => {
      await renderShare(
        fakeShareApi({
          role: 'owner',
          audience,
          generalAccess,
          workspaceKind,
          workspaceRole: workspaceKind === 'personal' ? 'owner' : 'member',
          access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }, ...others[who].access],
          invitations: [...others[who].invitations],
        }),
      );
      const dialog = await openDialog();
      await waitFor(() => {
        const control = screen.getByTestId('share-control');
        expect({
          icon: control.getAttribute('data-audience'),
          tooltip: control.getAttribute('aria-label'),
          footnote: linkAudience(dialog),
          generalAccess: within(dialog).queryByTestId('share-general-access')?.textContent ?? null,
        }).toEqual(said);
      });
    },
  );
});

describe('copying the document link', () => {
  beforeAll(() => {
    installShellClients();
  });

  test('the Copy link button says "Copied" in place of a toast', async () => {
    const fake = fakeShareApi({ role: 'owner', audience: 'restricted', access: [] });
    fake.failNextRead('project', publicApiError(500, 'INTERNAL_SERVER_ERROR', 'Boom'));
    await renderShare(fake);
    const button = await screen.findByRole('button', { name: 'Copy link' });

    useControlledTime();
    await clickAndFlush(button);

    expect(copiedWordShown(button)).toBe(true);
    expect(clipboard.writes).toEqual([DOC_LINK]);
    expect(screen.getByRole('status')).toHaveTextContent('Copied');
    expect(notices('success')).toEqual([]);
  });

  test.for(['button', 'menuitem'] as const)(
    'after the brain read fails, the Copy link %s writes the ready page address',
    async (role) => {
      const fake = fakeShareApi({ role: 'owner', audience: 'restricted', access: [] });
      fake.failNextRead('project', publicApiError(500, 'INTERNAL_SERVER_ERROR', 'Boom'));
      const address = 'https://cloud.example.com/local-org/product-specs/~/planning/Launch%20plan';
      link.current = address;
      await renderShare(fake, {
        documentPath: 'planning/Launch plan',
        labelled: false,
        folded: role === 'menuitem',
      });

      if (role === 'menuitem') await page.getByRole('button', { name: 'More actions' }).click();
      const copy = page.getByRole(role, { name: 'Copy link', exact: true });
      await expect.element(copy).toBeVisible();
      if (role === 'button') {
        await copy.hover();
        await expect.element(page.getByRole('tooltip')).toHaveTextContent('Copy link');
      }
      await copy.click();
      if (role === 'menuitem') {
        await waitFor(() =>
          expect(notices('success').map(({ title }) => title)).toContain('Link copied'),
        );
        await expect.element(page.getByRole('menu')).not.toBeInTheDocument();
      } else {
        await expect.element(page.getByRole('status')).toHaveTextContent('Copied');
      }
      expect(clipboard.writes).toEqual([address]);
    },
  );

  test('a document with no link says "Couldn\'t copy" on the button, with no toast', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    link.current = null;
    const fake = fakeShareApi({ role: 'owner', audience: 'restricted', access: [] });
    fake.failNextRead('project', publicApiError(500, 'INTERNAL_SERVER_ERROR', 'Boom'));
    await renderShare(fake);
    const button = await screen.findByRole('button', { name: 'Copy link' });

    await userEvent.click(button);

    await waitFor(() => expect(button).toHaveTextContent("Couldn't copy"));
    expect(screen.getByRole('status')).toHaveTextContent("Couldn't copy");
    expect(clipboard.writes).toEqual([]);
    expect(notices('error')).toEqual([]);
  });

  test('Copy link in the Share dialog says "Copied" in place of a toast', async () => {
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
      }),
    );
    const dialog = await openDialog();
    const button = within(dialog).getByRole('button', { name: 'Copy link' });

    useControlledTime();
    await clickAndFlush(button);

    expect(copiedWordShown(button)).toBe(true);
    expect(clipboard.writes).toEqual([DOC_LINK]);
    expect(notices('success')).toEqual([]);
  });

  test('a refused copy in the Share dialog says "Couldn\'t copy" on its button, with no toast', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    clipboard.refuses = true;
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
      }),
    );
    const dialog = await openDialog();
    const button = within(dialog).getByRole('button', { name: 'Copy link' });

    await userEvent.click(button);

    await waitFor(() => expect(button).toHaveTextContent("Couldn't copy"));
    expect(notices('error')).toEqual([]);
  });
});

describe('the Share button shows the widest audience', () => {
  beforeAll(() => {
    installShellClients();
  });

  test.each([
    {
      name: 'a Team project is everyone at the workspace',
      audience: 'team' as const,
      generalAccess: 'restricted' as const,
      access: [{ ...JAMIE, role: 'viewer' as const, accessFrom: 'document' as const }],
      invitations: [],
      expected: 'workspace',
    },
    {
      name: 'a Private project doc with a pending invite is shared with people',
      audience: 'restricted' as const,
      generalAccess: 'restricted' as const,
      access: [{ ...SARAH, role: 'owner' as const, accessFrom: 'brain' as const }],
      invitations: [{ invitationId: 'inv_1', email: 'lee@northwind.com' }],
      expected: 'people',
    },
    {
      name: 'a Private project doc open to the workspace is everyone in the workspace',
      audience: 'restricted' as const,
      generalAccess: 'workspace' as const,
      access: [{ ...JAMIE, role: 'viewer' as const, accessFrom: 'document' as const }],
      invitations: [],
      expected: 'workspace',
    },
    {
      name: 'a Private project doc with only project people is locked to the project',
      audience: 'restricted' as const,
      generalAccess: 'restricted' as const,
      access: [{ ...SARAH, role: 'owner' as const, accessFrom: 'brain' as const }],
      invitations: [],
      expected: 'project',
    },
  ])('$name', async ({ audience, generalAccess, access, invitations, expected }) => {
    await renderShare(
      fakeShareApi({ role: 'owner', audience, access, invitations, generalAccess }),
    );
    await waitFor(() =>
      expect(screen.getByTestId('share-control').getAttribute('data-audience')).toBe(expected),
    );
  });

  test('an invite to another page in the brain does not change the audience or the list', async () => {
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
        invitations: [
          { invitationId: 'inv_other', email: 'lee@northwind.com', documentId: OTHER_DOCUMENT_ID },
        ],
      }),
    );
    await waitFor(() =>
      expect(screen.getByTestId('share-control').getAttribute('data-audience')).toBe('project'),
    );
    const dialog = await openDialog();
    await within(dialog).findByText('Sarah');
    expect(within(dialog).queryByText('lee@northwind.com')).toBeNull();
  });

  test('a Private brain doc claims no audience until who has access is known', async () => {
    const fake = fakeShareApi({
      role: 'owner',
      audience: 'restricted',
      access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
      invitations: [{ invitationId: 'inv_1', email: 'lee@northwind.com' }],
    });
    fake.failNextRead('access', publicApiError(500, 'INTERNAL_SERVER_ERROR', 'Boom'));
    await renderShare(fake);
    const dialog = await openDialog();
    const retry = await within(dialog).findByRole('button', { name: 'Try again' });
    const control = screen.getByTestId('share-control');
    expect(control.getAttribute('data-audience')).toBeNull();
    expect(control.getAttribute('aria-label')).toBeNull();
    expect(within(dialog).queryByRole('region', { name: 'Workspace access' })).toBeNull();
    await userEvent.click(retry);
    await waitFor(() =>
      expect(screen.getByTestId('share-control').getAttribute('data-audience')).toBe('people'),
    );
    expect((await within(dialog).findByTestId('share-general-access-menu')).textContent).toBe(
      'Only people with access',
    );
  });
});

describe('sharing from the dialog', () => {
  beforeAll(() => {
    installShellClients();
  });

  test('Escape after picking closes Share', async () => {
    await renderShare(ownerWithMembers());
    const dialog = await openDialog();
    await within(dialog).findByText('Sarah');
    const field = within(dialog).getByRole('combobox', { name: ADD_PEOPLE });
    await browserUser.type(field, 'dana');
    expect(screen.getByRole('listbox', { hidden: true })).toBeTruthy();
    await browserUser.click(await screen.findByRole('option', { name: /Dana Kim/ }));
    expect(within(dialog).getByRole('button', { name: 'Remove Dana Kim' })).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('listbox', { hidden: true })).toBeNull());

    await browserUser.keyboard('{Escape}');

    await waitFor(() => expect(screen.queryByTestId('share-dialog')).toBeNull());
    expect(accessWrites()).toHaveLength(0);
  });

  test('Escape while searching closes the Share list before the dialog', async () => {
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        workspaceRole: 'admin',
        members: [SARAH, DANA, MAYA],
        access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
      }),
    );
    const dialog = await openDialog();
    await within(dialog).findByText('Sarah');
    const field = within(dialog).getByRole('combobox', { name: ADD_PEOPLE });
    await browserUser.type(field, 'dana');
    await browserUser.click(await screen.findByRole('option', { name: /Dana Kim/ }));
    expect(within(dialog).getByRole('button', { name: 'Remove Dana Kim' })).toBeTruthy();
    await browserUser.type(field, 'maya');
    await screen.findByRole('option', { name: /Maya Chen/ });

    await browserUser.keyboard('{Escape}');

    await waitFor(() => expect(field.getAttribute('aria-expanded')).toBe('false'));
    await waitFor(() => expect(screen.queryByRole('listbox', { hidden: true })).toBeNull());
    expect(screen.getByTestId('share-dialog')).toBe(dialog);
    expect(within(dialog).getByRole('button', { name: 'Remove Dana Kim' })).toBeTruthy();

    await browserUser.keyboard('{Escape}');

    await waitFor(() => expect(screen.queryByTestId('share-dialog')).toBeNull());
    expect(accessWrites()).toHaveLength(0);
  });

  test('sharing with a workspace member adds them as a Viewer', async () => {
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        workspaceRole: 'admin',
        members: [SARAH, DANA],
        access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
      }),
    );
    const dialog = await openDialog();
    await within(dialog).findByText('Sarah');
    expect(within(dialog).getByTestId('share-send')).toHaveProperty('disabled', true);
    await userEvent.type(
      within(dialog).getByRole('combobox', { name: 'Add people by name or email' }),
      'dana',
    );
    await userEvent.click(await screen.findByRole('option', { name: /Dana Kim/ }));
    expect(within(dialog).getByText('From the brain')).toBeTruthy();
    await userEvent.click(within(dialog).getByTestId('share-send'));
    await waitFor(() => expect(titles('success')).toContain('Shared with Dana Kim'));
    expect(api.requests).toContain(`POST /v1/brains/${BRAIN_ID}/documents/${DOCUMENT_ID}/access`);
    expect(await within(dialog).findByText('Dana Kim')).toBeTruthy();
  });

  test('a sharer who is a plain workspace Member picks a colleague by name and shares directly', async () => {
    await renderShare(
      fakeShareApi({
        role: 'editor',
        audience: 'restricted',
        workspaceRole: 'member',
        members: [SARAH, DANA],
        access: [{ ...SARAH, role: 'editor', accessFrom: 'brain' }],
      }),
    );
    const dialog = await openDialog();
    await chooseDana(dialog);
    await userEvent.click(within(dialog).getByTestId('share-send'));
    await waitFor(() => expect(titles('success')).toContain('Shared with Dana Kim'));
    expect(accessWrites()).toHaveLength(1);
    expect(api.invitations).toEqual([]);
    expect(await within(dialog).findByText('Dana Kim')).toBeTruthy();
  });

  test('the hint under the field promises an email link, never an invite, to people typed by email', async () => {
    await renderShare(ownerWithMembers());
    const dialog = await openDialog();
    const field = within(dialog).getByRole('combobox', { name: ADD_PEOPLE });
    await chooseDana(dialog);
    expect(field).toHaveAccessibleDescription('They’ll be notified and can open it right away.');
    await userEvent.type(field, 'lee@northwind.com{Enter}');
    expect(field).toHaveAccessibleDescription(
      'People in your workspace can open it right away. We’ll email the others a link to this page.',
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Remove Dana Kim' }));
    expect(field).toHaveAccessibleDescription('We’ll email them a link to this page.');
  });

  test('Enter on a typed email adds it next to a person already chosen', async () => {
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        workspaceRole: 'admin',
        members: [SARAH, DANA],
        access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
      }),
    );
    const dialog = await openDialog();
    await within(dialog).findByText('Sarah');
    const field = within(dialog).getByRole('combobox', { name: 'Add people by name or email' });
    await userEvent.type(field, 'dana');
    await userEvent.click(await screen.findByRole('option', { name: /Dana Kim/ }));
    await userEvent.type(field, 'lee@northwind.com{Enter}');
    expect(within(dialog).getByRole('button', { name: 'Remove Dana Kim' })).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Remove lee@northwind.com' })).toBeTruthy();
    expect(api.requests.filter((request) => !request.startsWith('GET'))).toEqual([]);
  });

  test('a comma after a typed email adds it, and a pasted list adds one chip per address', async () => {
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
      }),
    );
    const dialog = await openDialog();
    await within(dialog).findByText('Sarah');
    const field = within(dialog).getByRole<HTMLInputElement>('combobox', { name: ADD_PEOPLE });

    await userEvent.type(field, 'lee@northwind.com,');
    expect(within(dialog).getByRole('button', { name: 'Remove lee@northwind.com' })).toBeTruthy();
    expect(field.value).toBe('');

    let pastedNatively = true;
    act(() => {
      pastedNatively = pasteText(
        field,
        'kai@northwind.com\nmo@northwind.com, KAI@northwind.com; not-an-email',
      );
    });
    expect(pastedNatively).toBe(false);

    expect(
      within(dialog).getAllByRole('button', { name: 'Remove kai@northwind.com' }),
    ).toHaveLength(1);
    expect(within(dialog).getByRole('button', { name: 'Remove mo@northwind.com' })).toBeTruthy();
    expect(field.value).toBe('not-an-email');
    expect(api.requests.filter((request) => !request.startsWith('GET'))).toEqual([]);
  });

  test('a comma or a pasted list stays as text when nothing can be added, and a repeated address is absorbed', async () => {
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
      }),
    );
    const dialog = await openDialog();
    await within(dialog).findByText('Sarah');
    const field = within(dialog).getByRole<HTMLInputElement>('combobox', { name: ADD_PEOPLE });

    await userEvent.type(field, 'zed,');
    expect(field.value).toBe('zed,');
    let pastedNatively = false;
    act(() => {
      pastedNatively = pasteText(field, `${SARAH.email}, yan`);
    });
    expect(pastedNatively).toBe(true);

    await userEvent.clear(field);
    await userEvent.type(field, 'lee@northwind.com,LEE@northwind.com,');
    expect(
      within(dialog).getAllByRole('button', { name: 'Remove lee@northwind.com' }),
    ).toHaveLength(1);
    expect(field.value).toBe('');
  });

  test('an Enter that confirms an IME composition does not share with the people chosen', async () => {
    await renderShare(ownerWithMembers());
    const dialog = await openDialog();
    await chooseDana(dialog);
    const field = within(dialog).getByRole('combobox', { name: ADD_PEOPLE });

    act(() => {
      field.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          isComposing: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });

    expect(within(dialog).getByTestId('share-send').getAttribute('aria-disabled')).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Remove Dana Kim' })).toBeTruthy();
    expect(api.requests.filter((request) => !request.startsWith('GET'))).toEqual([]);
  });

  test('sharing by email sends an invitation, and the invite shows by email', async () => {
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
      }),
    );
    const dialog = await openDialog();
    await within(dialog).findByText('Sarah');
    await userEvent.type(
      within(dialog).getByRole('combobox', { name: 'Add people by name or email' }),
      'lee@northwind.com{Enter}',
    );
    await userEvent.click(within(dialog).getByTestId('share-send'));
    await waitFor(() => expect(titles('success')).toContain('Invite sent to lee@northwind.com'));
    const row = await within(dialog).findByText('lee@northwind.com');
    expect(within(row.closest('div') as HTMLElement).getByText('Invited')).toBeTruthy();
    expect(api.invitations.map((invitation) => invitation.email)).toEqual(['lee@northwind.com']);
  });

  test('an unfamiliar invitation result completes the send once', async () => {
    const fake = fakeShareApi({
      role: 'owner',
      audience: 'restricted',
      access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
    });
    await renderShare({
      ...fake,
      fetch: async (input, init) => {
        const request = new Request(input, init);
        const response = await fake.fetch(input, init);
        return request.method === 'POST' && new URL(request.url).pathname.endsWith('/invitations')
          ? Response.json(
              { ...(await response.json()), kind: 'group', emailDelivery: 'off' },
              { status: 201 },
            )
          : response;
      },
    });
    const dialog = await openDialog();
    await within(dialog).findByText('Sarah');
    await userEvent.type(
      within(dialog).getByRole('combobox', { name: 'Add people by name or email' }),
      'lee@northwind.com{Enter}',
    );
    await userEvent.click(within(dialog).getByTestId('share-send'));
    await waitFor(() =>
      expect(titles('warning')).toContain(
        "Invitation created, but the email didn't send. Copy the link to share it.",
      ),
    );
    expect(titles('success')).toEqual([]);
    await userEvent.click(
      await within(dialog).findByRole('button', { name: 'Copy link for lee@northwind.com' }),
    );
    expect(clipboard.writes).toEqual(['https://example.com/invite']);
    expect(fake.invitations.map(({ email }) => email)).toEqual(['lee@northwind.com']);
    expect(within(dialog).getByTestId('share-send')).toHaveProperty('disabled', true);
  });

  async function inviteWithoutEmailDelivery() {
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
        invitationEmailDelivery: 'failed',
      }),
    );
    const dialog = await openDialog();
    await within(dialog).findByText('Sarah');
    await userEvent.type(
      within(dialog).getByRole('combobox', { name: 'Add people by name or email' }),
      'lee@northwind.com{Enter}',
    );
    await userEvent.click(within(dialog).getByTestId('share-send'));
    return dialog;
  }

  test('the invitation delivery warning follows the new language while Share is open', async () => {
    const dialog = await inviteWithoutEmailDelivery();
    const warning = await within(dialog).findByText(
      "Invitation created, but the email didn't send. Copy the link to share it.",
    );
    expect(warning).toBeVisible();

    switchToSpanish();

    expect(
      within(dialog).getByText(
        'Invitación creada, pero el correo electrónico no se envió. Copia el enlace para compartirla.',
      ),
    ).toBeVisible();
  });

  test('an email invitation whose email did not send says so and offers its link to copy, instead of saying it was sent', async () => {
    render(
      <I18nProvider i18n={i18n}>
        <BaseToaster />
      </I18nProvider>,
    );
    await inviteWithoutEmailDelivery();
    await waitFor(() =>
      expect(notices('warning')).toContainEqual(
        expect.objectContaining({
          title: "Invitation created, but the email didn't send. Copy the link to share it.",
          tone: 'warning',
          description: 'lee@northwind.com',
          actions: { main: expect.objectContaining({ label: 'Copy link' }) },
        }),
      ),
    );
    expect(notices('success')).toEqual([]);
    const notice = page.getByRole('region', { name: 'Notifications' });
    await notice.getByRole('button', { name: 'Copy link' }).click();
    await waitFor(() => expect(clipboard.writes).toEqual(['https://example.com/invite']));
  });

  test('with the dialog open, the keyboard reaches a not-emailed invitation in its Invited row and copies its link', async () => {
    const dialog = await inviteWithoutEmailDelivery();
    const copy = await within(dialog).findByRole('button', {
      name: 'Copy link for lee@northwind.com',
    });
    expect(
      within(dialog).getByText(
        "Invitation created, but the email didn't send. Copy the link to share it.",
      ),
    ).toBeTruthy();
    await tabTo(copy);
    await browserUser.keyboard('{Enter}');
    await waitFor(() => expect(clipboard.writes).toEqual(['https://example.com/invite']));
    expect(dialog.isConnected).toBe(true);
  });

  test('after a not-emailed invitation is cancelled, a new invitation to the same person whose email went offers no old link', async () => {
    let sends = 0;
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
        invitationEmailDelivery: () => {
          sends += 1;
          return sends > 1 ? 'sent' : 'failed';
        },
      }),
    );
    const dialog = await openDialog();
    await within(dialog).findByText('Sarah');
    const field = within(dialog).getByRole('combobox', { name: ADD_PEOPLE });
    await userEvent.type(field, 'lee@northwind.com{Enter}');
    await userEvent.click(within(dialog).getByTestId('share-send'));
    await within(dialog).findByRole('button', { name: 'Copy link for lee@northwind.com' });
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'lee@northwind.com: Viewer' }),
    );
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Cancel invitation' }));
    await confirmIn('Cancel the invitation for lee@northwind.com?', 'Cancel invitation');
    await waitFor(() => expect(within(dialog).queryByText('lee@northwind.com')).toBeNull());
    await userEvent.type(field, 'lee@northwind.com{Enter}');
    await userEvent.click(within(dialog).getByTestId('share-send'));
    await waitFor(() => expect(titles('success')).toContain('Invite sent to lee@northwind.com'));
    await within(dialog).findByRole('button', { name: 'lee@northwind.com: Viewer' });
    expect(
      within(dialog).queryByRole('button', { name: 'Copy link for lee@northwind.com' }),
    ).toBeNull();
    expect(
      within(dialog).queryByText(
        "Invitation created, but the email didn't send. Copy the link to share it.",
      ),
    ).toBeNull();
  });

  test('a batch counts only the invitations whose email went, and warns once for each that did not', async () => {
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
        invitationEmailDelivery: (email) => (email === 'lee@northwind.com' ? 'failed' : 'sent'),
      }),
    );
    const dialog = await openDialog();
    await within(dialog).findByText('Sarah');
    const field = within(dialog).getByRole('combobox', { name: 'Add people by name or email' });
    for (const email of ['ana@northwind.com', 'lee@northwind.com', 'kim@northwind.com'])
      await userEvent.type(field, `${email}{Enter}`);
    await userEvent.click(within(dialog).getByTestId('share-send'));
    await waitFor(() => expect(titles('success')).toContain('Invites sent to 2 people'));
    expect(notices('success')).toHaveLength(1);
    expect(notices('warning').map(({ description }) => description)).toEqual(['lee@northwind.com']);
    expect(api.invitations.map((invitation) => invitation.email).sort()).toEqual([
      'ana@northwind.com',
      'kim@northwind.com',
      'lee@northwind.com',
    ]);
  });

  test('a workspace member typed by email before the member list loads is shared with directly, with no invitation', async () => {
    const fake = ownerWithMembers();
    fake.failNextRead('directory', publicApiError(403, 'FORBIDDEN', 'Forbidden'));
    await renderShare(fake);
    const dialog = await openDialog();
    await within(dialog).findByText('Sarah');
    await userEvent.type(
      within(dialog).getByRole('combobox', { name: ADD_PEOPLE }),
      'Dana@Example.test{Enter}',
    );
    expect(within(dialog).getByRole('button', { name: 'Remove dana@example.test' })).toBeTruthy();
    await userEvent.click(within(dialog).getByTestId('share-send'));
    await waitFor(() => expect(titles('success')).toContain('Shared with Dana Kim'));
    expect(accessWrites()).toHaveLength(1);
    expect(api.requests).not.toContain(`POST /v1/workspaces/ws_inkeep/invitations`);
    expect(api.invitations).toEqual([]);
    expect(await within(dialog).findByText('Dana Kim')).toBeTruthy();
  });

  test('an email invite refused because the person is a member shares with them directly once a fresh member list finds them', async () => {
    const members = [SARAH];
    const fake = fakeShareApi({
      role: 'owner',
      audience: 'restricted',
      workspaceRole: 'admin',
      members,
      access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
    });
    await renderShare(fake);
    const dialog = await openDialog();
    await within(dialog).findByText('Sarah');
    const field = within(dialog).getByRole('combobox', { name: ADD_PEOPLE });
    await userEvent.type(field, 'dana@example.test');
    await screen.findByRole('option', { name: /dana@example\.test.*Guest/ });
    members.push(DANA);
    fake.refuseNextWrite(publicApiError(409, 'RECIPIENT_IS_MEMBER', 'Member'));
    await userEvent.type(field, '{Enter}');
    await userEvent.click(within(dialog).getByTestId('share-send'));
    await waitFor(() => expect(titles('success')).toContain('Shared with Dana Kim'));
    expect(accessWrites()).toHaveLength(1);
    expect(api.invitations).toEqual([]);
    expect(within(dialog).queryByRole('alert')?.textContent ?? '').toBe('');
    expect(await within(dialog).findByText('Dana Kim')).toBeTruthy();
  });

  test('an email invite refused because the person is already a guest of the workspace shares with them directly', async () => {
    const fake = ownerWithMembers();
    await renderShare(fake);
    const dialog = await openDialog();
    await within(dialog).findByText('Sarah');
    fake.refuseNextWrite(
      publicApiError(409, 'RECIPIENT_IS_GUEST', 'Guest', {
        userId: MAYA.userId,
      }),
    );
    await userEvent.type(
      within(dialog).getByRole('combobox', { name: ADD_PEOPLE }),
      'maya@example.test{Enter}',
    );
    await userEvent.click(within(dialog).getByTestId('share-send'));
    await waitFor(() => expect(titles('success')).toContain('Shared with maya@example.test'));
    expect(accessWrites()).toHaveLength(1);
    expect(api.invitations).toEqual([]);
    expect(within(dialog).queryByRole('alert')?.textContent ?? '').toBe('');
    expect(await within(dialog).findByText('Maya Chen')).toBeTruthy();
  });

  test('sharing with a member and inviting a new address at once says who was shared with and who was invited', async () => {
    await renderShare(ownerWithMembers());
    const dialog = await openDialog();
    await chooseDana(dialog);
    await userEvent.type(
      within(dialog).getByRole('combobox', { name: ADD_PEOPLE }),
      'lee@northwind.com{Enter}',
    );
    await userEvent.click(within(dialog).getByTestId('share-send'));
    await waitFor(() =>
      expect(titles('success')).toContain('Shared with 1 person and invited 1 other'),
    );
    expect(accessWrites()).toHaveLength(1);
    expect(api.invitations.map((invitation) => invitation.email)).toEqual(['lee@northwind.com']);
  });

  test('a guest typed by email is still invited when the member list cannot be read at send time', async () => {
    const fake = ownerWithMembers();
    fake.failNextRead('directory', publicApiError(403, 'FORBIDDEN', 'Forbidden'), 10);
    await renderShare(fake);
    const dialog = await openDialog();
    await within(dialog).findByText('Sarah');
    await userEvent.type(
      within(dialog).getByRole('combobox', { name: ADD_PEOPLE }),
      'lee@northwind.com{Enter}',
    );
    await userEvent.click(within(dialog).getByTestId('share-send'));
    await waitFor(() => expect(titles('success')).toContain('Invite sent to lee@northwind.com'));
    expect(api.invitations.map((invitation) => invitation.email)).toEqual(['lee@northwind.com']);
    expect(accessWrites()).toEqual([]);
  });

  test('an email invite refused because the person is a member, whom no member list finds, says they cannot be invited by email', async () => {
    const fake = fakeShareApi({
      role: 'owner',
      audience: 'restricted',
      access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
    });
    await renderShare(fake);
    const dialog = await openDialog();
    await within(dialog).findByText('Sarah');
    fake.refuseNextWrite(publicApiError(409, 'RECIPIENT_IS_MEMBER', 'Member'));
    await userEvent.type(
      within(dialog).getByRole('combobox', { name: ADD_PEOPLE }),
      'dana@example.test{Enter}',
    );
    await userEvent.click(within(dialog).getByTestId('share-send'));
    await waitFor(() =>
      expect(within(dialog).getByRole('alert').textContent).toBe(
        "This person is already a member of this workspace and can't be invited by email. Try again once the member list loads.",
      ),
    );
    expect(within(dialog).getByText('dana@example.test')).toBeTruthy();
    expect(notices('success')).toEqual([]);
    expect(accessWrites()).toEqual([]);
  });

  test('adding a viewer succeeds once when general access changed elsewhere', async () => {
    const fake = ownerWithMembers();
    await renderShare(fake);
    const dialog = await openDialog();
    await chooseDana(dialog);
    fake.changeGeneralAccessElsewhere();
    await userEvent.click(within(dialog).getByTestId('share-send'));
    await waitFor(() => expect(titles('success')).toContain('Shared with Dana Kim'));
    expect(await within(dialog).findByText('Dana Kim')).toBeTruthy();
    expect(accessWrites()).toHaveLength(1);
  });

  test('a workspace response to a document invitation does not confirm the share or offer a link', async () => {
    const fake = ownerWithMembers();
    await renderShare(fake);
    const dialog = await openDialog();
    await within(dialog).findByText('Sarah');
    fake.refuseNextWrite(Response.json({ kind: 'workspace' }, { status: 201 }));
    await userEvent.type(
      within(dialog).getByRole('combobox', { name: ADD_PEOPLE }),
      'lee@northwind.com{Enter}',
    );
    await userEvent.click(within(dialog).getByTestId('share-send'));
    await waitFor(() =>
      expect(within(dialog).getByRole('alert')).toHaveTextContent(UNCONFIRMED_CHANGE),
    );
    expect(notices('success')).toEqual([]);
    expect(
      within(dialog).queryByRole('button', { name: 'Copy link for lee@northwind.com' }),
    ).toBeNull();
  });

  test('Add people reports an unconfirmed change when the access read fails after acceptance', async () => {
    const { server, statuses } = failAccessAfterWrite(ownerWithMembers(), `POST ${ACCESS_PATH}`);
    await renderShare(server);
    const dialog = await openDialog();
    await chooseDana(dialog);
    await userEvent.click(within(dialog).getByTestId('share-send'));
    await waitForShareFeedback();
    expect(statuses).toEqual([200, 503, 503]);
    expect(notices('success')).toEqual([]);
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(UNCONFIRMED_CHANGE);
  });

  test('a share that breaks a sharing rule says so and is not sent twice', async () => {
    const fake = ownerWithMembers();
    await renderShare(fake);
    const dialog = await openDialog();
    await chooseDana(dialog);
    fake.refuseNextWrite(sharingConflict());
    await userEvent.click(within(dialog).getByTestId('share-send'));
    await waitFor(() =>
      expect(within(dialog).getByRole('alert').textContent).toBe('Could not make this change.'),
    );
    expect(accessWrites()).toHaveLength(1);
  });

  test.for([
    { names: 'the brain', ids: { brainId: crypto.randomUUID() } },
    { names: 'nothing', ids: null },
  ])(
    'a share a blocked brain access stops says so when the refusal names $names, and is not sent twice',
    async ({ ids }) => {
      const fake = ownerWithMembers();
      await renderShare(fake);
      const dialog = await openDialog();
      await chooseDana(dialog);
      fake.refuseNextWrite(brainAccessBlocked(ids));
      await userEvent.click(within(dialog).getByTestId('share-send'));
      await waitFor(() =>
        expect(within(dialog).getByRole('alert').textContent).toBe(
          "Access to this page can't change until we fix a problem with its brain.",
        ),
      );
      expect(accessWrites()).toHaveLength(1);
    },
  );

  test('a share refused because the app is outdated asks for a reload', async () => {
    const fake = ownerWithMembers();
    await renderShare(fake);
    const dialog = await openDialog();
    await chooseDana(dialog);
    fake.refuseNextWrite(clientOutdated());
    await userEvent.click(within(dialog).getByTestId('share-send'));
    await waitFor(() =>
      expect(within(dialog).getByRole('alert').textContent).toBe(
        'Reload the page to keep working with this brain.',
      ),
    );
    expect(accessWrites()).toHaveLength(1);
  });

  test.each([
    { status: 403, code: 'FORBIDDEN', copy: 'You can no longer share this page.' },
    { status: 400, code: 'BAD_REQUEST', copy: "Couldn't share this page. Try again." },
  ])(
    'a share refused with $status explains the failure and never repeats the write',
    async ({ status, code, copy }) => {
      const fake = ownerWithMembers();
      await renderShare(fake);
      const dialog = await openDialog();
      await chooseDana(dialog);
      fake.refuseNextWrite(publicApiError(status, code, 'Share refused'));
      await userEvent.click(within(dialog).getByTestId('share-send'));
      await waitFor(() => expect(within(dialog).getByRole('alert').textContent).toBe(copy));
      expect(accessWrites()).toHaveLength(1);
      expect(notices('success')).toEqual([]);
    },
  );

  test('a share refused because the workspace is read-only says so instead of saying sharing was taken away', async () => {
    const fake = ownerWithMembers();
    await renderShare(fake);
    const dialog = await openDialog();
    await chooseDana(dialog);
    fake.refuseNextWrite(
      publicApiError(
        409,
        'WORKSPACE_READ_ONLY',
        "This file's workspace is read-only until a workspace owner subscribes in Billing.",
        { reasons: ['workspace_read_only'] },
      ),
    );
    await userEvent.click(within(dialog).getByTestId('share-send'));
    await waitFor(() =>
      expect(within(dialog).getByRole('alert').textContent).toBe(
        'This workspace is read-only until a workspace owner subscribes.',
      ),
    );
    expect(accessWrites()).toHaveLength(1);
  });

  test.each([
    {
      case: 'the role and the read-only workspace, the role first',
      reasons: ['insufficient_role', 'workspace_read_only'],
      copy: 'You can no longer share this page.',
    },
    {
      case: 'only the role',
      reasons: ['insufficient_role'],
      copy: 'You can no longer share this page.',
    },
  ])('a share refused for $case says so from its reasons', async ({ reasons, copy }) => {
    const fake = ownerWithMembers();
    await renderShare(fake);
    const dialog = await openDialog();
    await chooseDana(dialog);
    fake.refuseNextWrite(
      publicApiError(
        403,
        'INSUFFICIENT_ROLE',
        'You do not have permission to manage this document access.',
        { reasons },
      ),
    );
    await userEvent.click(within(dialog).getByTestId('share-send'));
    await waitFor(() => expect(within(dialog).getByRole('alert').textContent).toBe(copy));
  });

  test('an expired access list does not block sharing, but a failed confirming read leaves the change unconfirmed', async () => {
    const fake = ownerWithMembers();
    await renderShare(fake);
    const dialog = await openDialog();
    await chooseDana(dialog);
    const later = Date.now() + 60_000;
    vi.spyOn(Date, 'now').mockReturnValue(later);
    fake.failNextRead('access', publicApiError(500, 'INTERNAL_SERVER_ERROR', 'Boom'));
    await userEvent.click(within(dialog).getByTestId('share-send'));
    await waitFor(() =>
      expect(within(dialog).getByRole('alert').textContent).toBe(UNCONFIRMED_CHANGE),
    );
    expect(accessWrites()).toHaveLength(1);
    expect(fake.access.some((entry) => entry.userId === DANA.userId)).toBe(true);
    expect(notices('success')).toEqual([]);
  });

  test('a pending invitee typed in the field shows as invited and cannot be picked', async () => {
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
        invitations: [{ invitationId: 'inv_lee', email: 'lee@northwind.com' }],
      }),
    );
    const dialog = await openDialog();
    await within(dialog).findByText('Sarah');
    await userEvent.type(
      within(dialog).getByRole('combobox', { name: ADD_PEOPLE }),
      'lee@northwind.com',
    );
    const option = await screen.findByRole('option', { name: /lee@northwind\.com/ });
    expect(within(option).getByText('Invited')).toBeTruthy();
    expect(within(option).queryByText('Has access')).toBeNull();
    expect(option.getAttribute('aria-disabled')).toBe('true');
  });

  test('after an invite is sent, focus returns to the add-people field', async () => {
    await renderShare(ownerWithMembers());
    const dialog = await openDialog();
    await chooseDana(dialog);
    await userEvent.click(within(dialog).getByTestId('share-send'));
    await waitFor(() => expect(titles('success')).toContain('Shared with Dana Kim'));
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(dialog).getByRole('combobox', { name: ADD_PEOPLE }),
      ),
    );
  });

  const LIMIT_RETRY_AT = '2026-10-31T09:00:00.000Z';
  const limitRetryTime = () =>
    new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' }).format(
      new Date(LIMIT_RETRY_AT),
    );

  test.each([
    { limit: 'inviter', maximum: 50 },
    { limit: 'guest_lookups', maximum: 100 },
  ])(
    'an invite refused at the $limit limit keeps the person in the field and says a sharing limit was reached',
    async ({ limit, maximum }) => {
      const fake = fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
      });
      await renderShare(fake);
      const dialog = await openDialog();
      await within(dialog).findByText('Sarah');
      fake.refuseNextWrite(
        publicApiError(409, 'INVITATION_LIMIT', 'Limit', {
          limit,
          maximum,
          retryAt: LIMIT_RETRY_AT,
        }),
      );
      await userEvent.type(
        within(dialog).getByRole('combobox', { name: 'Add people by name or email' }),
        'lee@northwind.com{Enter}',
      );
      await userEvent.click(within(dialog).getByTestId('share-send'));
      await waitFor(() =>
        expect(within(dialog).getByRole('alert').textContent).toBe(
          `Not shared: you reached a sharing limit. Try again after ${limitRetryTime()}.`,
        ),
      );
      expect(within(dialog).getByText('lee@northwind.com')).toBeTruthy();
      expect(notices('success')).toEqual([]);
    },
  );

  test.for([
    { description: 'a replacement access read', replacements: 1 },
    { description: 'successive replacement access reads', replacements: 2 },
  ])('Add people waits for $description', async ({ replacements }, { signal }) => {
    const fake = ownerWithMembers();
    const reads = Array.from({ length: replacements + 1 }, () =>
      Promise.withResolvers<AbortSignal | null>(),
    );
    const releaseRead = Promise.withResolvers<void>();
    const releaseAll = () => {
      releaseRead.resolve();
      for (const read of reads) read.resolve(null);
    };
    signal.addEventListener('abort', releaseAll, { once: true });
    onTestFinished(releaseAll);
    let accepted = false;
    let readsAfterWrite = 0;
    await renderShare({
      ...fake,
      fetch: async (input, init) => {
        const request = input instanceof Request ? input : new Request(String(input), init);
        const pathname = new URL(request.url).pathname;
        if (accepted && request.method === 'GET' && pathname === `${BRAIN_PATH}${ACCESS_PATH}`) {
          reads[readsAfterWrite]?.resolve(request.signal);
          readsAfterWrite += 1;
          await releaseRead.promise;
        }
        const response = await fake.fetch(request);
        if (request.method === 'POST' && pathname === `${BRAIN_PATH}${ACCESS_PATH}`)
          accepted = response.status === 200;
        return response;
      },
    });
    const dialog = await openDialog();
    await chooseDana(dialog);
    try {
      await userEvent.click(within(dialog).getByTestId('share-send'));
      for (let replaced = 0; replaced < replacements; replaced += 1) {
        const cancelled = await reads[replaced].promise;
        signal.throwIfAborted();
        await act(async () => {
          refreshReads(queryClient, [resourceFamilyKey(documentAccess)]);
          await reads[replaced + 1].promise;
        });
        expect(cancelled?.aborted).toBe(true);
        expect(notices('success')).toEqual([]);
        expect(notices('error')).toEqual([]);
      }
    } finally {
      releaseAll();
    }
    await waitForShareFeedback();
    expect(titles('success')).toEqual(['Shared with Dana Kim']);
    expect(notices('error')).toEqual([]);
    expect(await within(dialog).findByRole('button', { name: 'Dana Kim: Viewer' })).toBeTruthy();
  });

  test('Add people confirms while another page access read is pending', async ({ signal }) => {
    const fake = ownerWithMembers();
    const originalRead = Promise.withResolvers<AbortSignal | null>();
    const otherPageLoaded = Promise.withResolvers<void>();
    const otherPageRefreshing = Promise.withResolvers<void>();
    const letReadFinish = Promise.withResolvers<void>();
    const letOtherPageFinish = Promise.withResolvers<void>();
    const releaseAll = () => {
      originalRead.resolve(null);
      otherPageLoaded.resolve();
      otherPageRefreshing.resolve();
      letReadFinish.resolve();
      letOtherPageFinish.resolve();
    };
    signal.addEventListener('abort', releaseAll, { once: true });
    onTestFinished(releaseAll);
    let accepted = false;
    let inRefresh = false;
    let readsAfterWrite = 0;
    await renderShare(
      {
        ...fake,
        fetch: async (input, init) => {
          const request = input instanceof Request ? input : new Request(String(input), init);
          const pathname = new URL(request.url).pathname;
          const otherPagePath = `${BRAIN_PATH}${ACCESS_PATH.replace(DOCUMENT_ID, OTHER_DOCUMENT_ID)}`;
          if (request.method === 'GET' && pathname === otherPagePath) {
            if (inRefresh) {
              otherPageRefreshing.resolve();
              await letOtherPageFinish.promise;
            }
            const response = await fake.fetch(
              new Request(request.url.replace(OTHER_DOCUMENT_ID, DOCUMENT_ID), request),
            );
            otherPageLoaded.resolve();
            return response;
          }
          if (accepted && request.method === 'GET' && pathname === `${BRAIN_PATH}${ACCESS_PATH}`) {
            readsAfterWrite += 1;
            if (readsAfterWrite === 1) originalRead.resolve(request.signal);
            await letReadFinish.promise;
          }
          const response = await fake.fetch(request);
          if (request.method === 'POST' && pathname === `${BRAIN_PATH}${ACCESS_PATH}`)
            accepted = response.status === 200;
          return response;
        },
      },
      { alongside: { kind: 'doc', name: 'another-page', documentId: OTHER_DOCUMENT_ID } },
    );
    await otherPageLoaded.promise;
    signal.throwIfAborted();
    await waitFor(() => expect(screen.getAllByTestId('share-control')).toHaveLength(2));
    await userEvent.click(screen.getAllByTestId('share-control')[0]);
    const dialog = await screen.findByTestId('share-dialog');
    await chooseDana(dialog);
    try {
      await userEvent.click(within(dialog).getByTestId('share-send'));
      const cancelled = await originalRead.promise;
      signal.throwIfAborted();
      inRefresh = true;
      await act(async () => {
        refreshReads(queryClient, [resourceFamilyKey(documentAccess)]);
        await otherPageRefreshing.promise;
      });
      expect(cancelled?.aborted).toBe(true);
      letReadFinish.resolve();
      expect(await within(dialog).findByRole('button', { name: 'Dana Kim: Viewer' })).toBeTruthy();
      await waitForShareFeedback();
      expect(titles('success')).toEqual(['Shared with Dana Kim']);
      expect(notices('error')).toEqual([]);
    } finally {
      releaseAll();
    }
  });

  test('Add people confirms a share sent from a page left before it was accepted', async ({
    signal,
  }) => {
    expect(await sendFromPageLeft(signal, 'answers')).toEqual([200]);
    expect(titles('success')).toEqual(['Shared with Dana Kim']);
    expect(notices('error')).toEqual([]);
  });

  test('Add people confirms a share sent from a page that left share mode before it was accepted', async ({
    signal,
  }) => {
    expect(await sendFromPageLeft(signal, 'answers', 'share mode')).toEqual([200]);
    expect(titles('success')).toEqual(['Shared with Dana Kim']);
    expect(notices('error')).toEqual([]);
  });

  test('Add people confirms a share whose confirming read stopped when the page was left', async ({
    signal,
  }) => {
    expect(
      await sendFromPageLeft(signal, 'answers', 'for another page', 'during the confirming read'),
    ).toEqual([200]);
    expect(titles('success')).toEqual(['Shared with Dana Kim']);
    expect(notices('error')).toEqual([]);
  });

  test('Add people reports an unconfirmed change when a page left before acceptance cannot be read', async ({
    signal,
  }) => {
    expect(await sendFromPageLeft(signal, 'fails')).toEqual([503, 503]);
    expect(notices('success')).toEqual([]);
    expect(notices('error')).toHaveLength(1);
    expect(titles('error')).toEqual([UNCONFIRMED_CHANGE]);
    expect(published.mock.calls[0]?.[1]).toBe(false);
  });

  test('Add people keeps an invitation refusal alongside an unconfirmed direct change', async () => {
    const fault = failAccessAfterWrite(ownerWithMembers(), `POST ${ACCESS_PATH}`, 4);
    const invitation = Promise.withResolvers<void>();
    const invitationStatuses: number[] = [];
    await renderShare({
      ...fault.server,
      fetch: async (input, init) => {
        const request = input instanceof Request ? input : new Request(String(input), init);
        if (
          request.method !== 'POST' ||
          new URL(request.url).pathname !== '/v1/workspaces/ws_inkeep/invitations'
        )
          return fault.server.fetch(request);
        await invitation.promise;
        const response = publicApiError(409, 'INVITATION_LIMIT', 'Limit', {
          limit: 'inviter',
          maximum: 50,
          retryAt: LIMIT_RETRY_AT,
        });
        invitationStatuses.push(response.status);
        return response;
      },
    });
    const dialog = await openDialog();
    await chooseDana(dialog);
    await userEvent.type(
      within(dialog).getByRole('combobox', { name: ADD_PEOPLE }),
      'lee@northwind.com{Enter}',
    );
    try {
      await userEvent.click(within(dialog).getByTestId('share-send'));
      await within(dialog).findByText('Could not load who has access.', {}, { timeout: 10_000 });
      expect(fault.statuses).toEqual([200, 503, 503]);
    } finally {
      invitation.resolve();
    }
    await waitForShareFeedback();
    expect(invitationStatuses).toEqual([409]);
    expect(fault.statuses).toEqual([200, 503, 503, 503, 503]);
    const message = `Not shared: you reached a sharing limit. Try again after ${limitRetryTime()}. ${UNCONFIRMED_CHANGE}`;
    expect(within(dialog).getByRole('alert').textContent).toBe(message);
    expect(notices('success')).toEqual([]);
    expect(notices('error')).toHaveLength(1);
    expect(titles('error')).toEqual([message]);
    expect(published.mock.calls[0]?.[1]).toBe(true);
  });

  test.for(['sent', 'failed', 'off', 'queued'] as const)(
    'Add people preserves an invitation with emailDelivery=%s when the access read fails',
    async (invitationEmailDelivery) => {
      const fault = failAccessAfterWrite(
        fakeShareApi({
          role: 'owner',
          audience: 'restricted',
          access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
          invitationEmailDelivery,
        }),
        'POST /v1/workspaces/ws_inkeep/invitations',
      );
      await renderShare(fault.server);
      const dialog = await openDialog();
      await within(dialog).findByText('Sarah');
      await userEvent.type(
        within(dialog).getByRole('combobox', { name: ADD_PEOPLE }),
        'lee@northwind.com{Enter}',
      );
      await userEvent.click(within(dialog).getByTestId('share-send'));
      await fault.accessReads;
      if (invitationEmailDelivery === 'sent') {
        await waitFor(() =>
          expect(titles('success')).toEqual(['Invite sent to lee@northwind.com']),
        );
      } else {
        await waitFor(() =>
          expect(notices('warning')).toContainEqual(
            expect.objectContaining({
              title:
                invitationEmailDelivery === 'queued'
                  ? "Invitation created, but OpenKnowledge couldn't confirm the email sent. Copy the link to share it."
                  : "Invitation created, but the email didn't send. Copy the link to share it.",
              tone: 'warning',
              description: 'lee@northwind.com',
              actions: { main: expect.objectContaining({ label: 'Copy link' }) },
            }),
          ),
        );
        expect(
          within(dialog).getByRole('button', { name: 'Copy link for lee@northwind.com' }),
        ).toBeTruthy();
        expect(notices('success')).toEqual([]);
      }
      expect(fault.statuses).toEqual([201, 503, 503]);
      expect(notices('error')).toEqual([]);
    },
  );

  test('Cancel invitation confirms the cancellation when the access read fails', async () => {
    const fault = failAccessAfterWrite(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
        invitations: [{ invitationId: 'inv_lee', email: 'lee@northwind.com' }],
      }),
      'DELETE /v1/workspaces/ws_inkeep/invitations/inv_lee',
    );
    await renderShare(fault.server);
    const dialog = await openDialog();
    await userEvent.click(
      await within(dialog).findByRole('button', {
        name: 'lee@northwind.com: Viewer',
      }),
    );
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Cancel invitation' }));
    const confirmation = await screen.findByRole('dialog', {
      name: 'Cancel the invitation for lee@northwind.com?',
    });
    await userEvent.click(within(confirmation).getByRole('button', { name: 'Cancel invitation' }));
    await fault.accessReads;
    await waitFor(() =>
      expect(
        screen.queryByRole('dialog', { name: 'Cancel the invitation for lee@northwind.com?' }),
      ).toBeNull(),
    );
    expect(fault.statuses).toEqual([200, 503, 503]);
    expect(titles('success')).toEqual(['Invitation for lee@northwind.com canceled']);
    expect(notices('error')).toEqual([]);
    expect(within(dialog).queryByRole('button', { name: 'lee@northwind.com: Viewer' })).toBeNull();
  });
});

describe('a long list of people with access', () => {
  beforeAll(() => {
    installShellClients();
  });

  const owner = { ...SARAH, role: 'owner' as const, accessFrom: 'brain' as const };
  const guests = ['Ana', 'Ben', 'Cy', 'Di', 'Ed'].map((name) => ({
    userId: `usr_${name.toLowerCase()}`,
    name,
    email: `${name.toLowerCase()}@acme.co`,
    kind: 'guest' as const,
    role: 'viewer' as const,
    accessFrom: 'document' as const,
  }));

  test('a list that changes while its pages are read is read again from the start', async () => {
    const fake = fakeShareApi({
      role: 'owner',
      audience: 'restricted',
      access: [owner, ...guests],
      accessPageSize: 2,
    });
    fake.staleNextAccessCursor();
    await renderShare(fake);
    const dialog = await openDialog();
    expect(await within(dialog).findByRole('button', { name: /See all 6/ })).toBeTruthy();
    expect(within(dialog).queryByText('Could not load who has access.')).toBeNull();
  });

  test('a refusal during See all is announced in the tray and stays with the recipient on Back', async () => {
    const fake = fakeShareApi({
      role: 'owner',
      audience: 'restricted',
      access: [owner, ...guests],
    });
    render(
      <I18nProvider i18n={i18n}>
        <BaseToaster />
      </I18nProvider>,
    );
    await renderShare(fake);
    const dialog = await openDialog();
    const seeAll = await within(dialog).findByRole('button', { name: /See all 6/ });
    const address = 'lee@northwind.com';
    await userEvent.type(
      within(dialog).getByRole('combobox', { name: ADD_PEOPLE }),
      `${address}{Enter}`,
    );
    const release = fake.holdNextWrite();
    onTestFinished(release);
    fake.refuseNextWrite(
      publicApiError(409, 'INVITATION_LIMIT', 'Limit', {
        limit: 'inviter',
        maximum: 50,
        retryAt: '2026-10-31T09:00:00.000Z',
      }),
    );
    await userEvent.click(within(dialog).getByTestId('share-send'));
    await userEvent.click(seeAll);
    const back = await within(dialog).findByRole('button', { name: 'Back' });
    expect(within(dialog).queryByRole('combobox', { name: ADD_PEOPLE })).toBeNull();
    release();
    const notice = page
      .getByRole('region', { name: 'Notifications' })
      .getByRole('dialog', { name: /Not shared: you reached a sharing limit/ });
    await expect.element(notice).toBeInTheDocument();
    const refusal = notice.getByRole('heading').element().textContent;
    expect(refusal).toContain('Try again after');
    await userEvent.click(back);
    const field = await within(dialog).findByRole('combobox', { name: ADD_PEOPLE });
    expect(within(dialog).getByText(address)).toBeTruthy();
    expect(field).toHaveAccessibleDescription(refusal);
    expect(within(dialog).queryByRole('alert')?.textContent).not.toBe(refusal);
  });

  test('a not-emailed invitation that only See all lists offers its link to copy there', async () => {
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        access: [owner, ...guests],
        invitationEmailDelivery: 'failed',
      }),
    );
    const dialog = await openDialog();
    await within(dialog).findByText('Ana');
    await userEvent.type(
      within(dialog).getByRole('combobox', { name: ADD_PEOPLE }),
      'lee@northwind.com{Enter}',
    );
    await userEvent.click(within(dialog).getByTestId('share-send'));
    const seeAll = await within(dialog).findByRole('button', { name: /See all 7/ });
    expect(
      within(dialog).queryByRole('button', { name: 'Copy link for lee@northwind.com' }),
    ).toBeNull();
    await userEvent.click(seeAll);
    const copy = await within(dialog).findByRole('button', {
      name: 'Copy link for lee@northwind.com',
    });
    await tabTo(copy);
    await browserUser.keyboard('{Enter}');
    await waitFor(() => expect(clipboard.writes).toEqual(['https://example.com/invite']));
  });

  test('See all keeps the rows and offers a retry when a refresh fails', async () => {
    const fake = fakeShareApi({
      role: 'owner',
      audience: 'restricted',
      access: [owner, ...guests],
    });
    await renderShare(fake);
    const dialog = await openDialog();
    await userEvent.click(await within(dialog).findByRole('button', { name: /See all 6/ }));
    fake.failNextRead('access', publicApiError(500, 'INTERNAL_SERVER_ERROR', 'Boom'));
    await queryClient.refetchQueries({ type: 'active' });
    expect(await within(dialog).findByText('Could not load who has access.')).toBeTruthy();
    expect(within(dialog).getByText('Ana')).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Try again' })).toBeTruthy();
  });

  test('after Back to a short list, a later See all does not take focus from the field', async () => {
    const fake = fakeShareApi({
      role: 'owner',
      audience: 'restricted',
      workspaceRole: 'admin',
      members: [SARAH, DANA],
      access: [owner, ...guests],
    });
    await renderShare(fake);
    const dialog = await openDialog();
    await userEvent.click(await within(dialog).findByRole('button', { name: /See all 6/ }));
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Ana: Viewer' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Remove' }));
    await confirmIn("Remove Ana's access to this page?", 'Remove access');
    await waitFor(() => expect(within(dialog).queryByText('Ana')).toBeNull());
    await userEvent.click(within(dialog).getByRole('button', { name: 'Back' }));
    const field = await within(dialog).findByRole('combobox', { name: ADD_PEOPLE });
    await waitFor(() => expect(document.activeElement).toBe(field));
    await userEvent.type(field, 'dana');
    await userEvent.click(await screen.findByRole('option', { name: /Dana Kim/ }));
    await userEvent.click(within(dialog).getByTestId('share-send'));
    await within(dialog).findByRole('button', { name: /See all 6/ });
    await waitFor(() => expect(titles('success')).toContain('Shared with Dana Kim'));
    expect(document.activeElement).toBe(field);
  });
});

describe('managing people who were added', () => {
  beforeAll(() => {
    installShellClients();
  });

  const owner = { ...SARAH, role: 'owner' as const, accessFrom: 'brain' as const };
  const guest = { ...JAMIE, role: 'viewer' as const, accessFrom: 'document' as const };

  function withSixPeople() {
    const added = [MAYA, DANA, JAMIE].map((person) => ({
      ...person,
      role: 'viewer' as const,
      accessFrom: 'document' as const,
    }));
    return fakeShareApi({
      role: 'owner',
      audience: 'restricted',
      access: [owner, ...added],
      invitations: [
        { invitationId: 'inv_a', email: 'a@northwind.com' },
        { invitationId: 'inv_b', email: 'b@northwind.com' },
      ],
    });
  }

  async function withUnfamiliarGrant(fake: ReturnType<typeof fakeShareApi>) {
    await renderShare({
      ...fake,
      fetch: async (input, init) => {
        const response = await fake.fetch(input, init);
        if (!new URL(new Request(input, init).url).pathname.endsWith('/access')) return response;
        const page = await response.json();
        return Response.json({
          ...page,
          items: [...page.items, { kind: 'group', user: { name: 'Design team' } }],
        });
      },
    });
    const dialog = await openDialog();
    expect(
      await within(dialog).findByText('Reload the page to see all sharing details.'),
    ).toBeVisible();
    return dialog;
  }

  test('an unfamiliar grant prevents a private link claim without adding a person menu', async () => {
    const dialog = await withUnfamiliarGrant(
      fakeShareApi({ role: 'owner', audience: 'restricted', access: [owner] }),
    );
    expect(within(dialog).queryByText('Only you can open this link')).toBeNull();
    expect(within(dialog).getByText('Sarah')).toBeVisible();
    expect(within(dialog).queryByRole('button', { name: /Design team/ })).toBeNull();
  });

  test('an unfamiliar grant might still give a guest access after removing a direct share', async () => {
    const dialog = await withUnfamiliarGrant(
      fakeShareApi({ role: 'owner', audience: 'restricted', access: [owner, guest] }),
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Jamie: Viewer' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Remove' }));
    const confirmation = await screen.findByRole('dialog', {
      name: "Remove Jamie's access to this page?",
    });
    expect(confirmation).toHaveAccessibleDescription(
      "Jamie may still be able to open this page through access this version of OpenKnowledge doesn't recognize.",
    );
    await userEvent.click(within(confirmation).getByRole('button', { name: 'Remove access' }));
    await waitFor(() =>
      expect(titles('success')).toContain(
        "Removed Jamie's direct access. They may still be able to open this page.",
      ),
    );
  });

  test('an unfamiliar grant stays visible in See all', async () => {
    const dialog = await withUnfamiliarGrant(withSixPeople());
    await userEvent.click(within(dialog).getByRole('button', { name: /See all/ }));
    await within(dialog).findByRole('textbox', { name: 'Search people' });
    expect(within(dialog).getByText('Reload the page to see all sharing details.')).toBeVisible();
  });

  test('picking Viewer for an added person sends nothing', async () => {
    await renderShare(
      fakeShareApi({ role: 'owner', audience: 'restricted', access: [owner, guest] }),
    );
    const dialog = await openDialog();
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Jamie: Viewer' }));
    await userEvent.click(await screen.findByRole('menuitemradio', { name: 'Viewer' }));
    expect(api.requests.filter((request) => !request.startsWith('GET'))).toEqual([]);
  });

  test('a person and an invitation whose role this version does not know each get a named menu that offers only removal', async () => {
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        access: [owner, { ...guest, directRole: 'commenter' }],
        invitations: [{ invitationId: 'inv_a', email: 'a@northwind.com', role: 'commenter' }],
      }),
    );
    const dialog = await openDialog();
    async function menuOf(trigger: string, menuName: string) {
      await userEvent.click(await within(dialog).findByRole('button', { name: trigger }));
      const menu = await screen.findByRole('menu', { name: menuName });
      const items = [...menu.querySelectorAll('[role="menuitem"], [role="menuitemradio"]')].map(
        (item) => [item.getAttribute('role'), item.textContent],
      );
      await userEvent.keyboard('{Escape}');
      await waitFor(() => expect(screen.queryByRole('menu', { name: menuName })).toBeNull());
      return items;
    }

    expect({
      person: await menuOf('Actions for Jamie', 'Jamie'),
      invitation: await menuOf('Actions for a@northwind.com', 'a@northwind.com'),
    }).toEqual({
      person: [['menuitem', 'Remove']],
      invitation: [['menuitem', 'Cancel invitation']],
    });
  });

  test('removing a direct share from a person whose other access this version does not recognize says they may keep access', async () => {
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        access: [
          owner,
          { ...DANA, role: 'editor', accessFrom: 'service', direct: true },
          { ...JAMIE, role: 'viewer', accessFrom: 'service', direct: true },
        ],
      }),
    );
    const dialog = await openDialog();
    expect(await within(dialog).findByRole('button', { name: 'Jamie: Viewer' })).toBeTruthy();
    await userEvent.click(
      await within(dialog).findByRole('button', { name: 'Actions for Dana Kim' }),
    );
    await userEvent.click(
      await within(await screen.findByRole('menu', { name: 'Dana Kim' })).findByRole('menuitem', {
        name: 'Remove',
      }),
    );
    const confirmation = await screen.findByRole('dialog', {
      name: "Remove Dana Kim's access to this page?",
    });
    expect(
      document.getElementById(confirmation.getAttribute('aria-describedby') ?? '')?.textContent,
    ).toBe(
      "Dana Kim may still be able to open this page through access this version of OpenKnowledge doesn't recognize.",
    );
    await userEvent.click(within(confirmation).getByRole('button', { name: 'Remove access' }));
    await waitFor(() =>
      expect(titles('success')).toEqual([
        "Removed Dana Kim's direct access. They may still be able to open this page.",
      ]),
    );
  });

  test('removing an added Guest asks first, then takes away their access', async () => {
    await renderShare(
      fakeShareApi({ role: 'owner', audience: 'restricted', access: [owner, guest] }),
    );
    const dialog = await openDialog();
    async function requestRemoval() {
      await userEvent.click(within(dialog).getByRole('button', { name: 'Jamie: Viewer' }));
      const remove = await waitFor(() => {
        const menu = screen.getByRole('menu', { name: 'Jamie' });
        const item = within(menu).getByRole('menuitem', { name: 'Remove' });
        expect(getComputedStyle(item).pointerEvents).not.toBe('none');
        return item;
      });
      await userEvent.click(remove);
    }
    expect(await within(dialog).findByText('Guest')).toBeTruthy();
    await requestRemoval();
    const confirmation = await screen.findByRole('dialog', {
      name: "Remove Jamie's access to this page?",
    });
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(within(confirmation).queryByRole('combobox', { name: ADD_PEOPLE })).toBeNull();
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(confirmation).getByRole('button', { name: 'Cancel' }),
      ),
    );
    await userEvent.click(within(confirmation).getByRole('button', { name: 'Cancel' }));
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(dialog).getByRole('button', { name: 'Jamie: Viewer' }),
      ),
    );
    expect(api.requests.filter((request) => !request.startsWith('GET'))).toEqual([]);
    await requestRemoval();
    const release = api.holdNextWrite();
    onTestFinished(release);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Remove access' }));
    const busy = await within(dialog).findByRole('button', { name: 'Removing' });
    await userEvent.keyboard('{Escape}');
    await clickOutsideDialog();
    expect(within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Close' }).disabled).toBe(
      true,
    );
    busy.focus();
    await userEvent.keyboard('{Enter}');
    expect(screen.getByRole('dialog', { name: "Remove Jamie's access to this page?" })).toBe(
      dialog,
    );
    expect(api.requests.filter((request) => request.startsWith('DELETE'))).toHaveLength(1);
    release();
    await waitFor(() => expect(within(dialog).queryByText('Jamie')).toBeNull());
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(dialog).getByRole('combobox', { name: ADD_PEOPLE }),
      ),
    );
    expect(api.requests).toContain(
      `DELETE /v1/brains/${BRAIN_ID}/documents/${DOCUMENT_ID}/access/${JAMIE.userId}`,
    );
    expect(titles('success')).toContain('Removed Jamie');
  });

  test('a rejected grant etag cannot be used to confirm removal again', async () => {
    const fake = fakeShareApi({ role: 'owner', audience: 'restricted', access: [owner, guest] });
    await renderShare(fake);
    const dialog = await openDialog();
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Jamie: Viewer' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Remove' }));
    fake.refuseNextWrite(
      publicApiError(412, 'PRECONDITION_FAILED', 'Stale grant', { etag: '"grant-9"' }),
    );
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Remove access' }));

    await waitFor(() =>
      expect(within(dialog).getByRole('alert')).toHaveTextContent(
        'Who has access changed. Check the list and try again.',
      ),
    );
    expect(within(dialog).getByRole('button', { name: 'Remove access' })).toBeDisabled();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(await within(dialog).findByRole('button', { name: 'Jamie: Viewer' })).toBeTruthy();
    expect(api.requests.filter((request) => request.startsWith('DELETE'))).toHaveLength(1);
  });

  test('Remove reports an unconfirmed change when the access read fails after acceptance', async () => {
    const fake = fakeShareApi({ role: 'owner', audience: 'restricted', access: [owner, guest] });
    const { server, statuses } = failAccessAfterWrite(
      fake,
      `DELETE ${ACCESS_PATH}/${JAMIE.userId}`,
    );
    await renderShare(server);
    const dialog = await openDialog();
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Jamie: Viewer' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Remove' }));
    const confirmation = await screen.findByRole('dialog', {
      name: "Remove Jamie's access to this page?",
    });
    await userEvent.click(within(confirmation).getByRole('button', { name: 'Remove access' }));
    await waitFor(
      () =>
        expect(
          notices('success').length > 0 ||
            within(confirmation).queryByText(UNCONFIRMED_CHANGE) !== null,
        ).toBe(true),
      { timeout: 10_000 },
    );
    expect(statuses).toEqual([200, 503, 503]);
    expect(notices('success')).toEqual([]);
    expect(within(confirmation).getByText(UNCONFIRMED_CHANGE)).toBeVisible();
  });

  test.each(['Cancel', 'Escape', 'outside press'])(
    '%s returns from removal to the same filtered people list',
    async (dismissal) => {
      await renderShare(withSixPeople());
      const dialog = await openDialog();
      await userEvent.click(await within(dialog).findByRole('button', { name: /See all 6/ }));
      await userEvent.type(within(dialog).getByRole('textbox', { name: 'Search people' }), 'Jamie');
      await userEvent.click(within(dialog).getByRole('button', { name: 'Jamie: Viewer' }));
      await userEvent.click(await screen.findByRole('menuitem', { name: 'Remove' }));
      const confirmation = await screen.findByRole('dialog', {
        name: "Remove Jamie's access to this page?",
      });
      expect(screen.getAllByRole('dialog')).toHaveLength(1);
      if (dismissal === 'Escape') await userEvent.keyboard('{Escape}');
      else if (dismissal === 'outside press') await clickOutsideDialog();
      else await userEvent.click(within(confirmation).getByRole('button', { name: 'Cancel' }));
      await waitFor(() =>
        expect(document.activeElement).toBe(
          within(dialog).getByRole('button', { name: 'Jamie: Viewer' }),
        ),
      );
      expect(
        within(dialog).getByRole<HTMLInputElement>('textbox', { name: 'Search people' }).value,
      ).toBe('Jamie');
      expect(within(dialog).queryByText('Maya Chen')).toBeNull();
      expect(api.requests.filter((request) => !request.startsWith('GET'))).toEqual([]);
      await userEvent.click(within(dialog).getByRole('button', { name: 'Back' }));
      await userEvent.click(within(dialog).getByRole('button', { name: /See all 6/ }));
      expect(
        within(dialog).getByRole<HTMLInputElement>('textbox', { name: 'Search people' }).value,
      ).toBe('');
      expect(within(dialog).getByText('Maya Chen')).toBeTruthy();
    },
  );

  test('Back from See all returns focus to See all', async () => {
    await renderShare(withSixPeople());
    const dialog = await openDialog();
    await userEvent.click(await within(dialog).findByRole('button', { name: /See all 6/ }));
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Back' }));
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(dialog).getByRole('button', { name: /See all 6/ }),
      ),
    );
  });

  test.each(['before Back', 'after Back'])(
    'Back from See all keeps focus when the frame runs %s',
    async (frame) => {
      await renderShare(withSixPeople());
      const dialog = await openDialog();
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      await page.getByRole('button', { name: /See all 6/ }).click();
      if (frame === 'before Back') await act(() => vi.advanceTimersToNextFrame());
      await page.getByRole('button', { name: 'Back', exact: true }).click();
      const seeAll = await within(dialog).findByRole('button', { name: /See all 6/ });
      await waitFor(() => expect(document.activeElement).toBe(seeAll));
      await act(() => vi.advanceTimersToNextFrame());
      expect(document.activeElement).toBe(seeAll);
    },
  );

  test('cancelling a pending invite asks first, then revokes it', async () => {
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        access: [owner],
        invitations: [{ invitationId: 'inv_lee', email: 'lee@northwind.com' }],
      }),
    );
    const dialog = await openDialog();
    await userEvent.click(
      await within(dialog).findByRole('button', { name: 'lee@northwind.com: Viewer' }),
    );
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Cancel invitation' }));
    await confirmIn('Cancel the invitation for lee@northwind.com?', 'Cancel invitation');
    await waitFor(() => expect(within(dialog).queryByText('lee@northwind.com')).toBeNull());
    expect(api.invitations).toEqual([]);
    expect(api.requests.filter((request) => request.startsWith('DELETE'))).toHaveLength(1);
    expect(titles('success')).toContain('Invitation for lee@northwind.com canceled');
  });
});

describe('general access on a file in a Private brain', () => {
  beforeAll(() => {
    installShellClients();
  });

  const owner = { ...SARAH, role: 'owner' as const, accessFrom: 'brain' as const };
  const GENERAL_PATH = `PATCH ${ACCESS_PATH}`;

  function generalWrites(): string[] {
    return api.requests.filter((request) => request === GENERAL_PATH);
  }

  function shownSetting(dialog: HTMLElement): string | null {
    return within(dialog).getByTestId('share-general-access-menu').textContent;
  }

  async function pickGeneralAccess(dialog: HTMLElement, option: RegExp) {
    await userEvent.click(await within(dialog).findByTestId('share-general-access-menu'));
    const menu = await screen.findByRole('menu', { name: 'Workspace access' });
    await userEvent.click(await within(menu).findByRole('menuitemradio', { name: option }));
  }

  test('opening a file to the workspace applies at once with no confirmation, and Share shows the building', async () => {
    const fake = fakeShareApi({ role: 'owner', audience: 'restricted', access: [owner] });
    await renderShare(fake, { documentPath: 'launch-plan.md' });
    const dialog = await openDialog();
    await waitFor(() => expect(shownSetting(dialog)).toBe('Only people with access'));
    const row = within(dialog).getByTestId('share-general-access');
    expect(
      within(row).getByRole('button', { name: 'Workspace access: Only people with access' }),
    ).toBeTruthy();
    const release = fake.holdNextWrite();
    await pickGeneralAccess(dialog, /^Everyone in Inkeep/);
    expect(shownSetting(dialog)).toBe('Everyone in Inkeep');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    release();
    await waitFor(() =>
      expect(titles('success')).toContain('Everyone in Inkeep can open launch-plan'),
    );
    expect(api.generalAccess()).toBe('workspace');
    expect(generalWrites()).toHaveLength(1);
    await waitFor(() => expect(shownSetting(dialog)).toBe('Everyone in Inkeep'));
    expect(within(row).getByText('Can view')).toBeTruthy();
    expect(screen.getByTestId('share-control').getAttribute('data-audience')).toBe('workspace');
  });

  test('setting a file back to only people with access takes the workspace away', async () => {
    await renderShare(
      fakeShareApi({
        role: 'editor',
        audience: 'restricted',
        generalAccess: 'workspace',
        access: [owner],
      }),
    );
    const dialog = await openDialog();
    await waitFor(() =>
      expect(screen.getByTestId('share-control').getAttribute('data-audience')).toBe('workspace'),
    );
    await pickGeneralAccess(dialog, /^Only people with access/);
    await waitFor(() =>
      expect(titles('success')).toContain('Only people with access can open launch-plan'),
    );
    expect(api.generalAccess()).toBe('restricted');
    await waitFor(() =>
      expect(screen.getByTestId('share-control').getAttribute('data-audience')).toBe('project'),
    );
    expect(within(dialog).queryByText('Can view')).toBeNull();
  });

  test('picking the setting already in place sends nothing', async () => {
    await renderShare(fakeShareApi({ role: 'owner', audience: 'restricted', access: [owner] }));
    const dialog = await openDialog();
    await pickGeneralAccess(dialog, /^Only people with access/);
    expect(generalWrites()).toHaveLength(0);
    expect(notices('success')).toEqual([]);
  });

  test('a stale general access change is refused without replaying it', async () => {
    const fake = fakeShareApi({ role: 'owner', audience: 'restricted', access: [owner] });
    await renderShare(fake);
    const dialog = await openDialog();
    await waitFor(() => expect(shownSetting(dialog)).toBe('Only people with access'));
    fake.changeGeneralAccessElsewhere();
    await pickGeneralAccess(dialog, /^Everyone in Inkeep/);
    await waitFor(() =>
      expect(titles('error')).toContain('Access to this page changed. Try again.'),
    );
    expect(generalWrites()).toHaveLength(1);
    expect(fake.generalAccess()).toBe('restricted');
  });

  test('a refused change puts the previous setting back and says why in a toast', async () => {
    const fake = fakeShareApi({ role: 'owner', audience: 'restricted', access: [owner] });
    await renderShare(fake);
    const dialog = await openDialog();
    await waitFor(() => expect(shownSetting(dialog)).toBe('Only people with access'));
    fake.refuseNextWrite(publicApiError(403, 'FORBIDDEN', 'Forbidden'));
    const release = fake.holdNextWrite();
    await pickGeneralAccess(dialog, /^Everyone in Inkeep/);
    expect(shownSetting(dialog)).toBe('Everyone in Inkeep');
    release();
    await waitFor(() => expect(titles('error')).toContain('You can no longer share this page.'));
    await waitFor(() => expect(shownSetting(dialog)).toBe('Only people with access'));
    expect(notices('success')).toEqual([]);
    expect(fake.generalAccess()).toBe('restricted');
    expect(generalWrites()).toHaveLength(1);
  });

  test('a general access this version does not recognize is shown as unknown, and nothing claims who can open the file', async () => {
    const dana = { ...DANA, role: 'viewer' as const, accessFrom: 'document' as const };
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        generalAccess: 'anyone_with_link',
        access: [owner, dana],
      }),
    );
    const dialog = await openDialog();
    const danaRow = await within(dialog).findByRole('button', { name: 'Dana Kim: Viewer' });
    const setting = await waitFor(() =>
      within(within(dialog).getByTestId('share-general-access')).getByRole('button', {
        name: 'Workspace access: Unknown setting',
      }),
    );
    const control = screen.getByTestId('share-control');
    expect({
      shown: shownSetting(dialog),
      note: document.getElementById(setting.getAttribute('aria-describedby') ?? '')?.textContent,
      icon: control.getAttribute('data-audience'),
      tooltip: control.getAttribute('aria-label'),
      footnote: linkAudience(dialog),
    }).toEqual({
      shown: 'Unknown setting',
      note: "This version of OpenKnowledge doesn't recognize this setting. Reload the page to get the latest version, or choose a setting to replace it.",
      icon: null,
      tooltip: null,
      footnote: null,
    });

    await userEvent.click(setting);
    const menu = await screen.findByRole('menu', { name: 'Workspace access' });
    expect(
      within(menu)
        .getAllByRole('menuitemradio')
        .map((item) => [item.textContent, item.getAttribute('aria-checked')]),
    ).toEqual([
      ['Everyone in Inkeep', 'false'],
      ['Only people with access', 'false'],
    ]);
    await userEvent.keyboard('{Escape}');
    await waitFor(() =>
      expect(screen.queryByRole('menu', { name: 'Workspace access' })).toBeNull(),
    );

    await userEvent.click(danaRow);
    await userEvent.click(
      await within(await screen.findByRole('menu', { name: 'Dana Kim' })).findByRole('menuitem', {
        name: 'Remove',
      }),
    );
    const confirmation = await screen.findByRole('dialog', {
      name: "Remove Dana Kim's access to this page?",
    });
    expect(confirmation.getAttribute('aria-describedby')).not.toBeNull();
    expect(
      document.getElementById(confirmation.getAttribute('aria-describedby') ?? '')?.textContent,
    ).toBe(
      "Dana Kim may still be able to open this page, depending on its Workspace access, which this version of OpenKnowledge doesn't recognize.",
    );
    expect(generalWrites()).toEqual([]);
  });

  test('choosing a setting replaces a general access this version does not recognize', async () => {
    const fake = fakeShareApi({
      role: 'owner',
      audience: 'restricted',
      generalAccess: 'anyone_with_link',
      access: [owner],
    });
    await renderShare(fake);
    const dialog = await openDialog();
    await waitFor(() => expect(shownSetting(dialog)).toBe('Unknown setting'));
    await pickGeneralAccess(dialog, /^Everyone in Inkeep/);
    await waitFor(() =>
      expect(titles('success')).toContain('Everyone in Inkeep can open launch-plan'),
    );
    expect(generalWrites()).toHaveLength(1);
    expect(fake.generalAccess()).toBe('workspace');
    await waitFor(() => expect(shownSetting(dialog)).toBe('Everyone in Inkeep'));
    expect(screen.getByTestId('share-control').getAttribute('data-audience')).toBe('workspace');
  });

  test.each([
    { generalAccess: 'restricted', before: 'Only people with access', next: /^Everyone in Inkeep/ },
    { generalAccess: 'workspace', before: 'Everyone in Inkeep', next: /^Only people with access/ },
  ] as const)(
    'Workspace access from $generalAccess reports an unconfirmed change when the access read fails after acceptance',
    async ({ generalAccess, before, next }) => {
      const fake = fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        generalAccess,
        access: [owner],
      });
      const { server, statuses } = failAccessAfterWrite(fake, GENERAL_PATH);
      await renderShare(server);
      const dialog = await openDialog();
      await waitFor(() => expect(shownSetting(dialog)).toBe(before));
      await pickGeneralAccess(dialog, next);
      await waitForShareFeedback();
      expect(statuses).toEqual([200, 503, 503]);
      expect(titles('error')).toContain(UNCONFIRMED_CHANGE);
      expect(notices('success')).toEqual([]);
      await waitFor(() => expect(shownSetting(dialog)).toBe(before));
    },
  );

  test('Workspace access keeps a failed confirmation when access refreshes during the invitation wait', async ({
    signal,
  }) => {
    const fault = failAccessAfterWrite(
      fakeShareApi({ role: 'owner', audience: 'restricted', access: [owner] }),
      GENERAL_PATH,
    );
    const invitationRead = Promise.withResolvers<void>();
    const invitationRefreshing = Promise.withResolvers<void>();
    const releaseAll = () => {
      invitationRead.resolve();
      invitationRefreshing.resolve();
    };
    signal.addEventListener('abort', releaseAll, { once: true });
    onTestFinished(releaseAll);
    let otherAccess = false;
    await renderShare({
      ...fault.server,
      fetch: async (input, init) => {
        const request = input instanceof Request ? input : new Request(String(input), init);
        const pathname = new URL(request.url).pathname;
        if (
          fault.statuses[0] === 200 &&
          request.method === 'GET' &&
          pathname.endsWith('/v1/workspaces/ws_inkeep/invitations')
        ) {
          invitationRefreshing.resolve();
          await invitationRead.promise;
        }
        const response = await fault.server.fetch(request);
        if (
          otherAccess &&
          request.method === 'GET' &&
          pathname === `${BRAIN_PATH}${ACCESS_PATH}` &&
          response.ok
        )
          return Response.json({ ...(await response.json()), generalAccess: 'restricted' });
        return response;
      },
    });
    const dialog = await openDialog();
    await waitFor(() => expect(shownSetting(dialog)).toBe('Only people with access'));
    try {
      await pickGeneralAccess(dialog, /^Everyone in Inkeep/);
      await invitationRefreshing.promise;
      signal.throwIfAborted();
      await fault.accessReads;
      await within(dialog).findByText('Could not load who has access.');
      expect(fault.statuses).toEqual([200, 503, 503]);
      otherAccess = true;
      act(() => refreshReads(queryClient, [resourceFamilyKey(documentAccess)]));
      await waitFor(() =>
        expect(within(dialog).queryByText('Could not load who has access.')).toBeNull(),
      );
      expect(fault.statuses).toEqual([200, 503, 503, 200]);
      expect(notices('success')).toEqual([]);
      expect(notices('error')).toEqual([]);
    } finally {
      invitationRead.resolve();
    }
    await waitForShareFeedback();
    expect(titles('error')).toEqual([UNCONFIRMED_CHANGE]);
    expect(notices('success')).toEqual([]);
    await waitFor(() => expect(shownSetting(dialog)).toBe('Only people with access'));
  });

  test('Workspace access keeps the refusal reason when the access read after refusal fails', async () => {
    const fake = fakeShareApi({ role: 'owner', audience: 'restricted', access: [owner] });
    fake.refuseNextWrite(publicApiError(403, 'FORBIDDEN', 'Forbidden'));
    const { server, statuses } = failAccessAfterWrite(fake, GENERAL_PATH);
    await renderShare(server);
    const dialog = await openDialog();
    await waitFor(() => expect(shownSetting(dialog)).toBe('Only people with access'));
    await pickGeneralAccess(dialog, /^Everyone in Inkeep/);
    await waitForShareFeedback();
    expect(statuses).toEqual([403, 503, 503]);
    expect(titles('error')).toEqual(['You can no longer share this page.']);
    expect(notices('success')).toEqual([]);
    await waitFor(() => expect(shownSetting(dialog)).toBe('Only people with access'));
  });

  test.each([
    'Northwind Research and Field Operations Knowledge Base Group',
    'NorthwindResearchAndFieldOperationsKnowledgeBaseGroupWorkspace',
  ])('a Team brain row shows the whole name of a workspace named %s', async (workspaceName) => {
    await renderShare(
      fakeShareApi({ role: 'owner', audience: 'team', access: [owner], workspaceName }),
    );
    const dialog = await openDialog();
    const name = await within(dialog).findByText(workspaceName, { exact: true });
    const label = name.parentElement;
    if (label === null) throw new Error('The workspace name has no label.');
    expect(label.textContent).toBe(`Everyone in ${workspaceName}`);
    expect(label.scrollWidth).toBeLessThanOrEqual(label.clientWidth);
    expect(label.getBoundingClientRect().right).toBeLessThanOrEqual(
      dialog.getBoundingClientRect().right,
    );
  });

  test.each([
    'Northwind Research and Field Operations Knowledge Base Group',
    'NorthwindResearchAndFieldOperationsKnowledgeBaseGroupWorkspace',
  ])(
    'the row shows the whole name once a workspace named %s is the chosen audience',
    async (workspaceName) => {
      await renderShare(
        fakeShareApi({
          role: 'owner',
          audience: 'restricted',
          access: [owner],
          generalAccess: 'workspace',
          workspaceName,
        }),
      );
      const dialog = await openDialog();
      const trigger = await within(dialog).findByRole('button', {
        name: `Workspace access: Everyone in ${workspaceName}`,
      });
      const label = within(trigger).getByText(`Everyone in ${workspaceName}`);
      expect(label.scrollWidth).toBeLessThanOrEqual(label.clientWidth);
      expect(trigger.getBoundingClientRect().right).toBeLessThanOrEqual(
        dialog.getBoundingClientRect().right,
      );
    },
  );

  test.each([
    'Capture Lab',
    'Northwind Research and Field Operations Knowledge Base Group',
    'NorthwindResearchAndFieldOperationsKnowledgeBaseGroupWorkspace',
  ])(
    'the menu shows the whole workspace choice for a workspace named %s',
    async (workspaceName) => {
      await renderShare(
        fakeShareApi({ role: 'owner', audience: 'restricted', access: [owner], workspaceName }),
      );
      const dialog = await openDialog();
      await userEvent.click(await within(dialog).findByTestId('share-general-access-menu'));
      const menu = await screen.findByRole('menu', { name: 'Workspace access' });
      const choice = await within(menu).findByRole('menuitemradio', {
        name: `Everyone in ${workspaceName}`,
      });
      const label = within(choice).getByText(`Everyone in ${workspaceName}`);
      await waitFor(() =>
        expect(menu.getAnimations().some((a) => a.playState === 'running')).toBe(false),
      );
      expect(label.scrollWidth).toBeLessThanOrEqual(label.clientWidth);
      expect(menu.scrollWidth).toBeLessThanOrEqual(menu.clientWidth);
      const box = menu.getBoundingClientRect();
      expect(box.left).toBeGreaterThanOrEqual(0);
      expect(box.right).toBeLessThanOrEqual(document.documentElement.clientWidth);
      expect(choice.getBoundingClientRect().right).toBeLessThanOrEqual(box.right);
    },
  );

  test('a Team brain keeps a plain row with no menu', async () => {
    await renderShare(fakeShareApi({ role: 'owner', audience: 'team', access: [owner] }));
    const dialog = await openDialog();
    const row = within(dialog).getByTestId('share-general-access');
    await waitFor(() => expect(row.textContent).toContain('Everyone in Inkeep'));
    expect(within(row).getByText('Can edit')).toBeTruthy();
    expect(within(dialog).queryByTestId('share-general-access-menu')).toBeNull();
  });
});

describe('personal workspace sharing', () => {
  beforeAll(() => {
    installShellClients();
  });

  test.each(['restricted', 'team'] as const)(
    'hides Workspace access for a personal workspace with a %s brain',
    async (audience) => {
      const fake = fakeShareApi({
        role: 'owner',
        audience,
        workspaceKind: 'personal',
        workspaceRole: 'owner',
        generalAccess: 'workspace',
        access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
      });
      const held = Promise.withResolvers<void>();
      onTestFinished(() => held.resolve());
      await renderShare({
        ...fake,
        fetch: async (input, init) => {
          if (new URL(new Request(input, init).url).pathname === '/v1/workspaces')
            await held.promise;
          return fake.fetch(input, init);
        },
      });
      const dialog = await openDialog();
      const row = await within(dialog).findByTestId('share-general-access');
      expect(within(row).getByRole('status')).toHaveAttribute('aria-busy', 'true');
      held.resolve();
      expect(await within(dialog).findByText(exactTextContent('Sarah'))).toBeTruthy();
      await waitFor(() => expect(within(dialog).queryByText('Workspace access')).toBeNull());
      expect(within(dialog).queryByText(exactTextContent('Everyone in Inkeep'))).toBeNull();
      expect(screen.getByTestId('share-control')).toHaveAttribute(
        'aria-label',
        'Share. Only people with access',
      );
    },
  );

  test('says only you can open the link until someone is added, then only people invited', async () => {
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        workspaceKind: 'personal',
        workspaceRole: 'owner',
        access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
      }),
    );
    const dialog = await openDialog();
    expect(await within(dialog).findByText('Only you can open this link')).toBeVisible();
    await userEvent.type(
      within(dialog).getByRole('combobox', { name: ADD_PEOPLE }),
      'lee@northwind.com{Enter}',
    );
    await userEvent.click(within(dialog).getByTestId('share-send'));
    expect(await within(dialog).findByText('Only people invited can open this link')).toBeVisible();
    expect(within(dialog).queryByText('Only you can open this link')).toBeNull();
  });

  test.each([
    {
      name: 'a person shared directly',
      access: [
        { ...SARAH, role: 'owner' as const, accessFrom: 'brain' as const },
        { ...JAMIE, role: 'viewer' as const, accessFrom: 'document' as const },
      ],
      invitations: [],
    },
    {
      name: 'a pending invitation',
      access: [{ ...SARAH, role: 'owner' as const, accessFrom: 'brain' as const }],
      invitations: [{ invitationId: 'inv_1', email: 'lee@northwind.com' }],
    },
  ])('says only people invited can open the link with $name', async ({ access, invitations }) => {
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        workspaceKind: 'personal',
        workspaceRole: 'owner',
        access,
        invitations,
      }),
    );
    const dialog = await openDialog();
    expect(await within(dialog).findByText('Only people invited can open this link')).toBeVisible();
    expect(within(dialog).queryByText('Only you can open this link')).toBeNull();
  });

  test('a team workspace keeps Workspace access as well as the line beside Copy link', async () => {
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
      }),
    );
    const dialog = await openDialog();
    await waitFor(() => expect(within(dialog).getByText('Workspace access')).toBeVisible());
    await waitFor(() => expect(linkAudience(dialog)).toBe('Only you can open this link'));
  });

  test.each(['restricted', 'team'] as const)(
    'keeps Workspace access for a team workspace with a %s brain',
    async (audience) => {
      await renderShare(
        fakeShareApi({
          role: 'owner',
          audience,
          access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
        }),
      );
      const dialog = await openDialog();
      await within(dialog).findByText('Sarah');
      expect(within(dialog).getByText('Workspace access')).toBeVisible();
    },
  );
});

describe('who can open the link before you are known', () => {
  beforeAll(() => {
    installShellClients();
  });

  test('says nothing until your identity has loaded', async () => {
    principal.id = null;
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        workspaceKind: 'personal',
        workspaceRole: 'owner',
        access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
      }),
    );
    const dialog = await openDialog();
    await within(dialog).findByText('Sarah');
    await waitFor(() => expect(within(dialog).queryByTestId('share-general-access')).toBeNull());
    expect(linkAudience(dialog)).toBeNull();
  });
});

describe('who can open the link, in a team workspace', () => {
  beforeAll(() => {
    installShellClients();
  });

  test('a Team brain says everyone in the workspace can open the link, with no unknown-setting note', async () => {
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'team',
        access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
      }),
    );
    const dialog = await openDialog();
    await waitFor(() => expect(linkAudience(dialog)).toBe('Everyone in Inkeep can open this link'));
    const generalAccess = within(dialog).getByRole('region', { name: 'Workspace access' });
    expect({
      row: within(generalAccess).getByTestId('share-general-access').textContent,
      note: within(generalAccess).queryByTestId('share-general-access-note'),
    }).toEqual({ row: expect.stringContaining('Everyone in Inkeep'), note: null });
  });

  test('a Team brain whose general access this version does not recognize claims no audience for the page or its link', async () => {
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'team',
        generalAccess: 'anyone_with_link',
        access: [
          { ...SARAH, role: 'owner', accessFrom: 'brain' },
          { ...MAYA, role: 'editor', accessFrom: 'brain' },
        ],
      }),
    );
    const dialog = await openDialog();
    await within(dialog).findByText('Maya Chen');
    await waitFor(() =>
      expect({
        icon: screen.getByTestId('share-control').getAttribute('data-audience'),
        tooltip: screen.getByTestId('share-control').getAttribute('aria-label'),
        footnote: linkAudience(dialog),
      }).toEqual({ icon: null, tooltip: null, footnote: null }),
    );
    await waitFor(() => {
      const generalAccess = within(dialog).getByRole('region', { name: 'Workspace access' });
      expect({
        row: within(generalAccess).getByTestId('share-general-access').textContent,
        picker: within(generalAccess).queryByTestId('share-general-access-menu'),
        note: within(generalAccess).queryByTestId('share-general-access-note')?.textContent,
      }).toEqual({
        row: expect.stringContaining('Everyone in Inkeep'),
        picker: null,
        note: "This page also has a Workspace access setting that this version of OpenKnowledge doesn't recognize. Reload the page to get the latest version.",
      });
    });
  });

  test('a page opened to the workspace says everyone in it can open the link', async () => {
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        generalAccess: 'workspace',
        access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
      }),
    );
    const dialog = await openDialog();
    await waitFor(() => expect(linkAudience(dialog)).toBe('Everyone in Inkeep can open this link'));
  });

  test('a page only people with access can open says so once anyone else has access', async () => {
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        access: [
          { ...SARAH, role: 'owner', accessFrom: 'brain' },
          { ...MAYA, role: 'editor', accessFrom: 'brain' },
        ],
      }),
    );
    const dialog = await openDialog();
    await waitFor(() =>
      expect(linkAudience(dialog)).toBe('Only people with access can open this link'),
    );
  });

  test('changing Workspace access changes the line beside Copy link', async () => {
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
      }),
    );
    const dialog = await openDialog();
    await waitFor(() => expect(linkAudience(dialog)).toBe('Only you can open this link'));
    await userEvent.click(await within(dialog).findByTestId('share-general-access-menu'));
    const menu = await screen.findByRole('menu', { name: 'Workspace access' });
    await userEvent.click(
      await within(menu).findByRole('menuitemradio', { name: /Everyone in Inkeep/ }),
    );
    await waitFor(() => expect(linkAudience(dialog)).toBe('Everyone in Inkeep can open this link'));
  });
});

describe('a general access this version does not recognize, after a language change', () => {
  beforeAll(() => {
    installShellClients();
  });

  test.for([
    {
      brain: 'Private',
      audience: 'restricted',
      english:
        "This version of OpenKnowledge doesn't recognize this setting. Reload the page to get the latest version, or choose a setting to replace it.",
      spanish:
        'Esta versión de OpenKnowledge no reconoce este ajuste. Recarga la página para obtener la versión más reciente, o elige un ajuste para sustituirlo.',
    },
    {
      brain: 'Team',
      audience: 'team',
      english:
        "This page also has a Workspace access setting that this version of OpenKnowledge doesn't recognize. Reload the page to get the latest version.",
      spanish:
        'Esta página también tiene un ajuste de acceso del espacio de trabajo que esta versión de OpenKnowledge no reconoce. Recarga la página para obtener la versión más reciente.',
    },
  ] as const)(
    'the note in a $brain brain follows the new language while Share is open',
    async ({ audience, english, spanish }) => {
      await renderShare(
        fakeShareApi({
          role: 'owner',
          audience,
          generalAccess: 'anyone_with_link',
          access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
        }),
      );
      const dialog = await openDialog();
      expect(await within(dialog).findByText(english)).toBeVisible();

      switchToSpanish();

      expect(within(dialog).getByText(spanish)).toBeVisible();
    },
  );
});

describe('managing brain roles from Share', () => {
  beforeAll(() => {
    installShellClients();
  });

  const brainPeople = [
    { ...SARAH, role: 'owner' as const, accessFrom: 'brain' as const },
    { ...MAYA, role: 'editor' as const, accessFrom: 'brain' as const },
  ];

  test('Manage closes Share and opens People and access in the brain settings', async () => {
    const router = await renderShareInShell(
      fakeShareApi({ role: 'owner', audience: 'restricted', access: brainPeople }),
    );
    const dialog = await openDialog();
    const manage = await within(dialog).findByRole('link', { name: 'Manage people and access' });
    expect(manage).toHaveAttribute('href', `${BRAIN_PATH}/?settings=people`);

    await userEvent.click(manage);

    await vi.waitFor(() => expect(router.state.location.searchStr).toBe('?settings=people'));
    expect(router.state.location.pathname).toBe(`${BRAIN_PATH}/`);
    await vi.waitFor(() => expect(dialog).not.toBeInTheDocument());
  });

  test('Manage opened in a new tab leaves Share open in this one', async () => {
    const router = await renderShareInShell(
      fakeShareApi({ role: 'owner', audience: 'restricted', access: brainPeople }),
    );
    const dialog = await openDialog();
    const manage = await within(dialog).findByRole('link', { name: 'Manage people and access' });
    const stayHere = (event: MouseEvent) => event.preventDefault();
    window.addEventListener('click', stayHere);
    onTestFinished(() => window.removeEventListener('click', stayHere));

    fireEvent.click(manage, { metaKey: true, ctrlKey: true });

    expect(dialog).toBeInTheDocument();
    expect(router.state.location.searchStr).toBe('');
  });

  test('a Team brain offers Manage beside Workspace access, opening People and access', async () => {
    const router = await renderShareInShell(
      fakeShareApi({ role: 'owner', audience: 'team', access: brainPeople }),
    );
    const dialog = await openDialog();
    const workspaceAccess = await within(dialog).findByRole('region', { name: 'Workspace access' });
    const manage = await within(workspaceAccess).findByRole('link', {
      name: 'Manage people and access',
    });
    expect(manage).toHaveAttribute('href', `${BRAIN_PATH}/?settings=people`);

    await userEvent.click(manage);

    await vi.waitFor(() => expect(router.state.location.searchStr).toBe('?settings=people'));
    await vi.waitFor(() => expect(dialog).not.toBeInTheDocument());
  });

  test('a Private brain offers no Manage beside Workspace access, where the page sets its own', async () => {
    await renderShareInShell(
      fakeShareApi({ role: 'owner', audience: 'restricted', access: brainPeople }),
    );
    const dialog = await openDialog();
    const workspaceAccess = await within(dialog).findByRole('region', { name: 'Workspace access' });
    await within(workspaceAccess).findByTestId('share-general-access-menu');
    expect(
      within(workspaceAccess).queryByRole('link', { name: 'Manage people and access' }),
    ).toBeNull();
  });

  test('in a personal workspace, From the brain has no Manage link', async () => {
    await renderShareInShell(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        workspaceKind: 'personal',
        workspaceRole: 'owner',
        access: [brainPeople[0]],
      }),
    );
    const dialog = await openDialog();
    await waitFor(() => expect(linkAudience(dialog)).toBe('Only you can open this link'));
    expect(within(dialog).getByText('From the brain')).toBeVisible();
    expect(within(dialog).queryByRole('link', { name: 'Manage people and access' })).toBeNull();
  });

  test.each(['restricted', 'team'] as const)(
    'a workspace of unknown kind offers no link for a %s brain',
    async (audience) => {
      const fake = fakeShareApi({ role: 'owner', audience, access: brainPeople });
      await renderShareInShell({
        fetch: async (input, init) =>
          new URL(new Request(input, init).url).pathname === '/v1/workspaces'
            ? Response.json({ items: [] })
            : fake.fetch(input, init),
      });
      const dialog = await openDialog();
      await waitFor(() => expect(within(dialog).getByText('Workspace access')).toBeVisible());
      await within(dialog).findByText('Maya Chen');
      expect(within(dialog).queryByRole('link', { name: 'Manage people and access' })).toBeNull();
    },
  );

  test('a host that provides no Manage link shows the brain people without one', async () => {
    await renderShare(fakeShareApi({ role: 'owner', audience: 'restricted', access: brainPeople }));
    const dialog = await openDialog();
    await waitFor(() => expect(within(dialog).getByText('Workspace access')).toBeVisible());
    await within(dialog).findByText('Maya Chen');
    expect(within(dialog).queryByRole('link', { name: 'Manage people and access' })).toBeNull();
  });
});

describe('workspace kind availability', () => {
  beforeAll(() => {
    installShellClients();
  });

  test('a pending workspace read keeps the Team row loading until its kind arrives', async () => {
    const fake = fakeShareApi({
      role: 'owner',
      audience: 'team',
      access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
    });
    const held = Promise.withResolvers<void>();
    onTestFinished(() => held.resolve());
    await renderShare({
      ...fake,
      fetch: async (input, init) => {
        if (new URL(new Request(input, init).url).pathname === '/v1/workspaces') await held.promise;
        return fake.fetch(input, init);
      },
    });
    const dialog = await openDialog();
    const row = await within(dialog).findByTestId('share-general-access');
    expect(within(row).getByRole('status')).toHaveAttribute('aria-busy', 'true');
    expect(within(dialog).queryByText('Sarah')).toBeNull();
    expect(screen.getByTestId('share-control')).toHaveAttribute('data-audience', 'workspace');
    held.resolve();
    expect(await within(dialog).findByText('Sarah')).toBeTruthy();
    await waitFor(() => expect(row.textContent).toContain('Everyone in Inkeep'));
    expect(within(row).getByText('Can edit')).toBeVisible();
  });

  test.each(['failed', 'missing'] as const)(
    'a %s workspace read preserves the Team audience',
    async (state) => {
      const fake = fakeShareApi({
        role: 'owner',
        audience: 'team',
        access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
      });
      await renderShare({
        ...fake,
        fetch: async (input, init) => {
          if (new URL(new Request(input, init).url).pathname === '/v1/workspaces')
            return state === 'failed'
              ? publicApiError(403, 'FORBIDDEN', 'Unavailable')
              : Response.json({ items: [], nextCursor: null });
          return fake.fetch(input, init);
        },
      });
      const dialog = await openDialog();
      if (state === 'missing') await within(dialog).findByText('Sarah');
      else expect(await within(dialog).findByText('Could not load who has access.')).toBeTruthy();
      expect(await within(dialog).findByText('Everyone in the workspace')).toBeVisible();
      expect(screen.getByTestId('share-control')).toHaveAttribute('data-audience', 'workspace');
    },
  );
});

describe('sharing email-only people', () => {
  const email = DANA.email ?? expect.unreachable('The Dana fixture has an email address');

  test('shows an email-named account once in the people picker', async () => {
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        workspaceRole: 'admin',
        members: [SARAH, { ...DANA, name: email }],
        access: [{ ...SARAH, role: 'owner', accessFrom: 'brain' }],
      }),
    );
    const dialog = await openDialog();
    await within(dialog).findByText('Sarah');
    await userEvent.type(within(dialog).getByRole('combobox', { name: ADD_PEOPLE }), 'dana');
    const option = await screen.findByRole('option', { name: new RegExp(email) });
    expect(within(option).getAllByText(email)).toHaveLength(1);
  });

  test('shows an email-named account once in an access row', async () => {
    await renderShare(
      fakeShareApi({
        role: 'owner',
        audience: 'restricted',
        workspaceRole: 'admin',
        members: [SARAH, { ...DANA, name: email }],
        access: [
          { ...SARAH, role: 'owner', accessFrom: 'brain' },
          { ...DANA, name: email, role: 'viewer', accessFrom: 'document' },
        ],
      }),
    );
    const dialog = await openDialog();
    await within(dialog).findByText(email);
    expect(within(dialog).getAllByText(email)).toHaveLength(1);
  });
});
