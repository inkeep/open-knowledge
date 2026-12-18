import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import { LOCAL_ENDPOINT_CAPABILITY_HEADER } from '@inkeep/openknowledge-core/local-api';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import {
  createPublicApiClient,
  listPublicApiProcedures,
  PUBLIC_API_ERROR_STATUS_MAP,
  type PublicApiClient,
  publicApiCallNotSent,
  publicApiContract,
} from '@inkeep/openknowledge-core/public-api';
import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { ProblemDetailsSchema } from '@inkeep/openknowledge-core/schemas/api';
import type { DerivedViewChannel } from '@inkeep/openknowledge-core/schemas/cc1';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { __resetPageListCacheForTests } from '@/editor/page-list-cache';
import { installWebStorageInNode } from '@/editor/stored-names.test-helper';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { serverActionRefusal } from '@/test-utils/brain-action-refusal.test-helper';
import { linkedAssetItem } from '@/test-utils/file-items.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import type { BrainFileOperation, BrainSkillOperation } from './brain-api-fetch';
import { thrownWriteMayHaveApplied } from './public-api-failure';
import { RenamePathReceiptSchema } from './rename-path-receipt';

const PLAN_ID = generateResourceId('document');
const FOLDER_ID = generateResourceId('folder');
const ASSET_ID = generateResourceId('asset');
const SYMLINK_ID = generateResourceId('symlink');

const planMetadata = (path: string) => ({
  kind: 'document',
  id: PLAN_ID,
  brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0brn1',
  path,
  title: 'plan',
  documentType: 'markdown',
  size: 0,
  version: 'e1.1',
  executable: false,
  createdAt: '2026-12-06T00:00:00.000Z',
  updatedAt: '2026-12-06T00:00:00.000Z',
});

const NO_LINKS = { rewritten: [], skipped: [], incomplete: null };

const brains = {
  documents: {
    create: vi.fn(),
    get: vi.fn(),
    content: { lookup: vi.fn(), write: vi.fn() },
    lookup: vi.fn(async ({ path }: { path: string }) => planMetadata(path)),
    undo: vi.fn(),
    versions: { restore: vi.fn() },
    move: vi.fn(),
    duplicate: vi.fn(),
    delete: vi.fn(),
  },
  folders: {
    create: vi.fn(),
    lookup: vi.fn(),
    move: vi.fn(),
    duplicate: vi.fn(),
    delete: vi.fn(),
  },
  assets: { lookup: vi.fn(), move: vi.fn(), duplicate: vi.fn(), delete: vi.fn() },
  symlinks: { delete: vi.fn() },
  files: { list: vi.fn() },
  skills: {
    list: vi.fn(),
    get: vi.fn(),
    update: vi.fn(),
    rename: vi.fn(),
    delete: vi.fn(),
    replace: vi.fn(),
    moveToAgents: vi.fn(),
    resolveFork: vi.fn(),
    upstream: { get: vi.fn() },
    import: vi.fn(),
    reimport: vi.fn(),
    duplicate: vi.fn(),
  },
};

const brainSkill = (name: string, fields: Record<string, unknown> = {}) => ({
  name,
  description: null,
  path: `.agents/skills/${name}/SKILL.md`,
  hosts: ['agents'],
  symlinkedHosts: [],
  forks: [],
  filePaths: [],
  size: null,
  unservableReason: null,
  managed: false,
  origin: null,
  modified: false,
  revertable: false,
  plugin: null,
  ...fields,
});
const imported = (name: string) => ({ ...brainSkill(name), outcome: 'created' });
const reimported = (name: string, source: string, fields: Record<string, unknown> = {}) => ({
  ...brainSkill(name, {
    origin: {
      source,
      publisher: null,
      skill: null,
      marketplaceUrl: null,
      importedAt: '2026-12-06T00:00:00.000Z',
      autoUpdate: null,
    },
  }),
  source,
  ...fields,
});

const connection = vi.hoisted(() => ({ failure: undefined as unknown }));
const accountConnection = vi.hoisted(() => ({
  real: false,
  failure: undefined as unknown,
}));

vi.mock('@/lib/public-api-client', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/public-api-client')>();
  return {
    ...original,
    connectPublicApi: async (...args: Parameters<typeof original.connectPublicApi>) => {
      if (accountConnection.real) return original.connectPublicApi(...args);
      if (accountConnection.failure !== undefined) throw accountConnection.failure;
      return undefined;
    },
  };
});

vi.mock('@/lib/brain-api-support', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/brain-api-support')>()),
  connectBrainApi: async () => {
    if (connection.failure !== undefined) throw connection.failure;
    return { brainId: 'p1', api: { brains: brains } };
  },
}));

const stored = vi.hoisted(() => ({ cloud: false, runUpload: vi.fn() }));
vi.mock('@/lib/cloud-connection-copy', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/cloud-connection-copy')>();
  return { ...original, isCloudBrain: () => stored.cloud || original.isCloudBrain() };
});
vi.mock('@inkeep/openknowledge-core/uploads', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@inkeep/openknowledge-core/uploads')>()),
  runUpload: stored.runUpload,
}));
vi.mock('@/editor/image-upload/cloud-upload-queue', () => ({ cloudUploadClient: {} }));
const runtime = vi.hoisted(() => ({ brainRuntime: true }));
vi.mock('@/lib/runtime-profile', () => ({ hasBrainRuntime: () => runtime.brainRuntime }));

const { callBrainFiles, callBrainSkills, readSkillRegistry } = await import('./brain-api-fetch');
const { restoreOutcomeOf } = await import('./history-restore');
const { renameSkillFile, SkillsListResponseSchema, writeSkillFile } = await import('./skills-api');
const { subscribeToDocumentsChanged } = await import('./documents-events');
const { parseServerResponse } = await import('./parse-server-response');
const { restoreFailureOf } = await import('./history-refusal');
const { BrainApiUnavailableError, resetBrainApiReportsForTests } = await import(
  './brain-api-support'
);
const { BRAIN_OPEN, setBrainOpenState } = await import('./brain-open-store');
const { presentPendingBrain } = await import('./pending-brain-presentation');
const { enterBrain, switchBrainScope } = await import('./brain-scope');
const { cutInFlight, takeBrainRequestScope } = await import('./public-api-client');

const procedures = listPublicApiProcedures(publicApiContract);
const contractInputs = new Map(procedures.map(({ path, input }) => [path.join('.'), input]));
const operationIds = new Map(
  procedures.map(({ path, route }) => [path.join('.'), route.operationId]),
);

const CODE_BY_STATUS = new Map(
  Object.entries(PUBLIC_API_ERROR_STATUS_MAP).map(([code, status]) => [status as number, code]),
);

async function refused(
  status: number,
  message: string,
  data?: unknown,
  call: (client: PublicApiClient) => Promise<unknown> = (client) =>
    client.brains.skills.list({ brainId: 'p1' }),
): Promise<unknown> {
  const client = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'except-outputs',
    origin: 'https://project.example',
    fetch: async () =>
      Response.json({ code: CODE_BY_STATUS.get(status), message, data }, { status }),
  });
  return call(client).then(
    () => expect.unreachable('the refused call resolved'),
    (error: unknown) => error,
  );
}

async function serverRefused(...refusal: Parameters<typeof serverActionRefusal>): Promise<unknown> {
  const client = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'except-outputs',
    origin: 'https://project.example',
    fetch: async () => serverActionRefusal(...refusal),
  });
  return client.brains.skills.list({ brainId: 'p1' }).then(
    () => expect.unreachable('the refused call resolved'),
    (error: unknown) => error,
  );
}

const EDIT_ACCESS_COPY =
  'You can view this brain but not change it. Ask a brain Owner or Editor for edit access.';

async function failed(status: 500 | 504, message: string): Promise<unknown> {
  const client = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'except-outputs',
    origin: 'https://project.example',
    fetch: async () => Response.json({ code: CODE_BY_STATUS.get(status), message }, { status }),
  });
  return client.brains.skills.list({ brainId: 'p1' }).then(
    () => expect.unreachable('the failed call resolved'),
    (error: unknown) => error,
  );
}

function recordDocumentsChanged(): DerivedViewChannel[][] {
  vi.stubGlobal('window', new EventTarget());
  const changes: DerivedViewChannel[][] = [];
  subscribeToDocumentsChanged((channels) => changes.push(channels));
  return changes;
}

function reimportRefused(status: number, message: string, data: unknown) {
  return refused(status, message, data, (client) =>
    client.brains.skills.reimport({ params: { brainId: 'p1', name: 'refused' } }),
  );
}

function recorded(path: string, node: object): (readonly [string, unknown])[] {
  return vi.isMockFunction(node)
    ? node.mock.calls.map(([input]) => [path, input] as const)
    : Object.entries(node).flatMap(([name, child]) => recorded(`${path}.${name}`, child));
}

function doubles(node: object): ReturnType<typeof vi.fn>[] {
  return vi.isMockFunction(node) ? [node] : Object.values(node).flatMap(doubles);
}

function takeCalls(): string[] {
  const calls = recorded('brains', brains);
  vi.clearAllMocks();
  for (const [operation, input] of calls) {
    const schema = contractInputs.get(operation);
    expect(schema, operation).toBeDefined();
    expect(() => schema?.parse(input), operation).not.toThrow();
  }
  return calls.map(([operation]) => operation);
}

const UNDO_LAST = { connectionId: 'c1', documentPath: 'plan.md', scope: 'last', agentId: 'c1' };

const FILE_REQUESTS: Readonly<
  Record<
    BrainFileOperation,
    readonly [body: Readonly<Record<string, unknown>>, reaches: readonly string[]]
  >
> = {
  createPage: [{ path: 'notes/a.md' }, ['brains_documents_create']],
  moveItem: [
    { kind: 'file', fromPath: 'a.md', toPath: 'b.md' },
    ['brains_documents_lookup', 'brains_documents_move'],
  ],
  deleteItem: [
    { kind: 'file', path: 'notes/a.md', permanent: true },
    ['brains_documents_lookup', 'brains_documents_delete'],
  ],
  createFolder: [{ path: 'notes' }, ['brains_folders_create']],
  duplicateItem: [
    { kind: 'file', path: 'notes/a.md' },
    ['brains_documents_lookup', 'brains_documents_duplicate'],
  ],
  restoreVersion: [
    { documentPath: 'plan.md', version: 'v1' },
    ['brains_documents_lookup', 'brains_documents_versions_restore'],
  ],
  undoAgentEdits: [UNDO_LAST, ['brains_documents_lookup', 'brains_documents_undo']],
};

const callFile = (operation: BrainFileOperation) =>
  callBrainFiles(operation, { body: FILE_REQUESTS[operation][0] });

const callFileAction = (action: BrainFileOperation) => callFile(action);
const sendFileAction = (action: BrainFileOperation, body: Readonly<Record<string, unknown>>) =>
  callBrainFiles(action, { body });

const SKILL_REQUESTS: Readonly<
  Record<BrainSkillOperation, readonly [send: () => Promise<Response>, reaches: readonly string[]]>
> = {
  list: [() => callBrainSkills('list', { query: { scope: 'project' } }), ['brains_skills_list']],
  get: [
    () => callBrainSkills('get', { query: { name: 'demo', scope: 'project' } }),
    ['brains_skills_get'],
  ],
  replace: [
    () =>
      callBrainSkills('replace', {
        body: {
          scope: 'project',
          name: 'demo',
          frontmatter: { name: 'demo', description: 'Demo skill.' },
          body: 'Do the demo.',
        },
      }),
    ['brains_skills_replace'],
  ],
  update: [
    () => callBrainSkills('update', { body: { scope: 'project', name: 'demo', body: 'New text' } }),
    ['brains_skills_update'],
  ],
  move: [
    () =>
      callBrainSkills('move', { body: { scope: 'project', fromName: 'demo', toName: 'demo-2' } }),
    ['brains_skills_rename'],
  ],
  delete: [
    () => callBrainSkills('delete', { query: { name: 'demo', scope: 'project' } }),
    ['brains_skills_get', 'brains_folders_lookup', 'brains_skills_delete'],
  ],
  fileGet: [
    () =>
      callBrainSkills('fileGet', { query: { scope: 'project', name: 'demo', path: 'notes.md' } }),
    ['brains_documents_content_lookup', 'brains_skills_get'],
  ],
  filePut: [
    () =>
      callBrainSkills('filePut', {
        body: { scope: 'project', name: 'demo', path: 'notes.md', content: 'Notes.' },
      }),
    ['brains_documents_content_lookup', 'brains_documents_content_write', 'brains_skills_get'],
  ],
  fileDelete: [
    () =>
      callBrainSkills('fileDelete', {
        query: { scope: 'project', name: 'demo', path: 'notes.md' },
      }),
    ['brains_documents_lookup', 'brains_documents_delete', 'brains_skills_get'],
  ],
  fileMove: [
    () =>
      callBrainSkills('fileMove', {
        body: { scope: 'project', name: 'demo', from: 'a.md', to: 'b.md' },
      }),
    ['brains_documents_lookup', 'brains_documents_move', 'brains_skills_get'],
  ],
  moveToAgents: [
    () =>
      callBrainSkills('moveToAgents', {
        body: { scope: 'project', name: 'demo', source: 'agents' },
      }),
    ['brains_skills_moveToAgents'],
  ],
  duplicate: [
    () =>
      callBrainSkills('duplicate', {
        body: { scope: 'project', name: 'demo', toName: 'demo-copy-1' },
      }),
    ['brains_skills_duplicate'],
  ],
  import: [
    () =>
      callBrainSkills('import', {
        body: { scope: 'project', source: 'acme/tools', skill: 'demo' },
      }),
    ['brains_skills_import'],
  ],
  importEach: [
    () =>
      callBrainSkills('importEach', {
        body: { scope: 'project', source: 'acme/tools', skills: ['demo'] },
      }),
    ['brains_skills_import'],
  ],
  reimportEach: [
    () => callBrainSkills('reimportEach', { body: { scope: 'project', names: ['demo'] } }),
    ['brains_skills_reimport'],
  ],
  resolveRef: [
    () =>
      callBrainSkills('resolveRef', { query: { ref: 'demo', scope: 'project', from: 'other' } }),
    ['brains_skills_get'],
  ],
};

const FOUND = {
  items: [{ name: 'demo', source: 'acme/tools', description: null, installs: 3 }],
  degraded: false,
};
const CARD = { title: 'Demo', description: null, image: null, listingUrl: null };
const QUOTED_SKILL_MD =
  '---\nname: "pdf"\ndescription: >-\n  Fills PDF\n  forms.\n---\nname: body-line\n';

describe('brain API operations', () => {
  const fetchSpy = vi.fn<typeof fetch>(async () => Response.json({}));

  beforeEach(() => {
    runtime.brainRuntime = true;
    vi.stubGlobal('fetch', fetchSpy);
    publishListedDocuments([
      'plan.md',
      'a.md',
      'notes/a.md',
      'Untitled.md',
      'notes/index.md',
      'notes/huge.md',
    ]);
  });

  afterEach(() => {
    __resetPageListCacheForTests();
    presentPendingBrain(null);
    vi.unstubAllGlobals();
    connection.failure = undefined;
    accountConnection.real = false;
    accountConnection.failure = undefined;
    takeCalls();
  });

  function answerEveryOperation() {
    const all = doubles(brains);
    for (const double of all)
      double.mockResolvedValue({
        ...brainSkill('demo', { files: [] }),
        skill: brainSkill('demo'),
        items: [],
        nextCursor: null,
        etag: null,
        hostAliases: {},
        outcome: 'created',
        created: false,
        existed: true,
        document: planMetadata('notes/a.md'),
        folder: { kind: 'folder', id: FOLDER_ID, path: 'notes' },
        links: NO_LINKS,
        trashEntry: null,
        moved: false,
        symlinkedHosts: [],
      });
    brains.documents.lookup.mockImplementation(async ({ path }) => planMetadata(path));
    brains.folders.lookup.mockImplementation(async ({ path }) => ({
      kind: 'folder',
      id: FOLDER_ID,
      path,
    }));
    onTestFinished(() => {
      for (const double of all) double.mockReset();
    });
  }

  it('sends each brain file operation to the /v1 operations that carry it', async () => {
    answerEveryOperation();
    const reached: Record<string, (string | undefined)[]> = {};
    for (const operation of Object.keys(FILE_REQUESTS) as BrainFileOperation[]) {
      const response = await callFile(operation);
      expect(response.ok, operation).toBe(true);
      expect(fetchSpy, operation).not.toHaveBeenCalled();
      reached[operation] = takeCalls()
        .map((called) => operationIds.get(called))
        .sort();
    }
    expect(reached).toEqual(
      Object.fromEntries(
        Object.entries(FILE_REQUESTS).map(([operation, [, reaches]]) => [
          operation,
          [...reaches].sort(),
        ]),
      ),
    );
  });

  it('sends each brain skill operation to the /v1 operations that carry it', async () => {
    answerEveryOperation();
    const reached: Record<string, (string | undefined)[]> = {};
    for (const [operation, [send]] of Object.entries(SKILL_REQUESTS)) {
      const response = await send();
      expect(response.ok, operation).toBe(true);
      expect(fetchSpy, operation).not.toHaveBeenCalled();
      reached[operation] = takeCalls()
        .map((called) => operationIds.get(called))
        .sort();
    }
    expect(reached).toEqual(
      Object.fromEntries(
        Object.entries(SKILL_REQUESTS).map(([operation, [, reaches]]) => [
          operation,
          [...reaches].sort(),
        ]),
      ),
    );
  });

  it.each([
    [
      'search',
      { q: 'demo' },
      '/v1/skill-registry/search?query=demo&limit=30',
      FOUND,
      {
        items: [
          {
            id: 'acme/tools/demo',
            name: 'demo',
            source: 'acme/tools',
            description: '',
            installs: 3,
            publisher: 'acme',
          },
        ],
        backend: 'skills.sh',
        degraded: false,
      },
    ],
    [
      'card',
      { source: 'acme/tools', name: 'demo' },
      '/v1/skill-registry/skill?source=acme%2Ftools&name=demo',
      CARD,
      {
        ...CARD,
        description: '',
        sourceKind: 'github',
        sourceUrl: 'https://github.com/acme/tools',
      },
    ],
    [
      'content',
      { source: 'acme/tools', name: 'demo' },
      '/v1/skill-registry/skill?source=acme%2Ftools&name=demo&includeContent=true',
      { ...CARD, files: [{ path: 'SKILL.md', text: '---\nname: demo\n---\n' }] },
      { name: 'demo', description: null, skillMd: '---\nname: demo\n---\n', files: [] },
    ],
    [
      'search',
      { q: 'docs' },
      '/v1/skill-registry/search?query=docs&limit=30',
      {
        items: [{ name: 'guide', source: 'docs.example.com', description: null, installs: null }],
        degraded: false,
      },
      {
        items: [
          {
            id: 'docs.example.com/guide',
            name: 'guide',
            source: 'docs.example.com',
            description: '',
            installs: null,
            publisher: null,
          },
        ],
        backend: 'skills.sh',
        degraded: false,
      },
    ],
    [
      'content',
      { source: 'acme/tools', name: 'pdf' },
      '/v1/skill-registry/skill?source=acme%2Ftools&name=pdf&includeContent=true',
      {
        ...CARD,
        description: 'A listing blurb.',
        files: [
          { path: 'SKILL.md', text: QUOTED_SKILL_MD },
          { path: 'references/guide.md', text: 'Guide.' },
        ],
      },
      {
        name: 'pdf',
        description: 'Fills PDF forms.',
        skillMd: QUOTED_SKILL_MD,
        files: [{ relPath: 'references/guide.md', content: 'Guide.' }],
      },
    ],
    [
      'discover',
      { source: 'acme/tools' },
      '/v1/skill-registry/discover?source=acme%2Ftools',
      { items: [] },
      { skills: [] },
    ],
  ] as const)(
    'browses the registry %s read with account authentication without opening a brain',
    async (read, query, expected, reply, answer) => {
      accountConnection.real = true;
      vi.stubGlobal('window', {
        location: { origin: 'https://cloud.test', protocol: 'https:', pathname: '/projects/p1/' },
      });
      connection.failure = new BrainApiUnavailableError('no-project-id');
      fetchSpy.mockResolvedValueOnce(Response.json(reply));
      const response = await readSkillRegistry(read, query);

      expect(response.ok).toBe(true);
      expect(await response.json()).toEqual(answer);
      expect(fetchSpy).toHaveBeenCalledExactlyOnceWith(
        `https://cloud.test${expected}`,
        expect.objectContaining({ method: 'GET', credentials: 'same-origin' }),
      );
    },
  );

  it("browses the global registry from a Desktop Cloud brain window as the brain's account, through the local endpoint", async () => {
    accountConnection.real = true;
    connection.failure = new BrainApiUnavailableError('no-project-id');
    const server = parseCloudServer('https://cloud.test') ?? expect.unreachable('server parses');
    const endpoint = createLocalEndpointStandIn();
    installClients(
      createDesktopClients({
        cloudServer: server,
        ...endpoint.inputs,
        fetch: fetchSpy,
        backgroundHost: { status: async () => null, onStatus: () => () => undefined },
      }),
    );
    vi.stubGlobal('window', {
      location: { protocol: 'file:', origin: 'file://', pathname: '/index.html' },
      okDesktop: {},
    });
    enterBrain({
      brain: {
        host: 'cloud',
        account: { server, accountId: 'account-a' },
        workspaceId: 'wsp_atlas',
        brainId:
          parseCloudBrainId('abcdef01-2345-4234-8234-123456789012') ??
          expect.unreachable('brain id parses'),
      },
      name: 'Atlas',
    });
    onTestFinished(() => switchBrainScope({ brainPath: null }));
    fetchSpy.mockResolvedValueOnce(Response.json(FOUND));
    const response = await readSkillRegistry('search', { q: 'demo' });

    expect(response.ok).toBe(true);
    expect(fetchSpy).toHaveBeenCalledExactlyOnceWith(
      `${endpoint.address?.origin}/v1/skill-registry/search?query=demo&limit=30`,
      expect.objectContaining({ credentials: 'omit', headers: expect.any(Headers) }),
    );
    const [, init] = fetchSpy.mock.calls[0];
    const headers = new Headers(init?.headers);
    expect(headers.get(CLOUD_REQUEST_HEADER.expectedPrincipalId)).toBe('account-a');
    expect(headers.get(LOCAL_ENDPOINT_CAPABILITY_HEADER)).toBe(endpoint.address?.capability);
  });

  it('browses the registry on a local host through its own account API', async () => {
    accountConnection.real = true;
    vi.stubGlobal('window', {
      location: { origin: 'http://localhost:5173', protocol: 'http:', pathname: '/' },
    });
    fetchSpy.mockResolvedValueOnce(Response.json(FOUND));
    const response = await readSkillRegistry('search', { q: 'demo' });

    expect(response.ok).toBe(true);
    expect(fetchSpy).toHaveBeenCalledExactlyOnceWith(
      'http://localhost:5173/v1/skill-registry/search?query=demo&limit=30',
      expect.objectContaining({ method: 'GET', credentials: 'same-origin' }),
    );
  });

  it('maps a missing account client to the standard offline failure and logs the missing client once', async () => {
    resetBrainApiReportsForTests();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    vi.stubGlobal('window', {
      location: { origin: 'https://cloud.test', protocol: 'https:', pathname: '/projects/p1/' },
    });

    for (let attempt = 0; attempt < 2; attempt++) {
      const failure = await readSkillRegistry('search', { q: 'demo' }).catch(
        (error: unknown) => error,
      );
      expect(failure).toMatchObject({
        message: "You're offline or can't reach the cloud. Reconnect and try again.",
        cause: { name: 'ProjectApiUnavailableError', reason: 'no-client' },
      });
    }
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      JSON.stringify({ event: 'brain-api-unavailable', reason: 'no-client' }),
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('preserves unexpected account connection errors instead of treating them as missing credentials', async () => {
    vi.stubGlobal('window', {
      location: { origin: 'https://cloud.test', protocol: 'https:', pathname: '/projects/p1/' },
    });
    const failure = new RangeError('A client implementation defect');
    accountConnection.failure = failure;
    await expect(readSkillRegistry('search', { q: 'demo' })).rejects.toBe(failure);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('keeps an account authorization refusal on registry browsing', async () => {
    accountConnection.real = true;
    vi.stubGlobal('window', {
      location: { origin: 'https://cloud.test', protocol: 'https:', pathname: '/projects/p1/' },
    });
    fetchSpy.mockResolvedValueOnce(
      Response.json({ code: 'UNAUTHORIZED', message: 'Sign in required.' }, { status: 401 }),
    );

    const response = await readSkillRegistry('search', { q: 'demo' });

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({
      type: 'urn:openknowledge:error:auth-failed',
      title: 'Sign in required.',
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('keeps account registry rate-limit metadata on the response', async () => {
    accountConnection.real = true;
    vi.stubGlobal('window', {
      location: { origin: 'https://cloud.test', protocol: 'https:', pathname: '/projects/p1/' },
    });
    fetchSpy.mockResolvedValueOnce(
      Response.json(
        {
          code: 'TOO_MANY_REQUESTS',
          message: 'Skill registry read limit reached. Retry shortly.',
        },
        { status: 429, headers: { 'Retry-After': '17' } },
      ),
    );

    const response = await readSkillRegistry('content', { source: 'acme/tools', name: 'demo' });

    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toBe('17');
    expect(await response.json()).toMatchObject({
      type: 'urn:openknowledge:error:rate-limited',
      title: 'Skill registry read limit reached. Retry shortly.',
      status: 429,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('keeps retry guidance local to concurrent account registry requests', async () => {
    accountConnection.real = true;
    vi.stubGlobal('window', {
      location: { origin: 'https://cloud.test', protocol: 'https:', pathname: '/projects/p1/' },
    });
    const first = Promise.withResolvers<Response>();
    const second = Promise.withResolvers<Response>();
    const firstStarted = Promise.withResolvers<void>();
    const secondStarted = Promise.withResolvers<void>();
    fetchSpy
      .mockImplementationOnce(() => {
        firstStarted.resolve();
        return first.promise;
      })
      .mockImplementationOnce(() => {
        secondStarted.resolve();
        return second.promise;
      });

    const firstRequest = readSkillRegistry('search', { q: 'first' });
    const secondRequest = readSkillRegistry('search', { q: 'second' });
    await Promise.all([firstStarted.promise, secondStarted.promise]);
    const body = { code: 'TOO_MANY_REQUESTS', message: 'Registry limit reached.' };
    first.resolve(Response.json(body, { status: 429, headers: { 'Retry-After': '17' } }));
    second.resolve(Response.json(body, { status: 429, headers: { 'Retry-After': '42' } }));
    const responses = await Promise.all([firstRequest, secondRequest]);

    expect(responses.map((response) => response.status)).toEqual([429, 429]);
    expect(responses.map((response) => response.headers.get('Retry-After'))).toEqual(['17', '42']);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('calls the /v1 operation without the agent identity fields', async () => {
    brains.folders.create.mockResolvedValue({ kind: 'folder', id: FOLDER_ID, path: 'notes' });
    const response = await callBrainFiles('createFolder', {
      body: { path: 'notes', agentId: 'a1', summary: 'Add notes' },
    });
    expect(brains.folders.create).toHaveBeenCalledWith(
      { params: { brainId: 'p1' }, body: { path: 'notes', summary: 'Add notes' } },
      {},
    );
    expect(await response.json()).toEqual({ path: 'notes' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('preserves the create-only condition when creating a blank brain skill', async () => {
    brains.skills.replace.mockResolvedValueOnce(brainSkill('demo'));
    const body = {
      name: 'demo',
      createOnly: true,
      frontmatter: { name: 'demo', description: 'Demo skill.' },
      body: '',
    };
    const response = await callBrainSkills('replace', { body });
    expect(response.ok).toBe(true);
    expect(brains.skills.replace).toHaveBeenCalledWith({ brainId: 'p1', ...body }, {});
  });

  it.each([
    { body: '' },
    { frontmatter: { description: 'New' } },
    { body: 'New text', frontmatter: { description: 'New' } },
  ])('sends a partial brain skill edit through PATCH with %j', async (edit) => {
    brains.skills.update.mockResolvedValueOnce(brainSkill('demo'));
    const response = await callBrainSkills('update', { body: { name: 'demo', ...edit } });
    expect(response.ok).toBe(true);
    expect(brains.skills.update).toHaveBeenCalledWith({ brainId: 'p1', name: 'demo', ...edit }, {});
  });

  it('lists each brain skill and each of its forks at the internal project level, and reads one from its raw SKILL.md', async () => {
    brains.skills.list.mockResolvedValue({
      items: [
        brainSkill('demo'),
        brainSkill('forked', {
          forks: [{ host: 'claude', path: '.claude/skills/forked/SKILL.md', description: null }],
        }),
      ],
      nextCursor: null,
      etag: null,
      hostAliases: {},
    });
    brains.skills.get.mockResolvedValue(
      brainSkill('demo', {
        description: 'Demo skill',
        files: [
          { path: 'SKILL.md', text: '---\nname: demo\ndescription: Demo skill\n---\nUse it.' },
        ],
      }),
    );
    onTestFinished(() => {
      brains.skills.list.mockReset();
      brains.skills.get.mockReset();
    });

    const listed = SkillsListResponseSchema.parse(await (await callBrainSkills('list')).json());
    expect(listed.skills.map(({ name, scope, path }) => [name, scope, path])).toEqual([
      ['demo', 'project', '.agents/skills/demo/SKILL.md'],
      ['forked', 'project', '.agents/skills/forked/SKILL.md'],
      ['forked', 'project', '.claude/skills/forked/SKILL.md'],
    ]);
    const read = await (await callBrainSkills('get', { query: { name: 'demo' } })).json();
    expect(read).toEqual({
      skill: {
        name: 'demo',
        scope: 'project',
        path: '.agents/skills/demo/SKILL.md',
        frontmatter: { name: 'demo', description: 'Demo skill' },
        body: 'Use it.',
        files: [],
      },
    });
    expect(brains.skills.get).toHaveBeenCalledWith(
      { brainId: 'p1', name: 'demo', includeContent: true },
      {},
    );
  });

  it('lists every page of the brain skills, a hundred at a time, and reads them again when the skills change between pages', async () => {
    const page = (names: string[], nextCursor: string | null, etag: string) => ({
      items: names.map((name) => brainSkill(name)),
      nextCursor,
      etag,
      hostAliases: {},
    });
    brains.skills.list
      .mockResolvedValueOnce(page(['alpha'], 'after-alpha', 'v1'))
      .mockResolvedValueOnce(page(['beta'], null, 'v2'))
      .mockResolvedValueOnce(page(['alpha'], 'after-alpha', 'v2'))
      .mockResolvedValueOnce(page(['beta', 'gamma'], null, 'v2'));
    onTestFinished(() => brains.skills.list.mockReset());

    const listed = SkillsListResponseSchema.parse(await (await callBrainSkills('list')).json());
    expect(listed.skills.map(({ name }) => name)).toEqual(['alpha', 'beta', 'gamma']);
    expect(listed.revision).toBe('v2');
    expect(brains.skills.list.mock.calls.map(([input]) => input)).toEqual([
      { brainId: 'p1', cursor: undefined, limit: 100 },
      { brainId: 'p1', cursor: 'after-alpha', limit: 100 },
      { brainId: 'p1', cursor: undefined, limit: 100 },
      { brainId: 'p1', cursor: 'after-alpha', limit: 100 },
    ]);
  });

  it('stops reading the skills again once they keep changing between pages, and answers them with no revision', async () => {
    let reads = 0;
    brains.skills.list.mockImplementation(async () => {
      reads += 1;
      if (reads > 20) throw new Error('the skill list was read again without end');
      return {
        items: [brainSkill(reads % 2 === 1 ? 'alpha' : 'beta')],
        nextCursor: reads % 2 === 1 ? 'after-alpha' : null,
        etag: `v${reads}`,
        hostAliases: {},
      };
    });
    onTestFinished(() => brains.skills.list.mockReset());

    const listed = SkillsListResponseSchema.parse(await (await callBrainSkills('list')).json());
    expect(listed.skills.map(({ name }) => name)).toEqual(['alpha', 'beta']);
    expect(listed.revision).toBeUndefined();
  });

  it('refuses a skill list page that carries no nextCursor rather than reading it as the last page', async () => {
    brains.skills.list.mockResolvedValue({
      items: [brainSkill('alpha')],
      etag: null,
      hostAliases: {},
    });
    onTestFinished(() => brains.skills.list.mockReset());

    await expect(callBrainSkills('list')).rejects.toThrow(
      "This version of OpenKnowledge cannot read the server's answer.",
    );
  });

  it('discards a new page for good, past the trash, with the body the file tree sends', async () => {
    brains.documents.delete.mockResolvedValue({
      document: planMetadata('Untitled.md'),
      trashEntry: null,
    });
    const response = await callBrainFiles('deleteItem', {
      body: { kind: 'file', path: 'Untitled.md', permanent: true, agentId: 'a1' },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ deletedPaths: ['Untitled.md'], trashEntryId: null });
    expect(brains.documents.delete).toHaveBeenCalledWith(
      { params: { brainId: 'p1', documentId: PLAN_ID }, query: { permanent: true } },
      {},
    );
  });

  it('deletes into the trash when the file tree does not ask for a permanent delete', async () => {
    brains.documents.delete.mockResolvedValue({
      document: planMetadata('notes/a.md'),
      trashEntry: { id: 'trash-1', expiresAt: '2026-12-13T00:00:00.000Z' },
    });
    const response = await callBrainFiles('deleteItem', {
      body: { kind: 'file', path: 'notes/a.md', permanent: false },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      deletedPaths: ['notes/a.md'],
      trashEntryId: 'trash-1',
      trashEntryExpiresAt: '2026-12-13T00:00:00.000Z',
    });
    expect(brains.documents.delete).toHaveBeenCalledWith(
      { params: { brainId: 'p1', documentId: PLAN_ID }, query: {} },
      {},
    );
  });

  it('keeps Undo available for an unfamiliar trash kind with a valid receipt', async () => {
    const deletedAt = '2026-12-13T00:00:00.000Z';
    const expiresAt = '2026-12-20T00:00:00.000Z';
    brains.documents.delete.mockResolvedValue({
      document: planMetadata('notes/a.md'),
      trashEntry: {
        kind: 'unknown',
        raw: {
          kind: 'bundle',
          id: 'trash-bundle',
          path: 'notes/a.md',
          fileCount: 2,
          bytes: null,
          createdAt: deletedAt,
          deletedAt,
          expiresAt,
        },
      },
    });
    const response = await callBrainFiles('deleteItem', {
      body: { kind: 'file', path: 'notes/a' },
    });
    expect(await response.json()).toMatchObject({
      trashEntryId: 'trash-bundle',
      trashEntryExpiresAt: expiresAt,
    });
  });

  it('moves the document a rename names by its ID without looking up its path', async () => {
    brains.documents.move.mockResolvedValueOnce({
      document: planMetadata('notes/b.md'),
      links: {
        rewritten: [{ document: planMetadata('notes/index.md'), rewrites: 2 }],
        skipped: [{ document: planMetadata('notes/huge.md'), reason: 'too_large' }],
        incomplete: null,
      },
    });

    const response = await callBrainFiles('moveItem', {
      body: { kind: 'file', id: PLAN_ID, fromPath: 'notes/a.md', toPath: 'notes/b.md' },
    });

    const receipt = await response.json();
    expect(receipt).toEqual({
      renamed: [{ fromPath: 'notes/a.md', toPath: 'notes/b.md' }],
      renamedAssets: [],
      rewrittenDocs: [{ path: 'notes/index.md', rewrites: 2 }],
      skippedDocs: [{ path: 'notes/huge.md', reason: 'too_large' }],
      linksNotRewritten: null,
    });
    expect(RenamePathReceiptSchema.safeParse(receipt).success).toBe(true);
    expect(brains.documents.move).toHaveBeenCalledWith(
      { params: { brainId: 'p1', documentId: PLAN_ID }, body: { path: 'notes/b.md' } },
      {},
    );
    expect(brains.documents.lookup).not.toHaveBeenCalled();
  });

  it('ignores unsolicited descendants in the folder move response', async () => {
    brains.folders.lookup.mockResolvedValueOnce({ kind: 'folder', id: FOLDER_ID, path: 'notes' });
    brains.folders.move.mockResolvedValueOnce({
      folder: { kind: 'folder', id: FOLDER_ID, path: 'archive/notes' },
      links: NO_LINKS,
      moved: [
        { fromPath: 'notes/plan.md', file: planMetadata('archive/notes/plan.md') },
        { fromPath: 'notes/plan.mdx', file: planMetadata('archive/notes/plan.mdx') },
        { fromPath: 'notes/solo.md', file: planMetadata('archive/notes/solo.md') },
      ],
    });

    const response = await callBrainFiles('moveItem', {
      body: { kind: 'folder', fromPath: 'notes', toPath: 'archive/notes' },
    });

    expect((await response.json()).renamed).toEqual([]);
  });

  it('handles a folder move without requesting descendants', async () => {
    brains.folders.lookup.mockResolvedValueOnce({ kind: 'folder', id: FOLDER_ID, path: 'notes' });
    brains.folders.move.mockResolvedValueOnce({
      folder: { kind: 'folder', id: FOLDER_ID, path: 'archive/notes' },
      links: { rewritten: [], skipped: [], incomplete: { reason: 'too_many_linking_documents' } },
    });

    const response = await callBrainFiles('moveItem', {
      body: { kind: 'folder', fromPath: 'notes', toPath: 'archive/notes' },
    });

    const receipt = await response.json();
    expect(receipt).toEqual({
      renamed: [],
      renamedAssets: [],
      rewrittenDocs: [],
      skippedDocs: [],
      linksNotRewritten: { reason: 'too_many_linking_documents' },
    });
    expect(RenamePathReceiptSchema.safeParse(receipt).success).toBe(true);
    expect(brains.folders.lookup).toHaveBeenCalledWith({ brainId: 'p1', path: 'notes' }, {});
    expect(brains.folders.move).toHaveBeenCalledWith(
      {
        params: { brainId: 'p1', folderId: FOLDER_ID },
        body: { path: 'archive/notes' },
      },
      {},
    );
  });

  it('handles a folder delete without requesting descendants', async () => {
    brains.folders.delete.mockResolvedValueOnce({
      folder: { kind: 'folder', id: FOLDER_ID, path: 'notes' },
      trashEntry: { id: 'trash-2', expiresAt: '2026-12-18T00:00:00.000Z' },
    });

    const response = await callBrainFiles('deleteItem', {
      body: { kind: 'folder', id: FOLDER_ID, path: 'notes' },
    });

    expect(await response.json()).toEqual({
      deletedPaths: [],
      trashEntryId: 'trash-2',
      trashEntryExpiresAt: '2026-12-18T00:00:00.000Z',
    });
    expect(brains.files.list).not.toHaveBeenCalled();
    expect(brains.folders.delete).toHaveBeenCalledWith(
      { params: { brainId: 'p1', folderId: FOLDER_ID }, query: {} },
      {},
    );
  });

  it('handles a folder copy without requesting descendants', async () => {
    const copyId = generateResourceId('folder');
    brains.folders.duplicate.mockResolvedValueOnce({
      folder: { kind: 'folder', id: copyId, path: 'notes copy', hasChildren: true },
    });

    const response = await callBrainFiles('duplicateItem', {
      body: { kind: 'folder', id: FOLDER_ID, path: 'notes' },
    });

    expect(await response.json()).toEqual({
      kind: 'folder',
      path: 'notes copy',
      folderId: copyId,
      hasChildren: true,
      duplicatedPaths: [],
    });
    expect(brains.folders.duplicate).toHaveBeenCalledWith(
      { params: { brainId: 'p1', folderId: FOLDER_ID }, body: {} },
      {},
    );
  });

  it('deletes a link through the link route, never what it points to', async () => {
    brains.symlinks.delete.mockResolvedValueOnce({});

    const response = await callBrainFiles('deleteItem', {
      body: { kind: 'file', path: 'notes/link.md', symlinkId: SYMLINK_ID },
    });

    expect(await response.json()).toEqual({ deletedPaths: [], trashEntryId: null });
    expect(brains.symlinks.delete).toHaveBeenCalledWith(
      { params: { brainId: 'p1', symlinkId: SYMLINK_ID } },
      {},
    );
    expect(brains.documents.delete).not.toHaveBeenCalled();
  });

  describe('a folder named without an ID whose path a link now holds', () => {
    const stamps = { createdAt: '2026-12-06T00:00:00.000Z', updatedAt: '2026-12-06T00:00:00.000Z' };
    const folder = (path: string, id = generateResourceId('folder')) => ({
      kind: 'folder',
      id,
      path,
    });
    const symlink = (path: string) => ({
      kind: 'symlink',
      id: SYMLINK_ID,
      path,
      linkTarget: '../archive/real',
      resolved: { kind: 'folder', folderId: FOLDER_ID },
      ...stamps,
    });

    function serveFolders(
      lookups: Readonly<Record<string, ReturnType<typeof folder>>>,
      links: Readonly<Record<string, readonly ReturnType<typeof symlink>[]>>,
    ) {
      brains.folders.lookup.mockImplementation(async ({ path }) => {
        const found = lookups[path];
        if (found === undefined)
          throw await refused(404, 'Folder not found', { resource: 'folder' });
        return found;
      });
      brains.files.list.mockImplementation(async ({ query }) => ({
        status: 200,
        headers: {},
        body: {
          items:
            query?.kind?.includes('symlink') === true ? (links[query.folderPath ?? ''] ?? []) : [],
          nextCursor: null,
        },
      }));
      onTestFinished(() => {
        brains.folders.lookup.mockReset();
        brains.files.list.mockReset();
      });
    }

    const LINK_AT_PATH = () =>
      serveFolders(
        { 'docs/notes': folder('archive/real', FOLDER_ID), docs: folder('docs') },
        { docs: [symlink('docs/notes')] },
      );

    it('deletes the link, not the folder it points to', async () => {
      LINK_AT_PATH();
      brains.symlinks.delete.mockResolvedValueOnce({});

      const response = await callBrainFiles('deleteItem', {
        body: { kind: 'folder', path: 'docs/notes' },
      });

      expect(await response.json()).toEqual({ deletedPaths: [], trashEntryId: null });
      expect(brains.symlinks.delete).toHaveBeenCalledWith(
        { params: { brainId: 'p1', symlinkId: SYMLINK_ID } },
        {},
      );
      expect(brains.folders.delete).not.toHaveBeenCalled();
    });

    it.each([
      ['moveItem', { fromPath: 'docs/notes', toPath: 'docs/moved' }],
      ['duplicateItem', { path: 'docs/notes' }],
    ])('refuses %s, with nothing sent', async (route, fields) => {
      LINK_AT_PATH();
      const response = await sendFileAction(route, { kind: 'folder', ...fields });

      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        type: 'urn:openknowledge:error:symlink-refused',
      });
      expect(brains.folders.move).not.toHaveBeenCalled();
      expect(brains.folders.duplicate).not.toHaveBeenCalled();
    });

    it('deletes a link inside a linked folder, which the listing names under the real folder', async () => {
      serveFolders(
        { 'alias/team': folder('archive/real', FOLDER_ID), alias: folder('docs') },
        { docs: [symlink('docs/team')] },
      );
      brains.symlinks.delete.mockResolvedValueOnce({});

      await callBrainFiles('deleteItem', { body: { kind: 'folder', path: 'alias/team' } });

      expect(brains.symlinks.delete).toHaveBeenCalledWith(
        { params: { brainId: 'p1', symlinkId: SYMLINK_ID } },
        {},
      );
      expect(brains.folders.delete).not.toHaveBeenCalled();
    });

    it('sends nothing when the path leads somewhere else and no link is there', async () => {
      serveFolders(
        { 'docs/notes': folder('archive/real', FOLDER_ID), docs: folder('docs') },
        { docs: [] },
      );

      const sent = await callBrainFiles('deleteItem', {
        body: { kind: 'folder', path: 'docs/notes' },
      }).then(
        (response) => ({ response }),
        (error: unknown) => ({ error }),
      );

      if (!('error' in sent)) expect.unreachable('the delete answered');
      expect(thrownWriteMayHaveApplied(sent.error)).toBe(false);
      expect(brains.folders.delete).not.toHaveBeenCalled();
      expect(brains.symlinks.delete).not.toHaveBeenCalled();
    });

    it('deletes the real folder a path reaches through a linked parent', async () => {
      serveFolders(
        { 'alias/sub': folder('docs/sub', FOLDER_ID), alias: folder('docs') },
        { docs: [] },
      );
      brains.folders.delete.mockResolvedValueOnce({
        folder: folder('docs/sub', FOLDER_ID),
        trashEntry: null,
        deleted: [],
      });

      await callBrainFiles('deleteItem', { body: { kind: 'folder', path: 'alias/sub' } });

      expect(brains.folders.delete).toHaveBeenCalledWith(
        expect.objectContaining({ params: { brainId: 'p1', folderId: FOLDER_ID } }),
        {},
      );
      expect(brains.symlinks.delete).not.toHaveBeenCalled();
    });
  });

  it.each([
    ['moveItem', { fromPath: 'notes/link.md', toPath: 'b.md' }],
    ['duplicateItem', { path: 'notes/link.md' }],
  ])('refuses %s for a link, with nothing sent', async (route, fields) => {
    const response = await sendFileAction(route, {
      kind: 'file',
      symlinkId: SYMLINK_ID,
      ...fields,
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      type: 'urn:openknowledge:error:symlink-refused',
      title: 'A link can only be deleted. Move or copy what it points to instead.',
    });
    for (const sent of [
      brains.documents.move,
      brains.folders.move,
      brains.assets.move,
      brains.documents.duplicate,
      brains.folders.duplicate,
      brains.assets.duplicate,
      brains.documents.lookup,
    ])
      expect(sent).not.toHaveBeenCalled();
  });

  it('reports a file change whose read before the write failed as never sent, with nothing written', async () => {
    const settled = (answer: Promise<Response>) =>
      answer.then(
        (response) => ({ response }),
        (error: unknown) => ({ error }),
      );
    onTestFinished(() => {
      brains.files.list.mockReset();
      brains.skills.get.mockReset();
      brains.documents.lookup.mockReset();
      brains.documents.lookup.mockImplementation(async ({ path }) => planMetadata(path));
    });
    brains.folders.lookup.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const folderDelete = await settled(
      callBrainFiles('deleteItem', { body: { kind: 'folder', path: 'notes' } }),
    );
    brains.skills.get.mockResolvedValue(brainSkill('demo'));
    brains.documents.lookup.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const skillFileDelete = await settled(
      callBrainSkills('fileDelete', { query: { scope: 'project', name: 'demo', path: 'a.md' } }),
    );

    for (const sent of [folderDelete, skillFileDelete]) {
      if (!('error' in sent)) expect.unreachable('the change answered');
      expect(thrownWriteMayHaveApplied(sent.error)).toBe(false);
    }
    expect(brains.folders.delete).not.toHaveBeenCalled();
    expect(brains.documents.delete).not.toHaveBeenCalled();
    expect(brains.assets.delete).not.toHaveBeenCalled();
  });

  it('answers that a skill file was not there when the folder that held it is gone too', async () => {
    onTestFinished(() => {
      brains.files.list.mockReset();
      brains.skills.get.mockReset();
      brains.documents.lookup.mockReset();
      brains.documents.lookup.mockImplementation(async ({ path }) => planMetadata(path));
    });
    brains.skills.get.mockResolvedValue(brainSkill('demo'));
    brains.documents.lookup.mockRejectedValueOnce(
      await refused(404, 'Document not found.', { resource: 'document' }),
    );
    brains.files.list.mockRejectedValueOnce(
      await refused(404, 'Folder not found', { resource: 'folder' }),
    );

    const response = await callBrainSkills('fileDelete', {
      query: { scope: 'project', name: 'demo', path: 'gone/a.md' },
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ existed: false });
    expect(brains.documents.delete).not.toHaveBeenCalled();
    expect(brains.assets.delete).not.toHaveBeenCalled();
  });

  it('passes on a refusal for the whole brain rather than answering that a skill file was not there', async () => {
    onTestFinished(() => {
      brains.files.list.mockReset();
      brains.skills.get.mockReset();
      brains.documents.lookup.mockReset();
      brains.documents.lookup.mockImplementation(async ({ path }) => planMetadata(path));
    });
    brains.skills.get.mockResolvedValue(brainSkill('demo'));
    brains.documents.lookup.mockRejectedValueOnce(
      await refused(404, 'Document not found.', { resource: 'document' }),
    );
    brains.files.list.mockRejectedValueOnce(
      await refused(404, 'Brain not found', { resource: 'brain' }),
    );

    const response = await callBrainSkills('fileDelete', {
      query: { scope: 'project', name: 'demo', path: 'gone/a.md' },
    });

    expect(response.status).toBe(404);
    expect(brains.documents.delete).not.toHaveBeenCalled();
    expect(brains.assets.delete).not.toHaveBeenCalled();
  });

  it('answers a change to an attachment or skill file that is gone as not found, naming it', async () => {
    onTestFinished(() => {
      brains.files.list.mockReset();
      brains.skills.get.mockReset();
      brains.documents.lookup.mockReset();
      brains.documents.lookup.mockImplementation(async ({ path }) => planMetadata(path));
    });
    const emptyFolder = { status: 200, headers: {}, body: { items: [], nextCursor: null } };
    brains.files.list.mockResolvedValue(emptyFolder);
    const attachmentDelete = await callBrainFiles('deleteItem', {
      body: { kind: 'asset', path: 'notes/x.png' },
    });
    brains.skills.get.mockResolvedValue(brainSkill('demo'));
    brains.documents.lookup.mockRejectedValueOnce(
      await refused(404, 'Document not found.', { resource: 'document' }),
    );
    const skillFileMove = await callBrainSkills('fileMove', {
      body: { scope: 'project', name: 'demo', from: 'a.md', to: 'b.md' },
    });

    expect(attachmentDelete.status).toBe(404);
    expect(await attachmentDelete.json()).toMatchObject({
      type: 'urn:openknowledge:error:not-found',
      title: 'notes/x.png is no longer in this brain.',
    });
    expect(skillFileMove.status).toBe(404);
    expect(await skillFileMove.json()).toMatchObject({
      type: 'urn:openknowledge:error:not-found',
      title: 'a.md is no longer in this skill',
    });
    expect(brains.assets.delete).not.toHaveBeenCalled();
    expect(brains.documents.move).not.toHaveBeenCalled();
    expect(brains.assets.move).not.toHaveBeenCalled();
  });

  it('turns a refusal back into the problem body the editor reads', async () => {
    brains.documents.move.mockRejectedValue(
      await refused(409, 'A file named b already exists.', { reason: 'name_collision' }),
    );
    const response = await callBrainFiles('moveItem', {
      body: { kind: 'file', fromPath: 'a.md', toPath: 'b.md' },
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      type: 'urn:openknowledge:error:name-collision',
      title: 'A file named b already exists.',
      status: 409,
    });
  });

  it('answers a Brain call with the setup copy while the Brain is being set up, and calls the server once it is ready', async () => {
    brains.documents.move.mockReset();
    brains.documents.move.mockResolvedValue({ document: planMetadata('b.md'), links: NO_LINKS });
    const changes = recordDocumentsChanged();
    presentPendingBrain('p1');

    const pending = await callBrainFiles('moveItem', {
      body: { kind: 'file', fromPath: 'a.md', toPath: 'b.md' },
    });
    expect(pending.status).toBe(501);
    expect(await pending.json()).toEqual({
      type: 'urn:openknowledge:error:feature-disabled',
      title: 'Available when setup finishes.',
      status: 501,
    });
    expect(brains.documents.move).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();

    presentPendingBrain(null);
    expect(changes).toEqual([['files', 'backlinks', 'graph']]);
    const ready = await callBrainFiles('moveItem', {
      body: { kind: 'file', fromPath: 'a.md', toPath: 'b.md' },
    });
    expect(ready.status).toBe(200);
    expect(brains.documents.move).toHaveBeenCalledTimes(1);
  });

  it('names an upgrade refusal without blaming the request', async () => {
    brains.documents.move.mockRejectedValue(
      await refused(409, 'Update required.', {
        reason: 'client-outdated',
        minAppVersion: '2.0.0',
        appVersion: '1.0.0',
      }),
    );
    const response = await callBrainFiles('moveItem', {
      body: { kind: 'file', fromPath: 'a.md', toPath: 'b.md' },
    });
    expect(response.status).toBe(409);
    const problem = await response.json();
    expect(problem).toMatchObject({
      type: 'urn:openknowledge:error:client-outdated',
      title: 'Reload the page to keep working with this brain.',
      minAppVersion: '2.0.0',
      appVersion: '1.0.0',
    });
    expect(ProblemDetailsSchema.safeParse(problem).success).toBe(true);
  });

  it('keeps the stranded pages a refused asset move reports', async () => {
    brains.assets.move.mockRejectedValue(
      await refused(403, 'This action needs edit access.', {
        reason: 'permission',
        permission: 'can_edit',
        assetPath: 'img/b.png',
        strandedDocs: ['notes/a'],
      }),
    );
    const response = await callBrainFiles('moveItem', {
      body: { kind: 'asset', id: ASSET_ID, fromPath: 'img/a.png', toPath: 'img/b.png' },
    });
    expect(await response.json()).toEqual({
      type: 'urn:openknowledge:error:forbidden',
      title: EDIT_ACCESS_COPY,
      status: 403,
      permission: 'can_edit',
      assetPath: 'img/b.png',
      strandedDocs: ['notes/a'],
    });
  });

  it('names a missing document by its /api problem type', async () => {
    brains.documents.move.mockRejectedValue(
      await refused(404, 'Not found.', { resource: 'document' }),
    );
    const response = await callBrainFiles('moveItem', {
      body: { kind: 'file', fromPath: 'a.md', toPath: 'b.md' },
    });
    expect(await response.json()).toMatchObject({
      type: 'urn:openknowledge:error:document-not-found',
    });
  });

  it.each([
    ['edit', { permission: 'can_edit' }, EDIT_ACCESS_COPY],
    [
      'comment',
      { permission: 'can_comment' },
      'You can view this brain but not comment on it. Ask a brain Owner or Editor for edit access.',
    ],
    [
      'view',
      { permission: 'can_view' },
      "You don't have access to this brain. Ask a brain Owner or Editor for access.",
    ],
    ['Owner-only', { permission: 'can_delete' }, 'Only a brain Owner can do this.'],
    [
      'read-only workspace',
      { permission: 'can_edit', reasons: ['workspace_read_only'] },
      'This workspace is read-only until a workspace owner subscribes.',
    ],
    [
      'read-only workspace and role',
      { permission: 'can_edit', reasons: ['insufficient_role', 'workspace_read_only'] },
      EDIT_ACCESS_COPY,
    ],
    [
      'role in a workspace in good standing',
      { permission: 'can_edit', reasons: ['insufficient_role'] },
      EDIT_ACCESS_COPY,
    ],
    [
      'unnamed permission',
      undefined,
      "You don't have permission to do this. Ask a brain Owner or Editor for access.",
    ],
  ] as const)(
    'shows a server %s refusal in plain words without the relation name',
    async (_label, denied, copy) => {
      brains.documents.duplicate.mockRejectedValueOnce(await serverRefused('permission', denied));
      const response = await callFile('duplicateItem');
      const shown = await parseServerResponse(response, 'fallback');
      if (shown.ok) expect.unreachable('the refused duplicate succeeded');
      expect(shown.title).toBe(copy);
      expect(shown.title).not.toMatch(/can_/);
    },
  );

  it('passes on the server message for an access refusal that is not about a permission', async () => {
    brains.documents.duplicate.mockRejectedValueOnce(
      await serverRefused('superseded', { permission: 'can_edit' }),
    );
    const response = await callFile('duplicateItem');
    expect(await parseServerResponse(response, 'fallback')).toMatchObject({
      ok: false,
      title: 'Brain access changed. Ask a brain Owner to confirm your access before retrying.',
    });
  });

  it.each(['notes/a.md', 'config/app.yaml'])('answers a created %s with its path', async (path) => {
    brains.documents.create.mockResolvedValueOnce({
      document: planMetadata(path),
      etag: '"sha256-0"',
      summary: null,
      warnings: [],
      brokenLinks: [],
      brokenLinkSuppression: null,
      hints: [],
    });

    const response = await callBrainFiles('createPage', { body: { path } });

    expect(brains.documents.create).toHaveBeenCalledWith({ brainId: 'p1', path, content: '' }, {});
    expect(await response.json()).toEqual({ documentPath: path, documentId: PLAN_ID });
  });

  it('resolves a replayed create by the original ID after a move and replacement', async () => {
    installWebStorageInNode();
    recordDocumentsChanged();
    const { createPageRequest } = await import('./create-page-request');
    const { createNewPage } = await import('./new-page-create');
    brains.documents.create
      .mockRejectedValueOnce(await failed(504, 'Gateway Timeout'))
      .mockResolvedValueOnce({ document: planMetadata('old.md') });
    brains.documents.get.mockResolvedValueOnce(planMetadata('moved.md'));
    const created = vi.fn(() => true);
    const result = await createNewPage('old.md', {
      signal: new AbortController().signal,
      send: (path, callerManagedKey, recovering) =>
        createPageRequest({ path }, undefined, { callerManagedKey, recovering }),
      freeName: () => expect.unreachable(),
      rename: () => expect.unreachable(),
      created,
      refused: () => expect.unreachable(),
      waitToResend: async () => {},
    });
    expect(result).toBe(true);
    expect(brains.documents.create).toHaveBeenCalledTimes(2);
    expect(brains.documents.create.mock.calls[1]).toEqual(brains.documents.create.mock.calls[0]);
    expect(brains.documents.get).toHaveBeenCalledWith({ brainId: 'p1', documentId: PLAN_ID }, {});
    expect(created).toHaveBeenCalledExactlyOnceWith('old.md', 'moved.md', PLAN_ID);
  });

  it('does not release a replayed create to the old name if its ID no longer resolves', async () => {
    installWebStorageInNode();
    const { createPageRequest } = await import('./create-page-request');
    brains.documents.create.mockResolvedValueOnce({ document: planMetadata('old.md') });
    brains.documents.get.mockRejectedValueOnce(await failed(404, 'Deleted'));
    const result = await createPageRequest({ path: 'old.md' }, undefined, {
      callerManagedKey: crypto.randomUUID(),
      recovering: true,
    });
    expect(result).toEqual({
      ok: false,
      error: { kind: 'unconfirmed', committed: true, documentId: PLAN_ID },
    });
    expect(brains.documents.create).toHaveBeenCalledOnce();
  });

  it('keeps the commit flag from a public API error when the server lost the create result', async () => {
    const { createPageRequest } = await import('./create-page-request');
    recordDocumentsChanged();
    brains.documents.create.mockRejectedValueOnce(
      await refused(503, 'Answer unavailable', { reason: 'storage_error', committed: true }),
    );
    const result = await createPageRequest({ path: 'old.md' }, undefined, {
      callerManagedKey: crypto.randomUUID(),
    });
    expect(result).toEqual({ ok: false, error: { kind: 'unconfirmed', committed: true } });
    expect(brains.documents.create).toHaveBeenCalledOnce();
  });

  it('passes a create answer that names no document on to its caller unchanged', async () => {
    brains.documents.create.mockResolvedValueOnce({});

    const response = await callBrainFiles('createPage', { body: { path: 'notes/a.md' } });

    expect(response.ok).toBe(true);
    expect(await response.json()).toEqual({});
  });

  const FILE_ACTIONS = [
    ['createFolder', brains.folders.create],
    ['createPage', brains.documents.create],
    ['moveItem', brains.documents.move],
    ['deleteItem', brains.documents.delete],
    ['duplicateItem', brains.documents.duplicate],
  ] as const;

  it.each(FILE_ACTIONS)(
    'says a %s the server could not confirm may already be done, and refreshes the file views',
    async (route, operation) => {
      const changes = recordDocumentsChanged();
      operation.mockRejectedValueOnce(await failed(504, 'Gateway Timeout'));

      const response = await callFileAction(route);

      expect(response.status).toBe(504);
      expect(await response.json()).toEqual({
        type: 'urn:openknowledge:error:api-timeout',
        title: 'Could not confirm the change. Check Files before trying again.',
        status: 504,
      });
      expect(changes).toEqual([['files', 'backlinks', 'graph']]);
    },
  );

  it.each(FILE_ACTIONS)(
    'refreshes the file views for a %s the server applied before failing, except a delete',
    async (route, operation) => {
      const changes = recordDocumentsChanged();
      operation.mockRejectedValueOnce(
        await refused(503, 'Storage failed', { reason: 'storage_error', committed: true }),
      );

      const response = await callFileAction(route);

      const isDelete = route === 'deleteItem';
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({
        title: isDelete
          ? 'Storage failed'
          : 'Could not confirm the change. Check Files before trying again.',
        committed: true,
      });
      expect(changes).toEqual(isDelete ? [] : [['files', 'backlinks', 'graph']]);
    },
  );

  it.each(FILE_ACTIONS)(
    'keeps a %s server error a server error and leaves the file views alone',
    async (route, operation) => {
      const changes = recordDocumentsChanged();
      operation.mockRejectedValueOnce(await failed(500, 'Internal Server Error'));

      const response = await callFileAction(route);

      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({
        type: 'urn:openknowledge:error:internal',
        title: 'Internal Server Error',
        status: 500,
      });
      expect(changes).toEqual([]);
    },
  );

  it.each([
    ['restoreVersion', brains.documents.versions.restore],
    ['undoAgentEdits', brains.documents.undo],
  ] as const)('types a %s timeout as a gateway timeout', async (route, operation) => {
    operation.mockRejectedValueOnce(await failed(504, 'Gateway Timeout'));

    const response = await callFile(route);

    expect(response.status).toBe(504);
    expect(await response.json()).toMatchObject({
      type: 'urn:openknowledge:error:api-timeout',
    });
  });

  it.each([
    [400, { issues: [] }, 'invalid-request'],
    [413, {}, 'invalid-request'],
    [502, {}, 'internal'],
  ])('gives a %i refusal with %j and no known reason the %s type', async (status, data, type) => {
    const changes = recordDocumentsChanged();
    brains.documents.move.mockRejectedValue(await refused(status, 'Refused.', data));
    const response = await callBrainFiles('moveItem', {
      body: { kind: 'file', fromPath: 'a.md', toPath: 'b.md' },
    });
    expect(await response.json()).toMatchObject({
      type: `urn:openknowledge:error:${type}`,
      status,
    });
    expect(changes).toEqual(status === 502 ? [['files', 'backlinks', 'graph']] : []);
  });

  it.each([
    [409, { reason: 'conflict' }],
    [503, { reason: 'unavailable' }],
    [404, { resource: 'brain' }],
    [404, {}],
    [401, { reason: 'credential', retryable: false }],
    [403, { reason: 'permission', retryable: false }],
    [503, { reason: 'stale', retryable: true }],
    [500, undefined],
  ])('gives a %i refusal with %j a problem type from the closed set', async (status, data) => {
    brains.documents.move.mockRejectedValue(await refused(status, 'Refused.', data));
    const response = await callBrainFiles('moveItem', {
      body: { kind: 'file', fromPath: 'a.md', toPath: 'b.md' },
    });
    expect(ProblemDetailsSchema.safeParse(await response.json()).success).toBe(true);
  });

  it.each([
    [410, 'urn:openknowledge:error:version-unreadable', 'unreadable'],
    [503, 'urn:openknowledge:error:history-unavailable', 'unavailable'],
  ] as const)(
    'keeps a %i restore refusal typed %s so the timeline reads it as %s',
    async (status, type, refusal) => {
      brains.documents.versions.restore.mockRejectedValue(
        await refused(status, 'Refused.', { type }),
      );
      const response = await callBrainFiles('restoreVersion', {
        body: { documentPath: 'plan.md', version: 'v1' },
      });
      expect(await restoreFailureOf(response)).toMatchObject({ refusal });
    },
  );

  it('leaves a restore answered 503 under a code this build does not know unconfirmed', async () => {
    const client = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'except-outputs',
      origin: 'https://project.example',
      fetch: async () =>
        Response.json(
          { code: 'A_CODE_THIS_BUILD_DOES_NOT_KNOW', message: 'Try again later.' },
          { status: 503 },
        ),
    });
    brains.documents.versions.restore.mockRejectedValue(
      await client.brains.documents.versions
        .restore({ brainId: 'p1', documentId: PLAN_ID, version: 'v1' })
        .then(
          () => expect.unreachable('the restore resolved'),
          (error: unknown) => error,
        ),
    );
    const response = await callBrainFiles('restoreVersion', {
      body: { documentPath: 'plan.md', version: 'v1' },
    });
    expect(await restoreOutcomeOf({ response })).toEqual({ kind: 'unconfirmed' });
  });

  it('keeps the type a 503 refusal carries rather than the one its reason implies', async () => {
    const type = 'urn:openknowledge:error:brain-open-failed';
    brains.documents.move.mockRejectedValue(
      await refused(503, 'Refused.', { reason: 'unavailable', type }, (client) =>
        client.brains.documents.move({
          params: { brainId: 'p1', documentId: PLAN_ID },
          body: { path: 'b.md' },
        }),
      ),
    );
    const response = await callBrainFiles('moveItem', {
      body: { kind: 'file', fromPath: 'a.md', toPath: 'b.md' },
    });
    expect(await response.json()).toMatchObject({
      type,
      status: 503,
      title: "This brain couldn't finish opening, so editing is off.",
    });
  });

  it.each([
    [
      'still opening',
      { phase: 'checking', done: 1, total: 10 },
      'Finishing opening. You can edit in a few seconds.',
    ],
    ['open', { phase: 'open' }, 'The project is still opening.'],
  ] as const)(
    'titles a busy refusal answered while the project is %s with the matching text',
    async (_phase, state, title) => {
      setBrainOpenState(state);
      onTestFinished(() => setBrainOpenState(BRAIN_OPEN));
      const type = 'urn:openknowledge:error:brain-busy';
      brains.documents.move.mockRejectedValue(
        await refused(
          503,
          'The project is still opening.',
          { reason: 'unavailable', type, committed: false, retryAfterSeconds: 2 },
          (client) =>
            client.brains.documents.move({
              params: { brainId: 'p1', documentId: PLAN_ID },
              body: { path: 'b.md' },
            }),
        ),
      );
      const response = await callBrainFiles('moveItem', {
        body: { kind: 'file', fromPath: 'a.md', toPath: 'b.md' },
      });
      expect(await response.json()).toMatchObject({ type, status: 503, title });
    },
  );

  it('rejects a call that never reached the API rather than answering a refusal', async () => {
    const offline = new TypeError('Failed to fetch');
    brains.documents.move.mockRejectedValue(offline);
    await expect(
      callBrainFiles('moveItem', { body: { kind: 'file', fromPath: 'a.md', toPath: 'b.md' } }),
    ).rejects.toBe(offline);
  });

  it('rejects with the reconnect copy when the window has no project API client', async () => {
    connection.failure = new BrainApiUnavailableError('no-client');
    await expect(callBrainFiles('createFolder', { body: { path: 'notes' } })).rejects.toThrow(
      "You're offline or can't reach the cloud. Reconnect and try again.",
    );
  });

  it('restores a page version under the document ID its path looks up', async () => {
    const restored = {
      document: { kind: 'document', id: PLAN_ID, path: 'plan.md' },
      version: 'v2',
      etag: '"e2"',
      summary: {
        value: 'Back to the outline',
        truncatedFrom: null,
        hint: null,
      },
    };
    onTestFinished(() => brains.documents.versions.restore.mockReset());
    brains.documents.versions.restore.mockResolvedValueOnce(restored);

    const response = await callBrainFiles('restoreVersion', {
      body: { documentPath: 'plan.md', version: 'v1', summary: 'Back to the outline' },
    });

    expect(await response.json()).toEqual(restored);
    expect(brains.documents.lookup).toHaveBeenCalledWith({ brainId: 'p1', path: 'plan.md' }, {});
    expect(brains.documents.versions.restore).toHaveBeenCalledWith(
      { brainId: 'p1', documentId: PLAN_ID, version: 'v1', summary: 'Back to the outline' },
      {},
    );
  });

  it.each([
    ['restoreVersion', { documentPath: 'beta.md.md', version: 'v1' }],
    ['undoAgentEdits', { ...UNDO_LAST, documentPath: 'beta.md.md' }],
  ] as const)('looks up the exact file whose path ends in .md.md (%s)', async (operation, body) => {
    publishListedDocuments(['beta.md', 'beta.md.md']);
    answerEveryOperation();

    expect((await callBrainFiles(operation, { body })).ok).toBe(true);

    expect(brains.documents.lookup).toHaveBeenCalledWith({ brainId: 'p1', path: 'beta.md.md' }, {});
    expect(brains.documents.lookup).not.toHaveBeenCalledWith(
      { brainId: 'p1', path: 'beta.md' },
      expect.anything(),
    );
  });

  it('tells a restore that never left the window apart from one whose answer was lost', async () => {
    const restore = { body: { documentPath: 'plan.md', version: 'v1' } };
    const sendRestore = () =>
      callBrainFiles('restoreVersion', restore).then(
        (response) => ({ response }),
        (error: unknown) => ({ error }),
      );
    connection.failure = new BrainApiUnavailableError('no-client');
    const cloudOffline = await sendRestore();
    connection.failure = undefined;
    onTestFinished(() => brains.documents.versions.restore.mockReset());
    brains.documents.versions.restore.mockRejectedValueOnce(
      publicApiCallNotSent(
        new Error(
          'The desktop app’s background process is not available, so the request was not sent.',
        ),
      ),
    );
    const desktopUnsent = await sendRestore();
    brains.documents.versions.restore.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const answerLost = await sendRestore();

    expect(await restoreOutcomeOf(cloudOffline)).toEqual({ kind: 'not-sent' });
    expect(await restoreOutcomeOf(desktopUnsent)).toEqual({ kind: 'not-sent' });
    expect(await restoreOutcomeOf(answerLost)).toEqual({ kind: 'unconfirmed' });
  });

  it('reports a restore whose page lookup failed as never sent, and a refused lookup as refused', async () => {
    const restore = { body: { documentPath: 'plan.md', version: 'v1' } };
    const sendRestore = () =>
      callBrainFiles('restoreVersion', restore).then(
        (response) => ({ response }),
        (error: unknown) => ({ error }),
      );
    onTestFinished(() => {
      brains.documents.lookup.mockReset();
      brains.documents.lookup.mockImplementation(async ({ path }) => planMetadata(path));
    });
    brains.documents.lookup.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const lookupLost = await sendRestore();
    brains.documents.lookup.mockRejectedValueOnce(await failed(504, 'Gateway Timeout'));
    const lookupTimedOut = await sendRestore();
    brains.documents.lookup.mockRejectedValueOnce(await refused(404, 'Document not found.'));
    const lookupRefused = await sendRestore();
    const missing = await refused(404, 'Document not found.', { resource: 'document' }, (client) =>
      client.brains.documents.lookup({ brainId: 'p1', path: 'plan.md' }),
    );
    brains.documents.lookup.mockRejectedValueOnce(missing);
    const noDocumentAtItsPath = await sendRestore();
    expect(await restoreOutcomeOf(lookupLost)).toEqual({ kind: 'not-sent' });
    expect(await restoreOutcomeOf(lookupTimedOut)).toEqual({ kind: 'not-sent' });
    expect(await restoreOutcomeOf(lookupRefused)).toMatchObject({ kind: 'refused' });
    expect(await restoreOutcomeOf(noDocumentAtItsPath)).toMatchObject({ kind: 'refused' });
    expect(brains.documents.lookup.mock.calls.at(-1)?.[0].path).toBe('plan.md');
    expect(brains.documents.versions.restore).not.toHaveBeenCalled();
  });

  it("passes the caller's abort signal to the /v1 call", async () => {
    brains.folders.create.mockResolvedValue({ kind: 'folder', id: FOLDER_ID, path: 'notes' });
    const controller = new AbortController();
    await callBrainFiles('createFolder', {
      body: { path: 'notes' },
      signal: controller.signal,
    });
    expect(brains.folders.create).toHaveBeenCalledWith(expect.anything(), {
      signal: controller.signal,
    });
  });

  it('sends a move to .agents to moveToAgents and refuses every other install', async () => {
    brains.skills.moveToAgents.mockResolvedValue({
      path: '.agents/skills/demo',
      moved: true,
      symlinkedHosts: ['claude'],
    });
    onTestFinished(() => brains.skills.moveToAgents.mockReset());
    const moved = await callBrainSkills('moveToAgents', {
      body: { scope: 'project', name: 'demo', host: 'claude', source: 'agents' },
    });
    expect(await moved.json()).toMatchObject({
      hosts: ['agents', 'claude'],
      sourceMovedTo: '.agents/skills/demo',
    });
    for (const request of [
      { linkMode: true, add: ['claude'] },
      { convert: { target: 'claude', mode: 'copy' } },
      { setSource: 'claude' },
    ]) {
      const refusedInstall = await callBrainSkills('moveToAgents', {
        body: { scope: 'project', name: 'demo', ...request },
      });
      expect(refusedInstall.status).toBe(400);
    }
    expect(brains.skills.moveToAgents.mock.calls).toEqual([[{ brainId: 'p1', name: 'demo' }, {}]]);
  });

  describe('a skill action the app sends for one tool folder', () => {
    const forked = brainSkill('demo', {
      forks: [{ host: 'claude', path: '.claude/skills/demo/SKILL.md', description: null }],
    });

    afterEach(() => {
      brains.skills.get.mockReset();
      brains.skills.delete.mockReset();
      brains.folders.lookup.mockReset();
      brains.skills.rename.mockReset();
      brains.skills.duplicate.mockReset();
      brains.documents.create.mockReset();
      brains.documents.content.lookup.mockReset();
      brains.documents.content.write.mockReset();
      brains.documents.lookup.mockReset();
      brains.documents.move.mockReset();
      brains.documents.delete.mockReset();
    });

    it('reads a selected skill folder with its files', async () => {
      brains.skills.get.mockResolvedValue(
        brainSkill('demo', { path: '.claude/skills/demo/SKILL.md', files: [] }),
      );
      await callBrainSkills('get', { query: { name: 'demo', folderId: FOLDER_ID } });
      expect(brains.skills.get).toHaveBeenCalledWith(
        { brainId: 'p1', name: 'demo', folderId: FOLDER_ID, includeContent: true },
        {},
      );
    });

    it('refuses to delete a differing copy, with no delete sent', async () => {
      brains.skills.get.mockResolvedValue(forked);

      const refusedDelete = await callBrainSkills('delete', {
        query: { name: 'demo', scope: 'project', host: 'claude' },
      });

      expect(refusedDelete.status).toBe(409);
      expect(await refusedDelete.json()).toMatchObject({
        title:
          'This skill has a different copy in .agents/skills. Rename or delete that copy first.',
      });
      expect(brains.skills.delete).not.toHaveBeenCalled();
    });

    it('refuses to delete a copy that is gone while another folder now holds the name, with no delete sent', async () => {
      brains.skills.get.mockResolvedValue(
        brainSkill('demo', { path: '.claude/skills/demo/SKILL.md', hosts: ['claude'] }),
      );
      brains.skills.delete.mockResolvedValue({
        existed: true,
        skill: null,
        trashEntry: null,
      });

      const refusedDelete = await callBrainSkills('delete', {
        query: { name: 'demo', scope: 'project', host: 'agents' },
      });

      expect(refusedDelete.status).toBe(409);
      expect(await refusedDelete.json()).toMatchObject({
        title: 'That copy changed or is gone, so nothing was changed. Refresh and try again.',
      });
      expect(brains.skills.delete).not.toHaveBeenCalled();
    });

    it('deletes a differing copy the caller names by its path', async () => {
      brains.skills.get.mockResolvedValue(forked);
      brains.folders.lookup.mockResolvedValueOnce({
        kind: 'folder',
        id: FOLDER_ID,
        path: '.claude/skills/demo',
      });
      brains.skills.delete.mockResolvedValue({ existed: true, skill: null, trashEntry: null });

      const deleted = await callBrainSkills('delete', {
        query: {
          name: 'demo',
          scope: 'project',
          host: 'claude',
          path: '.claude/skills/demo/SKILL.md',
        },
      });

      expect(deleted.status).toBe(200);
      expect(brains.folders.lookup.mock.calls.map(([input]) => input)).toEqual([
        { brainId: 'p1', path: '.claude/skills/demo' },
      ]);
      expect(brains.skills.delete.mock.calls.map(([input]) => input)).toEqual([
        { params: { brainId: 'p1', name: 'demo' }, query: { folderId: FOLDER_ID } },
      ]);
    });

    it('deletes nothing when the shown path now resolves through a link to another folder', async () => {
      brains.folders.lookup.mockResolvedValueOnce({
        kind: 'folder',
        id: FOLDER_ID,
        path: '.agents/skills/demo',
      });

      const answered = await callBrainSkills('delete', {
        query: { name: 'demo', scope: 'project', path: '.claude/skills/demo/SKILL.md' },
      });

      expect(await answered.json()).toMatchObject({ existed: false });
      expect(brains.skills.delete).not.toHaveBeenCalled();
    });

    it('reports a missing brain instead of answering that the copy is gone', async () => {
      brains.folders.lookup.mockRejectedValueOnce(
        await refused(404, 'Brain not found', { resource: 'brain' }),
      );

      const answered = await callBrainSkills('delete', {
        query: { name: 'demo', scope: 'project', path: '.agents/skills/demo/SKILL.md' },
      });

      expect(answered.status).toBe(404);
      expect(brains.skills.delete).not.toHaveBeenCalled();
    });

    it('deletes the copy the caller names, and a resend after that folder is gone deletes nothing', async () => {
      brains.skills.get.mockResolvedValue(forked);
      brains.folders.lookup.mockResolvedValueOnce({
        kind: 'folder',
        id: FOLDER_ID,
        path: '.agents/skills/demo',
      });
      brains.skills.delete.mockResolvedValue({
        existed: true,
        skill: brainSkill('demo'),
        trashEntry: null,
      });
      const named = { name: 'demo', scope: 'project', path: '.agents/skills/demo/SKILL.md' };

      const first = await callBrainSkills('delete', { query: named });
      brains.skills.get.mockResolvedValue(
        brainSkill('demo', { path: '.claude/skills/demo/SKILL.md' }),
      );
      brains.folders.lookup.mockRejectedValueOnce(
        await refused(404, 'Folder not found', { resource: 'folder' }),
      );
      const resent = await callBrainSkills('delete', { query: named });

      expect([(await first.json()).existed, (await resent.json()).existed]).toEqual([true, false]);
      expect(brains.folders.lookup.mock.calls.map(([input]) => input)).toEqual([
        { brainId: 'p1', path: '.agents/skills/demo' },
        { brainId: 'p1', path: '.agents/skills/demo' },
      ]);
      expect(brains.skills.delete).toHaveBeenCalledTimes(1);
    });

    it('deletes the copy it read by its folder ID when the folder holds no differing copy, and passes on what the server kept', async () => {
      brains.skills.get.mockResolvedValue(forked);
      brains.folders.lookup.mockResolvedValue({
        kind: 'folder',
        id: FOLDER_ID,
        path: '.agents/skills/demo',
      });
      brains.skills.delete.mockResolvedValue({
        existed: true,
        skill: brainSkill('demo'),
        trashEntry: null,
        warnings: [{ code: 'skill_copy_kept', detail: 'The copy in .claude/skills was kept.' }],
      });

      const deleted = await callBrainSkills('delete', {
        query: { name: 'demo', scope: 'project', host: 'agents' },
      });

      expect(await deleted.json()).toEqual({
        existed: true,
        path: '.agents/skills/demo',
        warnings: ['The copy in .claude/skills was kept.'],
        warningCodes: ['skill-copy-kept'],
      });
      expect(brains.folders.lookup.mock.calls).toEqual([
        [{ brainId: 'p1', path: '.agents/skills/demo' }, {}],
      ]);
      expect(brains.skills.delete.mock.calls).toEqual([
        [{ params: { brainId: 'p1', name: 'demo' }, query: { folderId: FOLDER_ID } }, {}],
      ]);
    });

    it("renames the differing copy it shows by that copy's folder ID", async () => {
      brains.skills.get.mockResolvedValue(forked);
      brains.folders.lookup.mockResolvedValue({
        kind: 'folder',
        id: FOLDER_ID,
        path: '.claude/skills/demo',
      });
      brains.skills.rename.mockResolvedValue(
        brainSkill('demo-2', { path: '.claude/skills/demo-2/SKILL.md' }),
      );

      const renamed = await callBrainSkills('move', {
        body: { scope: 'project', host: 'claude', fromName: 'demo', toName: 'demo-2' },
      });

      expect(renamed.status).toBe(200);
      expect(brains.folders.lookup.mock.calls).toEqual([
        [{ brainId: 'p1', path: '.claude/skills/demo' }, {}],
      ]);
      expect(brains.skills.rename.mock.calls).toEqual([
        [{ brainId: 'p1', name: 'demo', toName: 'demo-2', folderId: FOLDER_ID }, {}],
      ]);
    });

    it("duplicates the differing copy it shows by that copy's folder ID", async () => {
      brains.skills.get.mockResolvedValue(forked);
      brains.folders.lookup.mockResolvedValue({
        kind: 'folder',
        id: FOLDER_ID,
        path: '.claude/skills/demo',
      });
      brains.skills.duplicate.mockResolvedValue(
        brainSkill('demo-copy-1', { path: '.agents/skills/demo-copy-1/SKILL.md' }),
      );

      const duplicated = await callBrainSkills('duplicate', {
        body: { scope: 'project', host: 'claude', name: 'demo', toName: 'demo-copy-1' },
      });

      expect(duplicated.ok).toBe(true);
      expect(brains.folders.lookup.mock.calls).toEqual([
        [{ brainId: 'p1', path: '.claude/skills/demo' }, {}],
      ]);
      expect(brains.skills.duplicate.mock.calls).toEqual([
        [{ brainId: 'p1', name: 'demo', toName: 'demo-copy-1', folderId: FOLDER_ID }, {}],
      ]);
    });

    it('refuses a rename for a tool folder that holds no copy, with no rename sent', async () => {
      brains.skills.get.mockResolvedValue(forked);

      const refusedRename = await callBrainSkills('move', {
        body: { scope: 'project', host: 'cursor', fromName: 'demo', toName: 'demo-2' },
      });

      expect(refusedRename.status).toBe(409);
      expect(brains.skills.rename).not.toHaveBeenCalled();
    });

    it('refuses to change a file in a differing copy, with no write sent', async () => {
      brains.skills.get.mockResolvedValue(forked);

      const responses = [
        await callBrainSkills('filePut', {
          body: { scope: 'project', host: 'claude', name: 'demo', path: 'a.md', content: '' },
        }),
        await callBrainSkills('fileMove', {
          body: { scope: 'project', host: 'claude', name: 'demo', from: 'a.md', to: 'b.md' },
        }),
        await callBrainSkills('fileDelete', {
          query: { scope: 'project', host: 'claude', name: 'demo', path: 'a.md' },
        }),
      ];

      expect(responses.map((response) => response.status)).toEqual([409, 409, 409]);
      expect(brains.documents.create).not.toHaveBeenCalled();
      expect(brains.documents.content.write).not.toHaveBeenCalled();
      expect(brains.documents.move).not.toHaveBeenCalled();
      expect(brains.documents.delete).not.toHaveBeenCalled();
      expect(brains.assets.move).not.toHaveBeenCalled();
      expect(brains.assets.delete).not.toHaveBeenCalled();
    });

    it('reports a failed skill or target lookup as unsent and checks the copy again', async () => {
      const fileAttempt = { idempotencyKey: crypto.randomUUID() };
      const input = {
        scope: 'project' as const,
        host: 'agents',
        name: 'demo',
        path: 'a.md',
        content: 'two',
        base: 'one',
        fileAttempt,
      };
      brains.skills.get.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      expect(await writeSkillFile(input)).toMatchObject({ ok: false, unsent: true });
      brains.skills.get.mockResolvedValue(forked);
      brains.documents.content.lookup.mockRejectedValueOnce(await refused(503, 'Busy.'));
      expect(await writeSkillFile(input)).toMatchObject({ ok: false, unsent: true });
      brains.skills.get.mockResolvedValue(
        brainSkill('demo', { path: '.claude/skills/demo/SKILL.md' }),
      );
      expect(await writeSkillFile(input)).toMatchObject({ ok: false, unsent: true });
      expect(brains.documents.content.lookup).toHaveBeenCalledTimes(1);
      expect(brains.documents.content.write).not.toHaveBeenCalled();
    });

    it('does not recreate a renamed skill after a capacity refusal', async () => {
      brains.skills.get.mockResolvedValue(forked);
      brains.documents.create.mockRejectedValueOnce(
        await refused(503, 'Busy.', { reason: 'busy', committed: false }),
      );
      const body = {
        scope: 'project',
        name: 'demo',
        path: 'a.md',
        content: '',
        createOnly: true,
        fileAttempt: { idempotencyKey: crypto.randomUUID() },
      };
      expect((await callBrainSkills('filePut', { body })).status).toBe(503);
      brains.skills.get.mockRejectedValue(await refused(404, 'Skill not found.'));
      expect((await callBrainSkills('filePut', { body })).status).toBe(404);
      expect(brains.documents.create).toHaveBeenCalledTimes(1);
    });

    it('does not retry a refused save on a replacement file with the same text', async () => {
      brains.skills.get.mockResolvedValue(forked);
      const original = { document: { id: PLAN_ID }, content: 'one', etag: '"one"' };
      brains.documents.content.lookup
        .mockResolvedValueOnce(original)
        .mockResolvedValueOnce({ ...original, document: { id: generateResourceId('document') } });
      brains.documents.content.write.mockRejectedValueOnce(
        await refused(503, 'Busy.', { reason: 'busy', committed: false }),
      );
      const input = {
        scope: 'project' as const,
        name: 'demo',
        path: 'a.md',
        base: 'one',
        content: 'two',
        fileAttempt: { idempotencyKey: crypto.randomUUID() },
      };
      expect(await writeSkillFile(input)).toMatchObject({ ok: false });
      expect(await writeSkillFile(input)).toMatchObject({ ok: false, conflict: true });
      expect(brains.documents.content.write).toHaveBeenCalledTimes(1);
    });

    it('will only retry a refused move on the selected source, even after a failed lookup', async () => {
      brains.skills.get.mockResolvedValue(forked);
      const original = planMetadata('.agents/skills/demo/a.md');
      brains.documents.lookup
        .mockResolvedValueOnce(original)
        .mockRejectedValueOnce(new TypeError('Failed to fetch'))
        .mockResolvedValueOnce({ ...original, id: generateResourceId('document') })
        .mockResolvedValueOnce(original);
      brains.documents.move.mockRejectedValueOnce(
        await refused(503, 'Busy.', { reason: 'busy', committed: false }),
      );
      const input = {
        scope: 'project' as const,
        name: 'demo',
        from: 'a.md',
        to: 'b.md',
        fileAttempt: { idempotencyKey: crypto.randomUUID() },
      };
      expect(await renameSkillFile(input)).toMatchObject({ ok: false });
      expect(await renameSkillFile(input)).toMatchObject({ ok: false, unsent: true });
      expect(await renameSkillFile(input)).toMatchObject({ ok: false });
      expect(brains.documents.move).toHaveBeenCalledTimes(1);
      vi.stubGlobal('window', new EventTarget());
      expect(await renameSkillFile(input)).toMatchObject({ ok: true });
      expect(brains.documents.move.mock.calls).toEqual(
        Array(2).fill([
          {
            params: { brainId: 'p1', documentId: PLAN_ID },
            body: {
              path: '.agents/skills/demo/b.md',
              idempotencyKey: input.fileAttempt.idempotencyKey,
            },
          },
          {},
        ]),
      );
    });

    it('replays the original move even after the source path has been reused', async () => {
      brains.skills.get.mockResolvedValue(forked);
      let source = PLAN_ID;
      brains.documents.lookup.mockImplementation(async ({ path }) => ({
        ...planMetadata(path),
        id: source,
      }));
      brains.documents.move
        .mockImplementationOnce(async () => {
          source = generateResourceId('document');
          throw new TypeError('Failed to fetch');
        })
        .mockResolvedValueOnce({});
      const fileAttempt = { idempotencyKey: crypto.randomUUID() };
      const body = {
        scope: 'project',
        host: 'agents',
        name: 'demo',
        from: 'a.md',
        to: 'b.md',
        fileAttempt,
      };
      await expect(callBrainSkills('fileMove', { body })).rejects.toThrow();
      brains.skills.get.mockRejectedValue(await refused(404, 'Skill not found.'));
      expect((await callBrainSkills('fileMove', { body: { ...body } })).ok).toBe(true);
      expect(brains.documents.move.mock.calls).toEqual(
        Array(2).fill([
          {
            params: { brainId: 'p1', documentId: PLAN_ID },
            body: { path: '.agents/skills/demo/b.md', idempotencyKey: fileAttempt.idempotencyKey },
          },
          {},
        ]),
      );
      takeCalls();
    });

    it('retries a lost save with the original document ID and etag after the write took effect', async () => {
      brains.skills.get.mockResolvedValue(forked);
      let content = 'one';
      brains.documents.content.lookup.mockImplementation(async () => ({
        document: { id: PLAN_ID },
        content,
        etag: JSON.stringify(content),
      }));
      brains.documents.content.write
        .mockImplementationOnce(async () => {
          content = 'two';
          throw new TypeError('Failed to fetch');
        })
        .mockResolvedValueOnce({});
      const fileAttempt = { idempotencyKey: crypto.randomUUID() };
      const body = {
        scope: 'project',
        host: 'agents',
        name: 'demo',
        path: 'a.md',
        content: 'two',
        base: 'one',
        fileAttempt,
      };
      await expect(callBrainSkills('filePut', { body })).rejects.toThrow();
      brains.skills.get.mockRejectedValue(await refused(404, 'Skill not found.'));
      expect((await callBrainSkills('filePut', { body: { ...body } })).ok).toBe(true);
      expect(brains.documents.content.write.mock.calls).toEqual(
        Array(2).fill([
          {
            brainId: 'p1',
            documentId: PLAN_ID,
            mode: 'replace',
            content: 'two',
            ifMatch: '"one"',
            idempotencyKey: fileAttempt.idempotencyKey,
          },
          {},
        ]),
      );
      takeCalls();
    });

    it('creates, saves and renames a file by skill name alone when the folder holds no differing copy', async () => {
      brains.skills.get.mockResolvedValue(forked);
      brains.documents.create.mockResolvedValue({ documentPath: '.agents/skills/demo/a.md' });
      const etag = `"sha256-${'a'.repeat(64)}"`;
      brains.documents.content.lookup.mockResolvedValue({
        document: { id: PLAN_ID },
        content: '',
        etag,
      });
      brains.documents.content.write.mockResolvedValue({});
      brains.documents.move.mockResolvedValue({});
      const createKey = crypto.randomUUID();
      const saveKey = crypto.randomUUID();
      const moveKey = crypto.randomUUID();
      const file = { scope: 'project', host: 'agents', name: 'demo', path: 'a.md' };

      await callBrainSkills('filePut', {
        body: { ...file, content: '', createOnly: true, idempotencyKey: createKey },
      });
      await callBrainSkills('filePut', {
        body: { ...file, content: 'two', base: '', idempotencyKey: saveKey },
      });
      await callBrainSkills('fileMove', {
        body: {
          scope: 'project',
          host: 'agents',
          name: 'demo',
          from: 'a.md',
          to: 'b.md',
          idempotencyKey: moveKey,
        },
      });

      expect(brains.documents.create.mock.calls).toEqual([
        [
          {
            brainId: 'p1',
            path: '.agents/skills/demo/a.md',
            content: '',
            idempotencyKey: createKey,
          },
          {},
        ],
      ]);
      expect(brains.documents.content.write.mock.calls).toEqual([
        [
          {
            brainId: 'p1',
            documentId: PLAN_ID,
            content: 'two',
            idempotencyKey: saveKey,
            mode: 'replace',
            ifMatch: etag,
          },
          {},
        ],
      ]);
      expect(brains.documents.lookup).toHaveBeenCalledWith(
        { brainId: 'p1', path: '.agents/skills/demo/a.md' },
        {},
      );
      expect(brains.documents.move.mock.calls).toEqual([
        [
          {
            params: { brainId: 'p1', documentId: PLAN_ID },
            body: { path: '.agents/skills/demo/b.md', idempotencyKey: moveKey },
          },
          {},
        ],
      ]);
      takeCalls();
    });
  });

  it('imports without the desktop-only install and marketplace flags', async () => {
    brains.skills.import.mockResolvedValue(imported('demo'));
    await callBrainSkills('import', {
      body: { scope: 'project', source: 'acme/tools', skill: 'demo', install: false },
    });
    expect(brains.skills.import).toHaveBeenCalledWith(
      { brainId: 'p1', source: 'acme/tools', skill: 'demo' },
      {},
    );
  });

  describe('a file inside a skill folder', () => {
    const file = (path: string) => `.agents/skills/demo/${path}`;
    const ETAG = `"sha256-${'a'.repeat(64)}"`;
    const missing = (path: string) =>
      refused(404, 'Document not found.', { resource: 'document' }, (client) =>
        client.brains.documents.content.lookup({ brainId: 'p1', path: file(path) }),
      );

    beforeEach(() => {
      brains.skills.get.mockResolvedValue(brainSkill('demo'));
    });

    it('is created through the document create, which refuses a path already taken', async () => {
      brains.documents.create.mockResolvedValueOnce({ documentPath: file('scripts/run.sh') });
      const created = await callBrainSkills('filePut', {
        body: {
          scope: 'project',
          name: 'demo',
          path: 'scripts/run.sh',
          content: '',
          createOnly: true,
        },
      });
      expect(created.status).toBe(200);
      expect(await created.json()).toEqual({ path: 'scripts/run.sh', created: true });
      expect(brains.documents.create).toHaveBeenCalledWith(
        { brainId: 'p1', path: file('scripts/run.sh'), content: '' },
        {},
      );
      expect(takeCalls().sort()).toEqual(['brains.documents.create', 'brains.skills.get']);

      brains.skills.get.mockResolvedValue(brainSkill('demo'));
      brains.documents.create.mockRejectedValueOnce(
        await refused(409, 'A document already exists at that path.', undefined, (client) =>
          client.brains.documents.create({
            brainId: 'p1',
            path: file('references/guide.md'),
            content: '',
          }),
        ),
      );
      const taken = await callBrainSkills('filePut', {
        body: {
          scope: 'project',
          name: 'demo',
          path: 'references/guide.md',
          content: '',
          createOnly: true,
        },
      });
      expect(taken.status).toBe(409);
      expect(await taken.json()).toMatchObject({
        type: 'urn:openknowledge:error:document-already-exists',
      });
    });

    it('kept as a stored file on a brain on this computer is saved in place by an upload that replaces it', async () => {
      brains.documents.content.lookup.mockRejectedValueOnce(await missing('assets/logo.svg'));
      brains.assets.lookup.mockResolvedValueOnce(
        linkedAssetItem('assets/logo.svg', 'https://files.example/logo.svg', {
          id: 'ast_1',
          etag: ETAG,
        }),
      );
      stored.runUpload.mockResolvedValueOnce({ kind: 'completed' });
      const idempotencyKey = crypto.randomUUID();
      const saved = await callBrainSkills('filePut', {
        body: {
          idempotencyKey,
          scope: 'project',
          name: 'demo',
          path: 'assets/logo.svg',
          content: '<svg/>\n',
        },
      });
      expect(saved.status).toBe(200);
      expect(brains.assets.lookup).toHaveBeenCalledWith(
        { brainId: 'p1', path: file('assets/logo.svg'), includeDownloadLink: false },
        {},
      );
      expect(stored.runUpload).toHaveBeenCalledWith(
        expect.objectContaining({
          idempotencyKey,
          request: {
            target: { kind: 'replace', assetId: 'ast_1', ifMatch: ETAG },
            size: 7,
            contentType: '',
          },
        }),
      );
      expect(brains.documents.create).not.toHaveBeenCalled();
      takeCalls();
    });

    it('checks the skill again when an upload was refused before completion', async () => {
      brains.documents.content.lookup.mockRejectedValueOnce(await missing('assets/logo.svg'));
      brains.assets.lookup.mockResolvedValueOnce(
        linkedAssetItem('assets/logo.svg', 'https://files.example/logo.svg', {
          id: 'ast_1',
          etag: ETAG,
        }),
      );
      stored.runUpload.mockResolvedValueOnce({
        kind: 'refused',
        phase: 'create',
        failure: {
          kind: 'problem',
          status: 503,
          problem: { type: 'urn:openknowledge:error:brain-busy' },
        },
      });
      const body = {
        scope: 'project',
        name: 'demo',
        path: 'assets/logo.svg',
        content: '<svg/>',
        fileAttempt: { idempotencyKey: crypto.randomUUID() },
      };
      expect((await callBrainSkills('filePut', { body })).status).toBe(503);
      brains.skills.get.mockRejectedValueOnce(await refused(404, 'Skill not found.'));
      expect((await callBrainSkills('filePut', { body })).status).toBe(404);
      expect(stored.runUpload).toHaveBeenCalledTimes(1);
    });

    it('kept as a stored file says folder sync is paused when that refuses the replacement', async () => {
      brains.documents.content.lookup.mockRejectedValueOnce(await missing('assets/logo.svg'));
      brains.assets.lookup.mockResolvedValueOnce(
        linkedAssetItem('assets/logo.svg', 'https://files.example/logo.svg', {
          id: 'ast_1',
          etag: ETAG,
        }),
      );
      stored.runUpload.mockResolvedValueOnce({
        kind: 'refused',
        phase: 'complete',
        uploadId: 'upl_1',
        failure: {
          kind: 'problem',
          status: 409,
          problem: { type: 'urn:openknowledge:error:sync-not-active' },
        },
      });
      const saved = await callBrainSkills('filePut', {
        body: { scope: 'project', name: 'demo', path: 'assets/logo.svg', content: '<svg/>\n' },
      });
      expect(saved.status).toBe(409);
      expect(await saved.json()).toMatchObject({
        type: 'urn:openknowledge:error:sync-not-active',
        title: 'Folder sync is paused.',
      });
    });

    it('kept as a stored file stops its replacement when the window shows another brain', async () => {
      brains.documents.content.lookup.mockRejectedValueOnce(await missing('assets/logo.svg'));
      brains.assets.lookup.mockResolvedValueOnce(
        linkedAssetItem('assets/logo.svg', 'https://files.example/logo.svg', {
          id: 'ast_1',
          etag: ETAG,
        }),
      );
      const sending = Promise.withResolvers<AbortSignal>();
      stored.runUpload.mockImplementationOnce(({ signal }: { signal: AbortSignal }) => {
        sending.resolve(signal);
        return new Promise((resolve) =>
          signal.addEventListener('abort', () => resolve({ kind: 'aborted' })),
        );
      });
      const ended = new AbortController();
      const saving = callBrainSkills('filePut', {
        body: { scope: 'project', name: 'demo', path: 'assets/logo.svg', content: '<svg/>\n' },
        scope: { ...takeBrainRequestScope(), signal: ended.signal },
      });
      const signal = await sending.promise;
      expect(signal.aborted).toBe(false);
      ended.abort();
      await expect(saving).rejects.toSatisfy(cutInFlight);
      expect(signal.aborted).toBe(true);
    });

    it('kept as a stored file is replaced only while it holds the text the edit started from', async () => {
      const save = async () => {
        brains.documents.content.lookup.mockRejectedValueOnce(await missing('assets/logo.svg'));
        brains.assets.lookup.mockResolvedValueOnce(
          linkedAssetItem('assets/logo.svg', 'https://files.example/logo.svg', {
            id: 'ast_1',
            etag: ETAG,
          }),
        );
        return callBrainSkills('filePut', {
          body: {
            scope: 'project',
            name: 'demo',
            path: 'assets/logo.svg',
            content: '<svg/>\n',
            base: '<svg>one</svg>\n',
          },
        });
      };

      fetchSpy.mockResolvedValueOnce(new Response('<svg>one</svg>\n'));
      stored.runUpload.mockResolvedValueOnce({ kind: 'completed' });
      expect((await save()).status).toBe(200);
      expect(fetchSpy).toHaveBeenCalledWith('/.agents/skills/demo/assets/logo.svg', {});
      expect(stored.runUpload).toHaveBeenCalledTimes(1);

      fetchSpy.mockResolvedValueOnce(new Response('<svg>other</svg>\n'));
      const stale = await save();
      expect(stale.status).toBe(409);
      expect(await stale.json()).toMatchObject({
        type: 'urn:openknowledge:error:concurrent-operation',
      });

      fetchSpy.mockResolvedValueOnce(new Response(null, { status: 404 }));
      const gone = await save();
      expect(gone.status).toBe(404);
      expect(await gone.json()).toMatchObject({ type: 'urn:openknowledge:error:not-found' });
      expect(stored.runUpload).toHaveBeenCalledTimes(1);
    });

    it('is saved only when it still holds the text the edit started from', async () => {
      const save = () =>
        callBrainSkills('filePut', {
          body: {
            scope: 'project',
            name: 'demo',
            path: 'scripts/run.sh',
            content: 'echo two\n',
            base: 'echo one\n',
          },
        });
      brains.documents.content.lookup.mockResolvedValueOnce({
        document: { id: PLAN_ID },
        content: 'echo one\n',
        etag: ETAG,
      });
      brains.documents.content.write.mockResolvedValueOnce({});
      expect((await save()).status).toBe(200);
      expect(brains.documents.content.write).toHaveBeenCalledWith(
        {
          brainId: 'p1',
          documentId: PLAN_ID,
          content: 'echo two\n',
          mode: 'replace',
          ifMatch: ETAG,
        },
        {},
      );
      expect(takeCalls().sort()).toEqual([
        'brains.documents.content.lookup',
        'brains.documents.content.write',
        'brains.skills.get',
      ]);

      brains.skills.get.mockResolvedValue(brainSkill('demo'));
      brains.documents.content.lookup.mockResolvedValueOnce({
        content: 'echo other\n',
        etag: 'e2',
      });
      const stale = await save();
      expect(stale.status).toBe(409);
      expect(await stale.json()).toMatchObject({
        type: 'urn:openknowledge:error:concurrent-operation',
      });
      expect(brains.documents.content.write).not.toHaveBeenCalled();
    });

    it('a renamed markdown reference reports the documents its open tabs move between', async () => {
      vi.stubGlobal('window', new EventTarget());
      brains.documents.move.mockResolvedValueOnce({});

      const renamed = await renameSkillFile({
        scope: 'project',
        name: 'demo',
        from: 'references/a.md',
        to: 'references/b.md',
      });

      expect(renamed).toEqual({
        ok: true,
        from: 'references/a.md',
        to: 'references/b.md',
        fromDocumentPath: file('references/a.md'),
        toDocumentPath: file('references/b.md'),
      });
    });

    it('reports a replace another writer refused as a changed file, the same as a stale etag', async () => {
      const write = (status: number, data: Record<string, unknown>) =>
        refused(status, 'Refused.', data, (client) =>
          client.brains.documents.content.write({
            brainId: 'p1',
            documentId: PLAN_ID,
            content: 'echo two\n',
            mode: 'replace',
          }),
        );
      const outcomes = [];
      for (const refusal of [
        await write(409, { reason: 'conflict', retryAfterSeconds: 3 }),
        await write(412, { etag: ETAG }),
      ]) {
        brains.documents.content.lookup.mockResolvedValueOnce({
          document: { id: PLAN_ID },
          content: 'echo one\n',
          etag: ETAG,
        });
        brains.documents.content.write.mockRejectedValueOnce(refusal);
        const response = await callBrainSkills('filePut', {
          body: {
            scope: 'project',
            name: 'demo',
            path: 'scripts/run.sh',
            content: 'echo two\n',
            base: 'echo one\n',
          },
        });
        outcomes.push({ status: response.status, type: (await response.json()).type });
      }
      expect(outcomes).toEqual([
        { status: 409, type: 'urn:openknowledge:error:concurrent-operation' },
        { status: 409, type: 'urn:openknowledge:error:concurrent-operation' },
      ]);
    });

    it('is read as a document, and as a stored file when no document holds it', async () => {
      brains.documents.content.lookup.mockResolvedValueOnce({ content: '# Guide\n', etag: 'e1' });
      const text = await callBrainSkills('fileGet', {
        query: { name: 'demo', scope: 'project', path: 'guide.md' },
      });
      expect(await text.json()).toEqual({ path: 'guide.md', text: '# Guide\n' });

      brains.documents.content.lookup.mockRejectedValueOnce(await missing('logo.bin'));
      fetchSpy.mockResolvedValueOnce(new Response(new Uint8Array([0xff, 0xfe, 0x00])));
      const stored = await callBrainSkills('fileGet', {
        query: { name: 'demo', scope: 'project', path: 'logo.bin' },
      });
      expect(await stored.json()).toMatchObject({
        path: 'logo.bin',
        text: '',
        asset: { size: 3, downloadPath: '/.agents/skills/demo/logo.bin' },
      });
      expect(fetchSpy).toHaveBeenCalledWith('/.agents/skills/demo/logo.bin', {});
    });

    it('is deleted and moved under the document ID its path looks up', async () => {
      brains.documents.delete.mockResolvedValueOnce({
        document: planMetadata(file('guide.md')),
        trashEntry: null,
      });
      const deleted = await callBrainSkills('fileDelete', {
        query: { name: 'demo', scope: 'project', path: 'guide.md' },
      });
      expect(await deleted.json()).toEqual({ existed: true });
      expect(brains.documents.lookup).toHaveBeenCalledWith(
        { brainId: 'p1', path: file('guide.md') },
        {},
      );
      expect(brains.documents.delete).toHaveBeenCalledWith(
        { params: { brainId: 'p1', documentId: PLAN_ID } },
        {},
      );

      brains.documents.move.mockResolvedValueOnce({});
      const moved = await callBrainSkills('fileMove', {
        body: { scope: 'project', name: 'demo', from: 'guide.md', to: 'references/guide.md' },
      });
      expect(await moved.json()).toEqual({
        from: 'guide.md',
        to: 'references/guide.md',
        toDocumentPath: file('references/guide.md'),
      });
      expect(brains.documents.move).toHaveBeenCalledWith(
        {
          params: { brainId: 'p1', documentId: PLAN_ID },
          body: { path: file('references/guide.md') },
        },
        {},
      );
      expect(takeCalls().sort()).toEqual([
        'brains.documents.delete',
        'brains.documents.lookup',
        'brains.documents.lookup',
        'brains.documents.move',
        'brains.skills.get',
        'brains.skills.get',
      ]);
    });

    it('kept as a stored file on Cloud is saved by an upload that replaces it', async () => {
      stored.cloud = true;
      onTestFinished(() => {
        stored.cloud = false;
      });
      brains.documents.content.lookup.mockRejectedValueOnce(await missing('scripts/run.sh'));
      brains.assets.lookup.mockResolvedValueOnce(
        linkedAssetItem('scripts/run.sh', 'https://files.example/run.sh', {
          id: 'ast_1',
          etag: ETAG,
        }),
      );
      stored.runUpload.mockResolvedValueOnce({ kind: 'completed' });
      const saved = await callBrainSkills('filePut', {
        body: { scope: 'project', name: 'demo', path: 'scripts/run.sh', content: 'echo hi\n' },
      });
      expect(saved.status).toBe(200);
      expect(stored.runUpload).toHaveBeenCalledWith(
        expect.objectContaining({
          request: {
            target: { kind: 'replace', assetId: 'ast_1', ifMatch: ETAG },
            size: 8,
            contentType: '',
          },
        }),
      );
      expect(brains.documents.content.write).not.toHaveBeenCalled();
      takeCalls();
    });
  });

  it.each([
    [{ scope: 'last' }, 1],
    [{}, 1],
    [{ scope: 'count', count: 3 }, 3],
    [{ scope: 'file' }, 'all'],
    [{ scope: 'session' }, 'all'],
  ] as const)(
    'undoes %j as %j steps of the session under the document ID its path looks up',
    async (selection, steps) => {
      const idempotencyKey = crypto.randomUUID();
      onTestFinished(() => brains.documents.undo.mockReset());
      brains.documents.undo.mockResolvedValueOnce({
        undoneSteps: 1,
        undone: true,
        outcome: 'projection_held',
        saved: false,
        nextStep: 're_read',
        detail: null,
      });

      const response = await callBrainFiles('undoAgentEdits', {
        body: {
          documentPath: 'plan.md',
          connectionId: 'c1',
          agentId: 'c1',
          idempotencyKey,
          ...selection,
        },
      });

      expect(await response.json()).toMatchObject({
        undone: true,
        outcome: 'projection-held',
        saved: false,
        nextStep: 're-read',
      });
      expect(brains.documents.lookup).toHaveBeenCalledWith({ brainId: 'p1', path: 'plan.md' }, {});
      expect(brains.documents.undo).toHaveBeenCalledWith(
        { brainId: 'p1', documentId: PLAN_ID, sessionId: 'c1', steps, idempotencyKey },
        {},
      );
    },
  );

  it('answers resolve-ref from getSkill, and none when the skill is missing', async () => {
    brains.skills.get.mockResolvedValueOnce(brainSkill('x'));
    expect(await (await callBrainSkills('resolveRef', { query: { ref: 'x' } })).json()).toEqual({
      kind: 'local',
      scope: 'project',
      name: 'x',
      dir: '.agents/skills/x',
    });
    brains.skills.get.mockRejectedValueOnce(await refused(404, 'Skill not found.'));
    expect(await (await callBrainSkills('resolveRef', { query: { ref: 'y' } })).json()).toEqual({
      kind: 'none',
    });
  });

  it('reports each failed skill in a bulk import and imports the rest', async () => {
    brains.skills.import
      .mockResolvedValueOnce(imported('a'))
      .mockRejectedValueOnce(await refused(404, 'Not in source.'))
      .mockResolvedValueOnce(imported('c'));
    const response = await callBrainSkills('importEach', {
      body: { scope: 'project', source: 'o/r', skills: ['a', 'b', 'c'] },
    });
    expect(await response.json()).toEqual({
      imported: 2,
      alreadyImported: 0,
      failed: 1,
      results: [
        { requested: 'a', status: 'imported', name: 'a', warnings: [], warningCodes: [] },
        {
          requested: 'b',
          status: 'failed',
          error: 'Not in source.',
          warnings: [],
          warningCodes: [],
        },
        { requested: 'c', status: 'imported', name: 'c', warnings: [], warningCodes: [] },
      ],
    });
  });

  it.each([
    [
      'a refusal for the whole request',
      () => refused(503, 'skills.sh is unreachable.', { reason: 'registry_unreachable' }),
      'skills.sh is unreachable.',
    ],
    [
      'an authorization refusal',
      () => serverRefused('permission', { permission: 'can_edit' }),
      EDIT_ACCESS_COPY,
    ],
    [
      'an upgrade refusal',
      () =>
        refused(409, 'Update required.', {
          reason: 'client-outdated',
          minAppVersion: '2.0.0',
          appVersion: '1.0.0',
        }),
      'Reload the page to keep working with this brain.',
    ],
    ['a transport failure', async () => new TypeError('Failed to fetch'), 'Failed to fetch'],
  ])(
    'stops a bulk import at %s and says why each later skill did not run',
    async (_label, failure, reason) => {
      brains.skills.import
        .mockResolvedValueOnce(imported('a'))
        .mockRejectedValueOnce(await failure())
        .mockResolvedValue(imported('unexpected'));
      const response = await callBrainSkills('importEach', {
        body: { scope: 'project', source: 'o/r', skills: ['a', 'b', 'c', 'd'] },
      });
      expect(brains.skills.import).toHaveBeenCalledTimes(2);
      const skipped = `Not attempted after b failed: ${reason}`;
      expect(await response.json()).toMatchObject({
        imported: 1,
        failed: 3,
        results: [
          { requested: 'a', status: 'imported', name: 'a' },
          { requested: 'b', status: 'failed', error: reason },
          { requested: 'c', status: 'failed', error: skipped },
          { requested: 'd', status: 'failed', error: skipped },
        ],
      });
    },
  );

  it('rejects an aborted bulk import once its started import settles', async () => {
    const controller = new AbortController();
    brains.skills.import.mockImplementation(
      (_input: unknown, { signal }: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason));
        }),
    );
    onTestFinished(() => brains.skills.import.mockReset());
    const response = callBrainSkills('importEach', {
      body: { scope: 'project', source: 'o/r', skills: ['a', 'b'] },
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(brains.skills.import).toHaveBeenCalledTimes(1));
    controller.abort();
    await expect(response).rejects.toMatchObject({ name: 'AbortError' });
    expect(brains.skills.import).toHaveBeenCalledTimes(1);
  });

  it('updates each named skill through the brain API and counts the missing and source-gone ones as not found', async () => {
    const reimport = brains.skills.reimport;
    onTestFinished(() => reimport.mockReset());
    reimport
      .mockResolvedValueOnce(
        reimported('a', 'o/r', {
          updated: true,
          warnings: [{ code: 'skill_body_too_long', detail: 'w' }],
        }),
      )
      .mockResolvedValueOnce(reimported('b', 'o/r', { updated: false }))
      .mockRejectedValueOnce(
        await reimportRefused(400, 'This skill has no recorded import source to update from.', {
          reason: 'invalid_request',
          type: 'urn:openknowledge:error:invalid-request',
          detail: 'NOT_IMPORTED',
        }),
      )
      .mockRejectedValueOnce(
        await reimportRefused(404, 'Skill is not installed.', {
          type: 'urn:openknowledge:error:not-found',
        }),
      )
      .mockRejectedValueOnce(
        await reimportRefused(404, 'Could not locate this skill in its source anymore.', {
          type: 'urn:openknowledge:error:not-found',
        }),
      )
      .mockResolvedValueOnce(reimported('f', 'x/y', { updated: true }));
    const response = await callBrainSkills('reimportEach', {
      body: { scope: 'project', names: ['a', 'b', 'c', 'd', 'e', 'a', 'f'] },
    });
    expect(reimport.mock.calls.map(([input]) => input)).toEqual(
      ['a', 'b', 'c', 'd', 'e', 'f'].map((name) => ({ params: { brainId: 'p1', name } })),
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await response.json()).toEqual({
      updated: 2,
      upToDate: 1,
      failed: 3,
      results: [
        {
          requested: 'a',
          status: 'updated',
          source: 'o/r',
          warnings: ['w'],
          warningCodes: ['skill-body-too-long'],
        },
        { requested: 'b', status: 'up-to-date', source: 'o/r', warnings: [], warningCodes: [] },
        {
          requested: 'c',
          status: 'failed',
          error: 'This skill has no recorded import source to update from.',
          warnings: [],
          warningCodes: [],
        },
        { requested: 'd', status: 'not-found', warnings: [], warningCodes: [] },
        { requested: 'e', status: 'not-found', warnings: [], warningCodes: [] },
        { requested: 'f', status: 'updated', source: 'x/y', warnings: [], warningCodes: [] },
      ],
    });
  });

  it('names the server refusal on each skill whose update failed', async () => {
    const reimport = brains.skills.reimport;
    onTestFinished(() => reimport.mockReset());
    reimport
      .mockRejectedValueOnce(
        await reimportRefused(400, 'Could not fetch source.', {
          reason: 'invalid_request',
          detail: 'remote: Repository not found.',
        }),
      )
      .mockRejectedValueOnce(
        await reimportRefused(400, 'Invalid skill name.', { reason: 'invalid_request' }),
      );

    const response = await callBrainSkills('reimportEach', {
      body: { scope: 'project', names: ['moved-away', 'bad'] },
    });

    expect(await response.json()).toEqual({
      updated: 0,
      upToDate: 0,
      failed: 2,
      results: [
        {
          requested: 'moved-away',
          status: 'failed',
          error: 'Could not fetch source.',
          warnings: [],
          warningCodes: [],
        },
        {
          requested: 'bad',
          status: 'failed',
          error: 'Invalid skill name.',
          warnings: [],
          warningCodes: [],
        },
      ],
    });
  });

  it('stops a bulk update at a refusal for the whole request and says why each later skill did not run', async () => {
    const reimport = brains.skills.reimport;
    onTestFinished(() => reimport.mockReset());
    reimport
      .mockResolvedValueOnce(reimported('a', 'o/r', { updated: true }))
      .mockRejectedValueOnce(await serverRefused('permission', { permission: 'can_edit' }))
      .mockResolvedValue(reimported('unexpected', 'o/r', { updated: true }));
    const response = await callBrainSkills('reimportEach', {
      body: { scope: 'project', names: ['a', 'b', 'c'] },
    });
    expect(reimport).toHaveBeenCalledTimes(2);
    expect(await response.json()).toMatchObject({
      updated: 1,
      upToDate: 0,
      failed: 2,
      results: [
        { requested: 'a', status: 'updated' },
        { requested: 'b', status: 'failed', error: EDIT_ACCESS_COPY },
        {
          requested: 'c',
          status: 'failed',
          error: `Not attempted after b failed: ${EDIT_ACCESS_COPY}`,
        },
      ],
    });
  });
});
