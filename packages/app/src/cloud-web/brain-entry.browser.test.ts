import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import { parseCloudBrainId } from '@inkeep/openknowledge-core/names';
import { brainCapabilities, documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  onTestFinished,
  test,
  vi,
} from 'vitest';
import { fetchApiConfig, presentBrainBootstrap } from '@/lib/api-config';
import {
  bindBrowserBrainPrincipal,
  getBrowserBrainId,
  getBrowserBrainPrincipal,
  getControlPlane,
  setBrowserBrainId,
} from '@/lib/brain-capabilities';
import { __resetBrainListingForTests, listBrainEntries } from '@/lib/brain-listing';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import {
  enterBrain,
  getBrainDataPath,
  getBrainScopeSignal,
  switchBrainScope,
} from '@/lib/brain-scope';
import { reportPageAccountChanged } from '@/lib/brain-session-ended';
import { CLOUD_CREATION_SETTLES_WITHIN_MS } from '@/lib/cloud-creation-window';
import type { CloudBrainRef } from '@/lib/data/clients/clients';
import { clients } from '@/lib/data/clients/installed-clients';
import { queryClient } from '@/lib/data/query-client';
import { takeEarlyBrainListing } from '@/lib/early-brain-data';
import { saveOfflineBootstrap } from '@/lib/offline-bootstrap';
import { writeOfflineListing } from '@/lib/offline-listing-store';
import { offlineRouteEntry, rememberRouteBrain } from '@/lib/offline-routes';
import {
  bindPageAccount,
  endPageAccountChange,
  endPageAccountSession,
  resetPageAccountForTests,
} from '@/lib/page-account';
import {
  markPendingBrainReady,
  notePendingWriting,
  readPendingBrains,
  recordAcceptedBrain,
} from '@/lib/pending-brain-record';
import { routePublicApiRequests, takeBrainRequestScope } from '@/lib/public-api-client';
import { cloudAccountRef } from '@/lib/storage-scope';
import { structuredConsoleLines } from '@/test-utils/structured-console.test-helper';
import { pendingBrainAccess } from './brain-access';
import {
  checkBeforeBrainEntry,
  checkBrainEntry,
  forgetBrainEntryAnswers,
  resetBrainEntryForTests,
  startBrainData,
} from './brain-entry';
import { markPageAsCloudWeb } from './cloud-web-shell.test-helper';
import { setPresentedBrainAccess } from './file-access';
import { installShellClients, showSignedInAccount } from './shell-data';

const cloudBrainId = '11111111-2222-4333-8444-555555555555';
const brainFields = {
  id: cloudBrainId,
  kind: 'cloud',
  workspaceId: '33333333-2222-4333-8444-555555555555',
  name: 'Project',
  alias: 'project',
  description: '',
  audience: 'team',
  status: 'ready',
  origin: null,
  url: null,
  collabUrl: null,
  createdAt: '2026-09-01T09:00:00.000Z',
  updatedAt: '2026-10-02T10:30:00.000Z',
  lastOpenedAt: null,
  owners: [],
};
const editorBrain = {
  ...brainFields,
  ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
};
const viewerBrain = {
  ...brainFields,
  ...brainCapabilities({ kind: 'role', role: 'viewer', workspaceReadOnly: false }),
};
const file = {
  kind: 'document',
  id: '22222222-2222-4333-8444-555555555555',
  brainId: cloudBrainId,
  path: 'notes/shared file.md',
  createdAt: '2026-09-01T09:00:00.000Z',
  updatedAt: '2026-10-02T10:30:00.000Z',
  title: 'Shared file',
  documentType: 'markdown',
  size: 12,
  version: '1.4',
  executable: false,
  ...documentCapabilities({ kind: 'file_share', workspaceReadOnly: false }),
};
const BRAIN_READ = '/v1/workspaces/team/brains/project';
const DOCUMENT_LOOKUP = `${BRAIN_READ}/documents/lookup`;
const isBrainRead = (url: URL) => url.pathname === BRAIN_READ;
const sentAfterAccount = () => {
  const [first, ...rest] = requests.map(({ url }) => url.pathname);
  return first === undefined ? [] : [first, ...rest.toSorted()];
};
const account = {
  id: 'reader',
  name: 'Reader',
  email: 'reader@example.test',
  image: null,
  imageSource: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  companyDomain: null,
  deactivatedAt: null,
};
let answer: (url: URL) => Response | Promise<Response>;
let requests: { url: URL; headers: Headers }[];
const entry = (signal = new AbortController().signal) =>
  checkBrainEntry({
    brainPath: '/team/project',
    preload: false,
    hash: '#/notes/shared%20file.md',
    signal,
  });

let cloudWebPage: HTMLMetaElement | undefined;

beforeAll(() => {
  cloudWebPage = markPageAsCloudWeb();
  installShellClients();
});

afterAll(() => {
  cloudWebPage?.remove();
});

beforeEach(() => {
  queryClient.clear();
  endPageAccountChange();
  resetPageAccountForTests();
  switchBrainScope({ brainPath: null });
  requests = [];
  answer = (url) =>
    Response.json(
      url.pathname === '/v1/me' ? account : url.pathname === DOCUMENT_LOOKUP ? file : editorBrain,
    );
  routePublicApiRequests(window, async (_scope, input, init) => {
    const url = new URL(input, location.origin);
    requests.push({ url, headers: new Headers(init.headers) });
    return answer(url);
  });
});
afterEach(() => {
  resetBrainEntryForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  queryClient.clear();
  endPageAccountChange();
  resetPageAccountForTests();
  switchBrainScope({ brainPath: null });
});

test('classifies a member with the account fence and preserves the readable address', async () => {
  const result = await entry();
  expect(result.access).toEqual({
    kind: 'member',
    principalId: account.id,
    brain: editorBrain,
  });
  const request = requests.find(({ url }) => isBrainRead(url));
  expect(request?.url.pathname + request?.url.search).toBe('/v1/workspaces/team/brains/project');
  expect(request?.headers.get(CLOUD_REQUEST_HEADER.expectedPrincipalId)).toBe(account.id);
});
test('a repeat entry into the same brain reuses its recent member answer for any document', async () => {
  const at = (hash: string) =>
    checkBrainEntry({
      brainPath: '/team/project',
      preload: false,
      hash,
      signal: new AbortController().signal,
    });
  await at('');
  requests = [];
  expect((await at('/README')).access).toEqual({
    kind: 'member',
    principalId: account.id,
    brain: editorBrain,
  });
  expect((await at('/notes/shared%20file.md')).access).toMatchObject({ kind: 'member' });
  expect(requests).toEqual([]);
});
test('a recent member answer that was invalidated and now refuses still looks for the shared page', async () => {
  const at = (hash: string) =>
    checkBrainEntry({
      brainPath: '/team/project',
      preload: false,
      hash,
      signal: new AbortController().signal,
    });
  expect((await at('')).access).toMatchObject({ kind: 'member' });
  await queryClient.invalidateQueries({
    predicate: ({ queryKey }) => queryKey.includes('project-entry-membership'),
    refetchType: 'none',
  });
  answer = (url) =>
    url.pathname === '/v1/me'
      ? Response.json(account)
      : url.pathname === DOCUMENT_LOOKUP
        ? Response.json(file)
        : new Response(null, { status: 404 });
  expect((await at('/notes/shared%20file.md')).access).toMatchObject({
    kind: 'file',
    documentId: file.id,
  });
});
test('a brain access recheck reads the account and the brain again', async () => {
  await entry();
  forgetBrainEntryAnswers();
  requests = [];
  expect((await entry()).access).toMatchObject({ kind: 'member' });
  expect(sentAfterAccount()).toEqual(['/v1/me', BRAIN_READ, DOCUMENT_LOOKUP]);
});
test('opening a brain after a member entry takes the account the entry read and reads only the brain after the config', async () => {
  const config = { projectId: cloudBrainId, collabUrl: 'wss://cloud.example/collab' };
  answer = (url) =>
    Response.json(
      url.pathname === '/v1/me'
        ? account
        : /\/v1\/(?:workspaces\/[^/]+\/)?brains\/[^/]+\/bootstrap$/.test(url.pathname)
          ? config
          : editorBrain,
    );
  vi.stubGlobal('fetch', async () => Response.json(config));
  switchBrainScope({ brainPath: '/team/project' });
  expect((await entry()).access).toMatchObject({ kind: 'member' });
  expect((await fetchApiConfig()).status).toBe('ok');
  expect(
    requests.map(({ url }) => url.pathname).filter((path) => path !== DOCUMENT_LOOKUP),
  ).toEqual([
    '/v1/me',
    BRAIN_READ,
    `/brains/${cloudBrainId}/v1/brains/${cloudBrainId}/bootstrap`,
    '/v1/workspaces/team/brains/project/bootstrap',
    `/v1/brains/${cloudBrainId}`,
  ]);
  expect(getBrowserBrainPrincipal()).toMatchObject({
    id: account.id,
    capabilities: editorBrain.capabilities,
  });
});
test('a brain access recheck never reuses a membership read that started before it', async () => {
  const before = Promise.withResolvers<Response>();
  const normal = answer;
  answer = (url) => (isBrainRead(url) ? before.promise : normal(url));
  const inFlight = entry();
  await vi.waitFor(() => expect(requests.some(({ url }) => isBrainRead(url))).toBe(true));
  forgetBrainEntryAnswers();
  answer = (url) => (isBrainRead(url) ? Response.json(viewerBrain) : normal(url));
  const afterRecheck = entry();
  before.resolve(Response.json(editorBrain));
  expect((await inFlight).access).toMatchObject({
    kind: 'member',
    brain: { capabilities: editorBrain.capabilities },
  });
  expect((await afterRecheck).access).toMatchObject({
    kind: 'member',
    brain: { capabilities: viewerBrain.capabilities },
  });
  expect((await entry()).access).toMatchObject({
    kind: 'member',
    brain: { capabilities: viewerBrain.capabilities },
  });
});
test('an answer other than membership is read again on the next entry', async () => {
  const normal = answer;
  answer = (url) => (isBrainRead(url) ? new Response(null, { status: 503 }) : normal(url));
  expect((await entry()).access).toMatchObject({ kind: 'unavailable' });
  answer = normal;
  requests = [];
  expect((await entry()).access).toMatchObject({ kind: 'member' });
  expect(requests.map(({ url }) => url.pathname).toSorted()).toEqual([BRAIN_READ, DOCUMENT_LOOKUP]);
});
test('a file grant admits a nonmember whose brain read is refused, from one lookup sent alongside it', async () => {
  const normal = answer;
  answer = (url) => (isBrainRead(url) ? new Response(null, { status: 404 }) : normal(url));
  const result = await entry();
  expect(result.access).toMatchObject({
    kind: 'file',
    brainId: cloudBrainId,
    principalId: account.id,
    documentPath: 'notes/shared file.md',
    docExt: '.md',
    path: file.path,
  });
  expect(sentAfterAccount()).toEqual(['/v1/me', BRAIN_READ, DOCUMENT_LOOKUP]);
});
test('a signed-out account goes through the account login with its page path', async () => {
  switchBrainScope({ brainPath: '/team/project' });
  answer = () =>
    Response.json({ code: 'UNAUTHORIZED', message: 'Sign in required' }, { status: 401 });
  await expect(entry()).rejects.toMatchObject({
    options: {
      href: `${location.origin}/login?next=%2Fteam%2Fproject%2F%7E%2Fnotes%2Fshared%2520file.md`,
      reloadDocument: true,
    },
  });
  expect(requests.map(({ url }) => url.pathname)).toEqual(['/v1/me']);
});
test.each(['account', 'project', 'file'])(
  'a gateway 401 during %s lookup permits retry without account login',
  async (phase) => {
    const normal = answer;
    answer = (url) => {
      if (phase === 'account' && url.pathname === '/v1/me')
        return new Response('Gateway refusal', { status: 401 });
      if (isBrainRead(url)) {
        if (phase === 'project') return new Response('Gateway refusal', { status: 401 });
        if (phase === 'file')
          return Response.json({ code: 'NOT_FOUND', message: 'Not found' }, { status: 404 });
      }
      if (phase === 'file' && url.pathname === DOCUMENT_LOOKUP)
        return new Response('Gateway refusal', { status: 401 });
      return normal(url);
    };
    expect((await entry()).access).toMatchObject({ kind: 'unavailable' });
    answer = normal;
    expect((await entry()).access).toMatchObject({ kind: 'member' });
  },
);
test('a superseded entry returns promptly without admitting its delayed answer', async () => {
  const controller = new AbortController();
  const delayed = Promise.withResolvers<Response>();
  const normal = answer;
  answer = (url) => (isBrainRead(url) ? delayed.promise : normal(url));
  const pending = entry(controller.signal);
  await vi.waitFor(() => expect(requests.some(({ url }) => isBrainRead(url))).toBe(true));
  controller.abort();
  await expect(pending).resolves.toEqual({ access: null, answered: null });
  delayed.resolve(Response.json(editorBrain));
});
test.each([200, 401])('an account change discards a delayed brain answer (%i)', async (status) => {
  const delayed = Promise.withResolvers<Response>();
  const normal = answer;
  answer = (url) => (isBrainRead(url) ? delayed.promise : normal(url));
  const pending = entry();
  await vi.waitFor(() => expect(requests.some(({ url }) => isBrainRead(url))).toBe(true));
  reportPageAccountChanged('signed-in-account');
  delayed.resolve(status === 200 ? Response.json(editorBrain) : new Response(null, { status }));
  expect((await pending).access).toMatchObject({ kind: 'unavailable' });
});
test.each(['account', 'brain'] as const)(
  'switching from brain A to B to C ends on brain C when the shell shows B while C is still checked (%s read)',
  async (inFlight) => {
    const brains = {
      a: {
        ...editorBrain,
        id: 'aaaaaaaa-2222-4333-8444-555555555555',
        alias: 'a',
        name: 'A',
      },
      b: {
        ...editorBrain,
        id: 'bbbbbbbb-2222-4333-8444-555555555555',
        alias: 'b',
        name: 'B',
      },
      c: {
        ...editorBrain,
        id: 'cccccccc-2222-4333-8444-555555555555',
        alias: 'c',
        name: 'C',
      },
    };
    const enter = (alias: keyof typeof brains) =>
      checkBrainEntry({
        brainPath: `/team/${alias}`,
        preload: false,
        hash: '',
        signal: new AbortController().signal,
      });
    const reached = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    let holdNext: 'account' | 'brain' | null = null;
    answer = async (url) => {
      const alias = url.pathname.slice(url.pathname.lastIndexOf('/') + 1);
      const read = url.pathname === '/v1/me' ? 'account' : 'brain';
      if (holdNext === read && (read === 'account' || alias === 'c')) {
        holdNext = null;
        reached.resolve();
        await released.promise;
      }
      return Response.json(read === 'account' ? account : brains[alias as keyof typeof brains]);
    };
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect((await enter('a')).access).toMatchObject({ kind: 'member', brain: brains.a });
    switchBrainScope({ brainPath: '/team/a' });
    expect((await enter('b')).access).toMatchObject({ kind: 'member', brain: brains.b });
    holdNext = inFlight;
    const toC = enter('c');
    await reached.promise;
    switchBrainScope({ brainPath: '/team/b' });
    released.resolve();

    expect((await toC).access).toEqual({
      kind: 'member',
      principalId: account.id,
      brain: brains.c,
    });
  },
);
test('a page bound to another account does not request brain access and logs why', async () => {
  bindPageAccount('previous-account');
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  expect((await entry()).access).toMatchObject({ kind: 'unavailable' });
  expect(requests).toHaveLength(1);
  expect(warn).toHaveBeenCalledWith(
    '[brain-entry] access check interrupted',
    expect.objectContaining({
      reason: 'page-account-changed',
      after: 'failed-read',
      read: 'account',
    }),
  );
});
test('a brain read that fails without a refusal logs which read failed and its status', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const normal = answer;
  answer = (url) => (isBrainRead(url) ? new Response(null, { status: 503 }) : normal(url));
  expect((await entry()).access).toMatchObject({ kind: 'unavailable' });
  expect(structuredConsoleLines(warn)).toContainEqual(
    expect.objectContaining({ event: 'project-access-unavailable', read: 'project', status: 503 }),
  );
});
test('the alias matcher rejects canonical UUID page routes', async () => {
  await expect(
    checkBrainEntry({
      brainPath: `/projects/${cloudBrainId}`,
      preload: false,
      hash: '',
      signal: new AbortController().signal,
    }),
  ).rejects.toMatchObject({ isNotFound: true });
  expect(requests).toHaveLength(0);
});

function brainOpenedBefore(): CloudBrainRef {
  const brainId = parseCloudBrainId(cloudBrainId);
  if (brainId === undefined) throw new Error('the project id is not a Cloud brain id');
  const brain: CloudBrainRef = {
    host: 'cloud',
    account: cloudAccountRef(account.id),
    workspaceId: editorBrain.workspaceId,
    brainId,
  };
  switchBrainScope({ brainPath: '/team/project' });
  enterBrain({ brain, name: 'Saved project' });
  saveOfflineBootstrap(
    {
      projectId: cloudBrainId,
      projectName: 'Saved project',
      runtimeProfile: 'store-backed',
      collabUrl: `wss://cloud.example.test/projects/${cloudBrainId}/collab`,
    },
    brainPrincipalFor('editor', account.id),
  );
  rememberRouteBrain('/team/project', brain);
  switchBrainScope({ brainPath: null });
  return brain;
}

test.each([false, true])(
  'the early listing revalidates the saved list before permissions bind (config started first: %s)',
  async (configStarted) => {
    const brain = brainOpenedBefore();
    bindPageAccount(account.id);
    enterBrain({ brain, name: 'Project' });
    setBrowserBrainId(brain.brainId);
    bindBrowserBrainPrincipal(brainPrincipalFor('editor', account.id));
    const etag = '"saved"';
    await writeOfflineListing('page-list', { v: 3, entries: [], etag });
    switchBrainScope({ brainPath: '/team/project' });
    __resetBrainListingForTests();
    onTestFinished(__resetBrainListingForTests);
    answer = (url) =>
      url.pathname.endsWith('/files')
        ? new Response(null, { status: 304, headers: { etag } })
        : Response.json({ projectId: brain.brainId });
    if (configStarted) startBrainData(brain.brainId, account.id);
    enterBrain({ brain, name: 'Project' });
    setBrowserBrainId(brain.brainId);
    expect(getBrowserBrainPrincipal()).toBeNull();
    startBrainData(brain.brainId, account.id);
    const listing = await takeEarlyBrainListing(brain.brainId, getBrainScopeSignal());
    expect(requests.filter(({ url }) => url.pathname.endsWith('/bootstrap'))).toHaveLength(1);
    expect(
      requests.find(({ url }) => url.pathname.endsWith('/files'))?.headers.get('if-none-match'),
    ).toBe(etag);
    expect(listing).toEqual({ entries: [], etag });

    bindBrowserBrainPrincipal(brainPrincipalFor('editor', account.id));
    const scope = takeBrainRequestScope();
    const refreshed = await listBrainEntries({ recursive: true }, scope.signal, scope);
    expect(refreshed).toBe(listing);
  },
);

function holdReads(matches: (url: URL) => boolean): () => void {
  const held = Promise.withResolvers<void>();
  const answered = answer;
  answer = async (url) => {
    if (matches(url)) await held.promise;
    return answered(url);
  };
  return held.resolve;
}

const isAccountRead = (url: URL) => url.pathname === '/v1/me';

function holdReadsUntilAsked(matches: (url: URL) => boolean): {
  readonly asked: Promise<void>;
  readonly release: () => void;
} {
  const asked = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const answered = answer;
  answer = async (url) => {
    if (matches(url)) {
      asked.resolve();
      await held.promise;
    }
    return answered(url);
  };
  return { asked: asked.promise, release: held.resolve };
}

const holdBrainReadsUntilAsked = () => holdReadsUntilAsked((url) => !isAccountRead(url));

const brainReads = () => requests.filter(({ url }) => !isAccountRead(url)).length;

function atTheBrainAddressInThisTab(): void {
  const before = `${location.pathname}${location.search}${location.hash}`;
  window.history.replaceState(window.history.state, '', '/team/project/~/notes/shared%20file.md');
  onTestFinished(() => window.history.replaceState(window.history.state, '', before));
}

function holdBrainReads(): () => void {
  return holdReads((url) => !isAccountRead(url));
}

test('offline brain entry answers offline without drawing the saved brain, then reaches the existing cached bootstrap without claiming membership or file access', async () => {
  const brain = brainOpenedBefore();
  switchBrainScope({ brainPath: '/team/project' });
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  const offline = async () => {
    throw new TypeError('Failed to fetch');
  };
  answer = offline;
  vi.stubGlobal('fetch', offline);
  expect(await entry()).toEqual({ access: { kind: 'offline' }, answered: null });
  const route = offlineRouteEntry('/team/project', brain.account.server);
  expect(route).toMatchObject({ brain, name: 'Saved project' });
  if (route !== null) enterBrain(route);
  expect((await fetchApiConfig()).status).toBe('ok');
  expect(getBrowserBrainId()).toBe(cloudBrainId);
  expect(getBrainDataPath()).toBe(`/brains/${cloudBrainId}`);
  expect(requests.map(({ url }) => url.pathname)).toEqual([
    '/v1/me',
    `/brains/${cloudBrainId}/v1/brains/${cloudBrainId}/bootstrap`,
  ]);
});

test('a brain opened before on this device is drawn from what it saved once the account read answers, before its membership read does, and the next entry takes the answer of that one check', async () => {
  const brain = brainOpenedBefore();
  const answerReads = holdBrainReads();
  const drawn = await entry();
  expect(drawn.access).toEqual({
    kind: 'saved',
    brain,
    name: 'Saved project',
    config: expect.objectContaining({ projectId: cloudBrainId, projectName: 'Saved project' }),
    principal: expect.objectContaining({ id: account.id }),
  });
  expect(drawn.answered).not.toBeNull();
  answerReads();
  await drawn.answered;
  expect(await entry()).toEqual({
    access: { kind: 'member', principalId: account.id, brain: editorBrain },
    answered: null,
  });
  expect(sentAfterAccount()).toEqual(['/v1/me', BRAIN_READ, DOCUMENT_LOOKUP]);
});

test('a brain opened before on this device is not drawn until the account read says whose session this is', async () => {
  brainOpenedBefore();
  const answerAccount = holdReads(isAccountRead);
  const answerBrain = holdBrainReads();
  const pending = entry();
  expect(await stillChecking(pending)).toBe('still checking');
  answerAccount();
  expect((await pending).access?.kind).toBe('saved');
  answerBrain();
});

test('a brain opened before on this device is not drawn when the account read fails while online', async () => {
  brainOpenedBefore();
  answer = (url) =>
    isAccountRead(url) ? new Response(null, { status: 503 }) : Response.json(editorBrain);
  expect(await entry()).toMatchObject({ access: { kind: 'unavailable' }, answered: null });
});

test('a brain opened before on this device is not drawn for a signed-out session, which goes to the account login', async () => {
  brainOpenedBefore();
  switchBrainScope({ brainPath: '/team/project' });
  answer = () =>
    Response.json({ code: 'UNAUTHORIZED', message: 'Sign in required' }, { status: 401 });
  await expect(entry()).rejects.toMatchObject({ options: { reloadDocument: true } });
});

test('a brain another account opened on this device is not drawn for the account this session belongs to', async () => {
  brainOpenedBefore();
  answer = (url) =>
    Response.json(isAccountRead(url) ? { ...account, id: 'someone-else' } : editorBrain);
  const answerBrain = holdBrainReads();
  const pending = entry();
  expect(await stillChecking(pending)).toBe('still checking');
  answerBrain();
  expect(await pending).toEqual({
    access: { kind: 'member', principalId: 'someone-else', brain: editorBrain },
    answered: null,
  });
});

test('a brain refused after it was drawn from saved data is not drawn from it again', async () => {
  brainOpenedBefore();
  answer = (url) =>
    url.pathname === '/v1/me' ? Response.json(account) : new Response(null, { status: 404 });
  const drawn = await entry();
  expect(drawn.access?.kind).toBe('saved');
  await drawn.answered;
  expect((await entry()).access).toEqual({ kind: 'none' });
  expect(offlineRouteEntry('/team/project', clients().cloudServer)).toBeNull();
  forgetBrainEntryAnswers();
  expect(await entry()).toEqual({ access: { kind: 'none' }, answered: null });
});

test('a brain whose membership is refused but whose page is shared with you is not drawn from saved data again', async () => {
  brainOpenedBefore();
  answer = (url) =>
    url.pathname === '/v1/me'
      ? Response.json(account)
      : url.pathname === DOCUMENT_LOOKUP
        ? Response.json(file)
        : new Response(null, { status: 404 });
  const drawn = await entry();
  expect(drawn.access?.kind).toBe('saved');
  await drawn.answered;
  expect((await entry()).access?.kind).toBe('file');
  expect(offlineRouteEntry('/team/project', clients().cloudServer)).toBeNull();
});

function stillChecking<T>(check: Promise<T>): Promise<T | 'still checking'> {
  return Promise.race([
    check,
    new Promise<'still checking'>((resolve) => setTimeout(() => resolve('still checking'), 50)),
  ]);
}

async function drawSavedBrain(): Promise<Awaited<ReturnType<typeof entry>>> {
  brainOpenedBefore();
  switchBrainScope({ brainPath: '/team/project' });
  const drawn = await entry();
  if (drawn.access === null) throw new Error('expected the saved brain to be drawn');
  setPresentedBrainAccess('/team/project', drawn.access);
  setBrowserBrainId(cloudBrainId);
  return drawn;
}

test('a recheck of a brain still drawn from saved data joins the check it started, and answers only when that check does', async () => {
  const answerReads = holdBrainReads();
  await drawSavedBrain();
  forgetBrainEntryAnswers();
  const again = entry();
  expect(await stillChecking(again)).toBe('still checking');
  answerReads();
  expect(await again).toEqual({
    access: { kind: 'member', principalId: account.id, brain: editorBrain },
    answered: null,
  });
  expect(sentAfterAccount()).toEqual(['/v1/me', BRAIN_READ, DOCUMENT_LOOKUP]);
});

test('a recheck of a brain drawn from saved data after its check failed checks again, and answers only when the new check does', async () => {
  answer = (url) =>
    url.pathname === '/v1/me' ? Response.json(account) : new Response(null, { status: 503 });
  const drawn = await drawSavedBrain();
  await drawn.answered;
  expect((await entry()).access).toMatchObject({ kind: 'unavailable' });
  answer = (url) => Response.json(url.pathname === '/v1/me' ? account : editorBrain);
  const answerReads = holdBrainReads();
  forgetBrainEntryAnswers();
  const again = entry();
  expect(await stillChecking(again)).toBe('still checking');
  answerReads();
  expect(await again).toEqual({
    access: { kind: 'member', principalId: account.id, brain: editorBrain },
    answered: null,
  });
});

test('a check started behind a saved brain is not taken by an entry made after the entry reuse window', async () => {
  brainOpenedBefore();
  const answerReads = holdBrainReads();
  const drawn = await entry();
  answerReads();
  await drawn.answered;
  const answeredAt = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(answeredAt + 10_001);
  const later = await entry();
  expect(later.access?.kind).toBe('saved');
  expect(later.answered).not.toBeNull();
});

test('a check started behind a saved brain is taken by an entry made within the entry reuse window', async () => {
  brainOpenedBefore();
  const answerReads = holdBrainReads();
  const drawn = await entry();
  answerReads();
  await drawn.answered;
  const answeredAt = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(answeredAt + 9_000);
  expect((await entry()).access?.kind).toBe('member');
});

test('a brain already shown here is checked again without being drawn from saved data', async () => {
  brainOpenedBefore();
  switchBrainScope({ brainPath: '/team/project' });
  setPresentedBrainAccess('/team/project', {
    kind: 'member',
    principalId: account.id,
    brain: editorBrain,
  });
  expect(await entry()).toEqual({
    access: { kind: 'member', principalId: account.id, brain: editorBrain },
    answered: null,
  });
});

test('a brain with nothing saved on this device waits for its check', async () => {
  expect(await entry()).toEqual({
    access: { kind: 'member', principalId: account.id, brain: editorBrain },
    answered: null,
  });
});

test.each([403, 404])('an account read refused with %s remains no access', async (status) => {
  answer = () => new Response(null, { status });
  expect((await entry()).access).toEqual({ kind: 'none' });
  expect(requests.map(({ url }) => url.pathname)).toEqual(['/v1/me']);
});

const pendingIdentity = {
  brainId: cloudBrainId,
  workspaceId: editorBrain.workspaceId,
  workspaceAlias: 'team',
  alias: 'project',
  name: 'Roadmap',
  description: '',
  createdAt: Date.now(),
  audience: 'team',
};
const pastTheCreationWindow = Date.now() - CLOUD_CREATION_SETTLES_WITHIN_MS - 1;
const loadAtTheBrainAddress = () => switchBrainScope({ brainPath: '/team/project' });
const enterTheMountedBrain = () => {
  loadAtTheBrainAddress();
  setPresentedBrainAccess(
    '/team/project',
    pendingBrainAccess(
      { ...pendingIdentity, phase: 'accepted', wroteAt: null },
      account,
      'skipped',
    ),
  );
};
const settingUpBrain = {
  ...brainFields,
  status: 'pending',
  ...brainCapabilities({ kind: 'setting_up' }),
};

test('a Brain this account is still setting up opens at once, with no read of the account or the Brain', async () => {
  showSignedInAccount(account);
  recordAcceptedBrain(account.id, pendingIdentity);

  const result = await entry();

  expect(result.access).toMatchObject({
    kind: 'pending',
    principalId: account.id,
    record: { brainId: cloudBrainId, phase: 'accepted' },
    principal: { id: account.id, displayName: 'Reader', displayEmail: account.email },
  });
  expect(requests).toEqual([]);
});
test('a cold load at the address of a Brain still being set up opens from this device after the account read alone', async () => {
  recordAcceptedBrain(account.id, pendingIdentity);
  loadAtTheBrainAddress();

  const result = await entry();

  expect(result.access).toMatchObject({
    kind: 'pending',
    record: { brainId: cloudBrainId },
    serverRead: 'skipped',
  });
  expect(requests.map(({ url }) => url.pathname)).toEqual(['/v1/me']);
});
test('a later check of a Brain still being set up asks the server, and stays pending while it answers setting up', async () => {
  showSignedInAccount(account);
  recordAcceptedBrain(account.id, pendingIdentity);
  enterTheMountedBrain();
  answer = (url) => Response.json(url.pathname === '/v1/me' ? account : settingUpBrain);

  const result = await entry();

  expect(result.access).toMatchObject({
    kind: 'pending',
    record: { brainId: cloudBrainId, phase: 'accepted' },
    serverRead: 'answered',
  });
  expect(requests.map(({ url }) => url.pathname)).toContain('/v1/workspaces/team/brains/project');
});
test('a later check of a Brain still being set up stays pending, marked failed, when the Brain read fails', async () => {
  showSignedInAccount(account);
  recordAcceptedBrain(account.id, pendingIdentity);
  enterTheMountedBrain();
  answer = (url) =>
    url.pathname === '/v1/me' ? Response.json(account) : new Response(null, { status: 503 });

  expect((await entry()).access).toMatchObject({ kind: 'pending', serverRead: 'failed' });
});
test('a later check of a Brain still being set up stays pending, marked failed, while the server answers a status this version does not know', async () => {
  showSignedInAccount(account);
  recordAcceptedBrain(account.id, pendingIdentity);
  enterTheMountedBrain();
  answer = (url) =>
    Response.json(url.pathname === '/v1/me' ? account : { ...editorBrain, status: 'provisioning' });

  expect((await entry()).access).toMatchObject({
    kind: 'pending',
    record: { brainId: cloudBrainId, phase: 'accepted' },
    serverRead: 'failed',
  });
  expect(readPendingBrains(account.id)).toMatchObject([
    { brainId: cloudBrainId, phase: 'accepted' },
  ]);
});
test.for([
  { status: 'ready', kind: 'member', started: true },
  { status: 'provisioning', kind: 'unavailable', started: false },
])(
  'entering the mounted Brain when the server answers $status classifies it as $kind and starts its data only when it is a member',
  async ({ status, kind, started }) => {
    switchBrainScope({ brainPath: '/team/project' });
    answer = (url) =>
      Response.json(url.pathname === '/v1/me' ? account : { ...editorBrain, status });

    expect((await entry()).access).toMatchObject({ kind });
    expect(
      requests
        .map(({ url }) => url.pathname)
        .includes(`/brains/${cloudBrainId}/v1/brains/${cloudBrainId}/bootstrap`),
    ).toBe(started);
  },
);
test('a Brain accepted longer ago than creation takes is read from the server, and fails when the server does not have it', async () => {
  showSignedInAccount(account);
  recordAcceptedBrain(account.id, { ...pendingIdentity, createdAt: pastTheCreationWindow });
  notePendingWriting(account.id, cloudBrainId);
  loadAtTheBrainAddress();
  answer = (url) =>
    url.pathname === '/v1/me' ? Response.json(account) : new Response(null, { status: 404 });

  expect((await entry()).access).toEqual({ kind: 'none' });
  expect(readPendingBrains(account.id)).toMatchObject([
    { brainId: cloudBrainId, phase: 'failed', failure: 'setup-failed' },
  ]);
});
test('a ready Brain the server no longer has stays pending within the creation window, then fails with its writing kept', async () => {
  showSignedInAccount(account);
  answer = (url) =>
    url.pathname === '/v1/me' ? Response.json(account) : new Response(null, { status: 404 });
  recordAcceptedBrain(account.id, pendingIdentity);
  markPendingBrainReady(account.id, cloudBrainId);
  notePendingWriting(account.id, cloudBrainId);

  expect((await entry()).access).toMatchObject({ kind: 'pending', record: { phase: 'ready' } });

  localStorage.clear();
  recordAcceptedBrain(account.id, { ...pendingIdentity, createdAt: pastTheCreationWindow });
  markPendingBrainReady(account.id, cloudBrainId);
  notePendingWriting(account.id, cloudBrainId);
  forgetBrainEntryAnswers();

  expect((await entry()).access).toEqual({ kind: 'none' });
  expect(readPendingBrains(account.id)).toMatchObject([
    { brainId: cloudBrainId, phase: 'failed', failure: 'setup-failed' },
  ]);
});
test('a ready Brain whose address now serves another Brain fails as replaced', async () => {
  showSignedInAccount(account);
  const other = {
    ...editorBrain,
    id: '99999999-2222-4333-8444-555555555555',
  };
  answer = (url) => Response.json(url.pathname === '/v1/me' ? account : other);
  recordAcceptedBrain(account.id, pendingIdentity);
  markPendingBrainReady(account.id, cloudBrainId);
  notePendingWriting(account.id, cloudBrainId);

  expect((await entry()).access).toEqual({
    kind: 'member',
    principalId: account.id,
    brain: other,
  });
  expect(readPendingBrains(account.id)).toMatchObject([
    { brainId: cloudBrainId, phase: 'failed', failure: 'brain-replaced' },
  ]);
});
test('a check before entry cancelled while its brain read is out leaves the record of a ready Brain as it was', async () => {
  showSignedInAccount(account);
  const other = {
    ...editorBrain,
    id: '99999999-2222-4333-8444-555555555555',
  };
  answer = (url) => Response.json(url.pathname === '/v1/me' ? account : other);
  recordAcceptedBrain(account.id, pendingIdentity);
  markPendingBrainReady(account.id, cloudBrainId);
  const brainRead = holdBrainReadsUntilAsked();
  const cancel = new AbortController();
  const checked = checkBeforeBrainEntry('/team/project', '', cancel.signal);
  await brainRead.asked;
  cancel.abort();
  brainRead.release();

  expect(await checked).toMatchObject({ kind: 'unavailable' });
  expect(readPendingBrains(account.id)).toMatchObject([{ brainId: cloudBrainId, phase: 'ready' }]);
});

test('a check before entry cancelled while its account read is out reads no brain', async () => {
  queryClient.clear();
  const accountRead = holdReadsUntilAsked(isAccountRead);
  const cancel = new AbortController();
  const checked = checkBeforeBrainEntry('/team/project', '', cancel.signal);
  await accountRead.asked;
  cancel.abort();
  accountRead.release();

  expect(await checked).toMatchObject({ kind: 'unavailable' });
  expect(brainReads()).toBe(0);
});

test('an answer checked before entry is not taken once the account session has ended', async () => {
  await checkBeforeBrainEntry(
    '/team/project',
    '#/notes/shared%20file.md',
    new AbortController().signal,
  );
  queryClient.clear();
  const read = brainReads();

  endPageAccountSession();
  await entry();

  expect(brainReads()).toBeGreaterThan(read);
});

test('a check behind a saved brain that checks again after the session revision moved is taken by the next entry', async () => {
  atTheBrainAddressInThisTab();
  brainOpenedBefore();
  const answerReads = holdBrainReads();
  const drawn = await entry();
  expect(drawn.access?.kind).toBe('saved');

  loadAtTheBrainAddress();
  answerReads();
  await drawn.answered;

  expect((await entry()).access?.kind).toBe('member');
});
test('a Brain marked ready opens as a member once the server answers it ready', async () => {
  showSignedInAccount(account);
  recordAcceptedBrain(account.id, pendingIdentity);
  markPendingBrainReady(account.id, cloudBrainId);

  expect((await entry()).access).toEqual({
    kind: 'member',
    principalId: account.id,
    brain: editorBrain,
  });
});
test('a Brain marked ready stays pending while the server still answers it setting up', async () => {
  showSignedInAccount(account);
  recordAcceptedBrain(account.id, pendingIdentity);
  markPendingBrainReady(account.id, cloudBrainId);
  answer = (url) => Response.json(url.pathname === '/v1/me' ? account : settingUpBrain);

  expect((await entry()).access).toMatchObject({
    kind: 'pending',
    record: { brainId: cloudBrainId, phase: 'ready' },
  });
});
test('a Brain marked ready stays open as pending when the Brain read fails', async () => {
  showSignedInAccount(account);
  recordAcceptedBrain(account.id, pendingIdentity);
  markPendingBrainReady(account.id, cloudBrainId);
  answer = (url) =>
    url.pathname === '/v1/me' ? Response.json(account) : new Response(null, { status: 503 });

  expect((await entry()).access).toMatchObject({
    kind: 'pending',
    record: { brainId: cloudBrainId, phase: 'ready' },
  });
});
test('a pending Brain is configured from this device, and the live configuration is read once it is ready', async () => {
  const configReads: string[] = [];
  const liveAnswer = answer;
  answer = (url) => {
    if (!/\/v1\/(?:workspaces\/[^/]+\/)?brains\/[^/]+\/bootstrap$/.test(url.pathname))
      return liveAnswer(url);
    configReads.push(url.pathname);
    return /\/v1\/(?:workspaces\/[^/]+\/)?brains\/[^/]+\/bootstrap$/.test(url.pathname)
      ? Response.json({
          projectId: cloudBrainId,
          projectName: 'Roadmap',
          collabUrl: `${location.origin.replace(/^http/, 'ws')}/brains/${cloudBrainId}/collab`,
        })
      : new Response(null, { status: 404 });
  };
  switchBrainScope({ brainPath: '/team/project' });
  setBrowserBrainId(cloudBrainId);
  const pending = pendingBrainAccess(
    { ...pendingIdentity, phase: 'accepted', wroteAt: null },
    account,
    'skipped',
  );
  presentBrainBootstrap(cloudBrainId, {
    kind: 'pending',
    projectId: cloudBrainId,
    workspaceId: pending.record.workspaceId,
    projectName: pending.record.name,
    principal: pending.principal,
  });

  const configured = await fetchApiConfig();

  expect(configured).toEqual({
    status: 'ok',
    config: {
      collabUrl: `${location.origin.replace(/^http/, 'ws')}/brains/${cloudBrainId}/collab`,
      previewUrl: null,
      port: 0,
      singleFile: false,
    },
  });
  expect(getBrowserBrainPrincipal()?.id).toBe(account.id);
  expect(getControlPlane({ location: { pathname: '/team/project/' } })).toEqual({
    kind: 'cloud',
    links: {
      workspaceId: editorBrain.workspaceId,
      signOutUrl: '/auth/sign-out',
      loginUrl: '/login',
    },
  });
  expect(configReads).toEqual([]);
  presentBrainBootstrap(cloudBrainId, null);
  await vi.waitFor(() =>
    expect(
      configReads.some((path) =>
        /\/v1\/(?:workspaces\/[^/]+\/)?brains\/[^/]+\/bootstrap$/.test(path),
      ),
    ).toBe(true),
  );
});
