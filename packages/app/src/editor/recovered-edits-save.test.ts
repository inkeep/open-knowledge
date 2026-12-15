import {
  classifyPublicApiError,
  createPublicApiClient,
} from '@inkeep/openknowledge-core/public-api';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { documentItem } from '@/test-utils/file-items.test-helper';
import { advanceAccountSession } from '../lib/account-session';
import { connectBrainApi } from '../lib/brain-api-support';
import { idempotencyKeyOf } from '../lib/keyed-file-change.test-helper';
import { ProviderPool } from './provider-pool.test-helper';
import { readRecoveredEdits, removeRecoveredEdit, saveRecoveredEdit } from './recovered-edits';
import {
  recoveryDocumentCreation,
  saveRecoveredEditAsDocument,
  subscribeRecoveryDocumentCreation,
} from './recovered-edits-save';
import { localBrainScope } from './stored-names.test-helper';

const destination = vi.hoisted(() => ({
  namespace: '/projects/recovery-save',
  projectId: 'local',
  origin: 'https://recovery.example',
  principal: null as { id: string } | null,
}));
vi.mock('../lib/brain-capabilities', async (original) => ({
  ...(await original<typeof import('../lib/brain-capabilities')>()),
  resolveStorageNamespace: () => destination.namespace,
  publicApiBrainId: () => destination.projectId,
  getBrowserBrainPrincipal: () => destination.principal,
}));
vi.mock('../lib/public-api-client', async (original) => ({
  ...(await original<typeof import('../lib/public-api-client')>()),
  currentBrainPublicApiDestination: () => ({ origin: destination.origin }),
}));

vi.mock('../lib/brain-api-support', async (original) => ({
  ...(await original<typeof import('../lib/brain-api-support')>()),
  connectBrainApi: vi.fn(),
}));
vi.mock('./recovered-edits-notice', () => ({
  showRecoveredEdit: vi.fn(),
  showRecoveryFailure: vi.fn(),
}));
const scope = { namespace: '/projects/recovery-save', storageScope: localBrainScope() };
const pools: ProviderPool[] = [];
const send = vi.fn<typeof fetch>();

beforeEach(() => {
  Object.assign(destination, {
    namespace: scope.namespace,
    projectId: 'local',
    origin: 'https://recovery.example',
    principal: null,
  });
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://recovery.example',
    validation: 'except-outputs',
    fetch: send,
  });
  vi.mocked(connectBrainApi).mockResolvedValue({ brainId: 'local', api });
  send.mockResolvedValue(
    Response.json({ document: { path: 'folder/draft (recovered).md' } }, { status: 201 }),
  );
});
afterEach(async () => {
  for (const pool of pools.splice(0)) pool.dispose();
  send.mockReset();
  for (const edit of await readRecoveredEdits(scope)) await removeRecoveredEdit(scope, edit.id);
  vi.restoreAllMocks();
  vi.clearAllMocks();
});
function makePool() {
  const pool = new ProviderPool(3, 'ws://localhost:1/collab', {
    storageNamespace: scope.namespace,
  });
  vi.spyOn(pool.session.websocket, 'connect').mockResolvedValue();
  pools.push(pool);
  pool.setRecoveryDocumentCreation({ initialContent: true, editorOpenByteLimit: null });
  return pool;
}
function backup(markdown = '# Offline\n', editorKind: 'markdown' | 'text' = 'markdown') {
  return saveRecoveredEdit(scope, {
    docName: 'folder/draft',
    branch: 'main',
    markdown,
    editorKind,
  });
}
function submittedBody(index = 0): unknown {
  const body = send.mock.calls[index]?.[1]?.body;
  if (typeof body !== 'string') throw new Error('Expected JSON document create');
  return JSON.parse(body);
}

test('recovery waits for one atomic content-create acknowledgement and retains the backup until it succeeds', async () => {
  const pool = makePool();
  const open = vi.spyOn(pool, 'open');
  const edit = await backup();
  const answer = Promise.withResolvers<Response>();
  send.mockReturnValue(answer.promise);
  let settled = false;
  const saving = saveRecoveredEditAsDocument(scope, edit).then((name) => {
    settled = true;
    return name;
  });
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
  expect(submittedBody()).toMatchObject({
    path: 'folder/draft (recovered).md',
    content: edit.markdown,
  });
  expect(settled).toBe(false);
  expect(await readRecoveredEdits(scope)).toContainEqual(expect.objectContaining(edit));
  answer.resolve(
    Response.json({ document: { path: 'folder/draft (recovered).md' } }, { status: 201 }),
  );
  expect(await saving).toEqual({
    docName: 'folder/draft (recovered)',
    path: 'folder/draft (recovered).md',
  });
  expect(open).not.toHaveBeenCalled();
});

test('a local recovery above the Cloud editor limit is submitted intact to its destination host', async () => {
  makePool();
  const edit = await backup('😀'.repeat(131073));
  expect((await saveRecoveredEditAsDocument(scope, edit)).docName).toBe('folder/draft (recovered)');
  expect(submittedBody()).toMatchObject({ content: edit.markdown });
});

test.each([
  [400, 'BAD_REQUEST', 'too_large', 'Source exceeds the destination 4 MiB limit'],
  [503, 'SERVICE_UNAVAILABLE', 'busy', 'Project editing capacity is full'],
] as const)(
  'a destination refusal %s preserves its exact reason and creates no empty-page fallback',
  async (status, code, reason, message) => {
    const pool = makePool();
    const open = vi.spyOn(pool, 'open');
    const edit = await backup();
    send.mockResolvedValue(
      Response.json({ defined: true, code, message, data: { reason } }, { status }),
    );
    const error = await saveRecoveredEditAsDocument(scope, edit).catch((cause: unknown) => cause);
    expect(classifyPublicApiError(error)).toMatchObject({ defined: true, data: { reason } });
    expect((error as Error).message).toBe(message);
    expect(send).toHaveBeenCalledOnce();
    expect(submittedBody()).toMatchObject({ content: edit.markdown });
    expect(open).not.toHaveBeenCalled();
    expect(await readRecoveredEdits(scope)).toContainEqual(expect.objectContaining(edit));
  },
);

test('reopening the brain reuses the numbered request and follows the renamed document', async () => {
  const pool = makePool();
  const edit = await backup('saved as a numbered sibling');
  send
    .mockResolvedValueOnce(
      Response.json(
        {
          defined: true,
          code: 'DOC_ALREADY_EXISTS',
          message: 'File already exists',
        },
        { status: 409 },
      ),
    )
    .mockRejectedValueOnce(new TypeError('Failed to fetch'));
  await expect(saveRecoveredEditAsDocument(scope, edit)).rejects.toThrow();
  pool.dispose();
  makePool();
  const stored = (await readRecoveredEdits(scope)).find(({ id }) => id === edit.id);
  if (!stored) throw new Error('missing recovery copy');
  const document = documentItem('folder/draft (recovered) 2.md');
  const path = 'archive/renamed.md';
  send
    .mockResolvedValueOnce(Response.json({ document }, { status: 201 }))
    .mockResolvedValueOnce(
      Response.json({ document: { ...document, path }, content: edit.markdown }),
    );
  expect(await saveRecoveredEditAsDocument(scope, stored)).toEqual({
    docName: 'archive/renamed',
    path,
  });
  expect(send.mock.calls[3]?.[1]?.method).toBe('GET');
  expect(new URL(String(send.mock.calls[3]?.[0])).pathname).toBe(
    `/v1/brains/local/documents/${document.id}/content`,
  );
  expect(submittedBody(1)).toMatchObject({
    path: 'folder/draft (recovered) 2.md',
    idempotencyKey: expect.any(String),
  });
  expect(submittedBody(2)).toEqual(submittedBody(1));
  expect(idempotencyKeyOf(send.mock.calls[0]?.[1]?.body)).not.toBe(
    idempotencyKeyOf(send.mock.calls[1]?.[1]?.body),
  );
});

test('an expired recovery save checks the original path without writing another copy', async () => {
  makePool();
  const edit = await backup('saved before a long outage');
  const path = 'folder/draft (recovered).md';
  send.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  await expect(saveRecoveredEditAsDocument(scope, edit)).rejects.toThrow();
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600_000);
  send.mockResolvedValueOnce(Response.json({ document: { path }, content: edit.markdown }));
  expect((await saveRecoveredEditAsDocument(scope, edit)).path).toBe(path);
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1]?.[1]?.method).toBe('GET');
  expect(new URL(String(send.mock.calls[1]?.[0])).searchParams.get('path')).toBe(path);
});

test.each(['lost reply', 'unsent'])(
  'switching brains in one tab preserves the outcome of the other tab’s save (%s)',
  async (outcome) => {
    makePool();
    const edit = await backup();
    const ready = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    vi.mocked(connectBrainApi).mockImplementationOnce(async (_validation, options) => ({
      brainId: 'local',
      api: createPublicApiClient({
        connection: { connectionType: 'cli' },
        origin: destination.origin,
        validation: 'except-outputs',
        fetch: async (url, init) => {
          ready.resolve();
          await resume.promise;
          options?.beforeSend?.();
          return send(url, init);
        },
      }),
    }));
    const first = saveRecoveredEditAsDocument(scope, edit);
    await ready.promise;
    const [pending] = await readRecoveredEdits(scope);
    const key = pending?.saveAttempt?.idempotencyKey;
    expect(key).toEqual(expect.any(String));
    if (outcome === 'unsent') {
      const second = saveRecoveredEditAsDocument(scope, edit);
      destination.namespace = '/projects/other';
      await expect(second).rejects.toThrow('Recovery destination changed');
      expect(send).not.toHaveBeenCalled();
    } else {
      send.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      await expect(saveRecoveredEditAsDocument(scope, edit)).rejects.toThrow();
      destination.namespace = '/projects/other';
    }
    resume.resolve();
    await expect(first).rejects.toThrow('Recovery destination changed');
    destination.namespace = scope.namespace;
    const document = documentItem('folder/draft (recovered).md');
    if (outcome === 'unsent') vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600_000);
    send
      .mockResolvedValueOnce(Response.json({ document }, { status: 201 }))
      .mockResolvedValueOnce(Response.json({ document, content: edit.markdown }));
    expect((await saveRecoveredEditAsDocument(scope, edit)).path).toBe(document.path);
    if (outcome === 'lost reply') {
      expect(submittedBody(1)).toEqual(submittedBody(0));
      expect(send.mock.calls[2]?.[1]?.method).toBe('GET');
    } else {
      expect(send.mock.calls.map(([, init]) => init?.method)).toEqual(['POST']);
      expect(submittedBody()).toMatchObject({ idempotencyKey: expect.any(String) });
      expect(idempotencyKeyOf(send.mock.calls[0]?.[1]?.body)).not.toBe(key);
    }
  },
);

test.each(['document ID', 'content'])(
  'a replay keeps the backup when the current %s differs',
  async (change) => {
    makePool();
    const edit = await backup();
    const document = documentItem('folder/draft (recovered).md');
    send
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(Response.json({ document }, { status: 201 }))
      .mockResolvedValueOnce(
        Response.json({
          document:
            change === 'document ID' ? { ...document, id: documentItem('other.md').id } : document,
          content: change === 'content' ? 'changed' : edit.markdown,
        }),
      );
    await expect(saveRecoveredEditAsDocument(scope, edit)).rejects.toThrow();
    await expect(saveRecoveredEditAsDocument(scope, edit)).rejects.toThrow(
      'Recovery destination changed',
    );
    expect(await readRecoveredEdits(scope)).toContainEqual(
      expect.objectContaining({
        ...edit,
        saveAttempt: expect.objectContaining({
          idempotencyKey: idempotencyKeyOf(send.mock.calls[0]?.[1]?.body),
        }),
      }),
    );
  },
);

test('a committed refusal checks the saved document immediately', async () => {
  makePool();
  const edit = await backup();
  const path = 'folder/draft (recovered).md';
  send
    .mockResolvedValueOnce(
      Response.json(
        {
          defined: true,
          code: 'STORAGE_ERROR',
          message: 'No advice',
          data: { committed: true },
        },
        { status: 503 },
      ),
    )
    .mockResolvedValueOnce(Response.json({ document: { path }, content: edit.markdown }));
  expect((await saveRecoveredEditAsDocument(scope, edit)).path).toBe(path);
  expect(send.mock.calls[1]?.[1]?.method).toBe('GET');
});

test('a refusal before a name collision still lets the next save choose a numbered sibling', async () => {
  makePool();
  const edit = await backup('refused before a collision');
  const path = 'folder/draft (recovered) 2.md';
  send.mockResolvedValueOnce(
    Response.json(
      {
        defined: true,
        code: 'TOO_MANY_AGENT_SESSIONS',
        message: 'Busy',
        data: { committed: false },
      },
      { status: 503 },
    ),
  );
  await expect(saveRecoveredEditAsDocument(scope, edit)).rejects.toThrow('Busy');
  expect(await readRecoveredEdits(scope)).toContainEqual(edit);
  send
    .mockResolvedValueOnce(
      Response.json(
        {
          defined: true,
          code: 'DOC_ALREADY_EXISTS',
          message: 'File already exists',
        },
        { status: 409 },
      ),
    )
    .mockResolvedValueOnce(Response.json({ document: { path } }, { status: 201 }));
  expect((await saveRecoveredEditAsDocument(scope, edit)).path).toBe(path);
  expect(submittedBody(2)).toMatchObject({ path, content: edit.markdown });
  expect(idempotencyKeyOf(send.mock.calls[1]?.[1]?.body)).not.toBe(
    idempotencyKeyOf(send.mock.calls[0]?.[1]?.body),
  );
});

test.each(['replayed', 'expired'])(
  'a missing destination after the %s save keeps the backup without creating another copy',
  async (caseName) => {
    makePool();
    const edit = await backup(caseName);
    send.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await expect(saveRecoveredEditAsDocument(scope, edit)).rejects.toThrow();
    if (caseName === 'expired') {
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600_000);
    } else {
      send.mockResolvedValueOnce(
        Response.json({ document: documentItem('folder/draft (recovered).md') }, { status: 201 }),
      );
    }
    send.mockResolvedValueOnce(
      Response.json(
        {
          defined: true,
          code: 'NOT_FOUND',
          message: 'Missing',
          data: { resource: 'document' },
        },
        { status: 404 },
      ),
    );
    await expect(saveRecoveredEditAsDocument(scope, edit)).rejects.toThrow('Missing');
    expect(send.mock.calls.map(([, init]) => init?.method)).toEqual(
      caseName === 'expired' ? ['POST', 'GET'] : ['POST', 'POST', 'GET'],
    );
    expect(await readRecoveredEdits(scope)).toContainEqual(expect.objectContaining(edit));
  },
);

test('an already occupied recovery path after a lost reply does not advance the suffix', async () => {
  makePool();
  const edit = await backup('original recovery');
  send.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  await expect(saveRecoveredEditAsDocument(scope, edit)).rejects.toThrow();
  send
    .mockResolvedValueOnce(
      Response.json(
        {
          defined: true,
          code: 'DOC_ALREADY_EXISTS',
          message: 'File already exists',
        },
        { status: 409 },
      ),
    )
    .mockResolvedValueOnce(
      Response.json({
        document: { path: 'folder/draft (recovered).md' },
        content: 'changed since saving',
      }),
    );
  await expect(saveRecoveredEditAsDocument(scope, edit)).rejects.toThrow(
    'Recovery destination changed',
  );
  expect(submittedBody(1)).toEqual(submittedBody(0));
  expect(send.mock.calls[2]?.[1]?.method).toBe('GET');
  expect(await readRecoveredEdits(scope)).toContainEqual(expect.objectContaining(edit));
});

test('a name collision retries the atomic content create with the next name', async () => {
  makePool();
  const edit = await backup();
  send
    .mockResolvedValueOnce(
      Response.json(
        {
          defined: true,
          code: 'DOC_ALREADY_EXISTS',
          message: 'File already exists',
        },
        { status: 409 },
      ),
    )
    .mockResolvedValueOnce(
      Response.json({ document: { path: 'folder/draft (recovered) 2.md' } }, { status: 201 }),
    );
  expect((await saveRecoveredEditAsDocument(scope, edit)).path).toBe(
    'folder/draft (recovered) 2.md',
  );
  expect(submittedBody(0)).toMatchObject({
    path: 'folder/draft (recovered).md',
    content: edit.markdown,
  });
  expect(submittedBody(1)).toMatchObject({
    path: 'folder/draft (recovered) 2.md',
    content: edit.markdown,
  });
});

test.each([
  {
    docName: 'folder/config.json',
    expected: 'folder/config (recovered).json',
    retried: 'folder/config (recovered 2).json',
  },
  {
    docName: 'folder/Makefile',
    expected: 'folder/recovered/Makefile',
    retried: 'folder/recovered 2/Makefile',
  },
])(
  'a $docName recovery keeps a text-document-compatible name',
  async ({ docName, expected, retried }) => {
    makePool();
    const edit = await saveRecoveredEdit(scope, {
      docName,
      branch: 'main',
      markdown: 'recovered bytes\n',
      editorKind: 'text',
    });
    send.mockResolvedValueOnce(
      Response.json(
        {
          defined: true,
          code: 'DOC_ALREADY_EXISTS',
          message: 'File already exists',
        },
        { status: 409 },
      ),
    );
    await saveRecoveredEditAsDocument(scope, edit);
    expect(submittedBody(0)).toMatchObject({ path: expected, content: edit.markdown });
    expect(submittedBody(1)).toMatchObject({ path: retried, content: edit.markdown });
  },
);

test.each(['project', 'endpoint', 'account'] as const)(
  'a recovery owner refuses a different active %s before sending any content',
  async (change) => {
    makePool();
    const edit = await backup();
    if (change === 'project') {
      destination.namespace = '/projects/other';
      destination.projectId = 'other';
    }
    if (change === 'endpoint') destination.origin = 'https://other.example';
    if (change === 'account') destination.principal = { id: 'other-owner' };
    const other = createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: destination.origin,
      validation: 'except-outputs',
      fetch: send,
    });
    vi.mocked(connectBrainApi).mockResolvedValue({
      brainId: destination.projectId,
      api: other,
    });
    await expect(saveRecoveredEditAsDocument(scope, edit)).rejects.toThrow(
      'Recovery destination changed',
    );
    expect(send).not.toHaveBeenCalled();
    expect(await readRecoveredEdits(scope)).toContainEqual(edit);
  },
);

test.each(['local', 'other'])(
  'a host switch while connecting leaves no unsent recovery attempt with brain ID %s',
  async (brainId) => {
    makePool();
    const edit = await backup();
    vi.mocked(connectBrainApi).mockImplementation(async () => {
      destination.namespace = '/projects/other';
      destination.projectId = brainId;
      destination.origin = 'https://other.example';
      return {
        brainId,
        api: createPublicApiClient({
          connection: { connectionType: 'cli' },
          origin: destination.origin,
          validation: 'except-outputs',
          fetch: send,
        }),
      };
    });
    await expect(saveRecoveredEditAsDocument(scope, edit)).rejects.toThrow(
      'Recovery destination changed',
    );
    expect(send).not.toHaveBeenCalled();
    expect(await readRecoveredEdits(scope)).toEqual([edit]);
  },
);

test('recovery ownership is rechecked at actual dispatch after asynchronous request preparation', async () => {
  makePool();
  const edit = await backup();
  vi.mocked(connectBrainApi).mockImplementation(async (_validation, options) => ({
    brainId: 'local',
    api: createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: 'https://recovery.example',
      validation: 'except-outputs',
      fetch: async (url, init) => {
        destination.namespace = '/projects/other';
        options?.beforeSend?.();
        return send(url, init);
      },
    }),
  }));
  await expect(saveRecoveredEditAsDocument(scope, edit)).rejects.toThrow(
    'Recovery destination changed',
  );
  expect(send).not.toHaveBeenCalled();
  expect(await readRecoveredEdits(scope)).toContainEqual(expect.objectContaining(edit));
});

test('an account session replacement cannot reuse an old recovery registration', async () => {
  makePool();
  const edit = await backup();
  advanceAccountSession();
  await expect(saveRecoveredEditAsDocument(scope, edit)).rejects.toThrow(
    'Recovery destination changed',
  );
  expect(send).not.toHaveBeenCalled();
});

test.each([false, true])(
  'capability subscription follows recreated pools (registered initially: %s)',
  (registeredInitially) => {
    let first = registeredInitially ? makePool() : undefined;
    const notify = vi.fn(() => recoveryDocumentCreation(scope));
    const unsubscribe = subscribeRecoveryDocumentCreation(scope, notify);
    try {
      first ??= makePool();
      first.setRecoveryDocumentCreation({ initialContent: true, editorOpenByteLimit: null });
      expect(notify).toHaveLastReturnedWith({ initialContent: true, editorOpenByteLimit: null });
      first.dispose();
      expect(notify).toHaveLastReturnedWith(null);
      const second = makePool();
      expect(notify).toHaveLastReturnedWith({ initialContent: true, editorOpenByteLimit: null });
      unsubscribe();
      const calls = notify.mock.calls.length;
      second.setRecoveryDocumentCreation({ initialContent: false, editorOpenByteLimit: null });
      expect(notify).toHaveBeenCalledTimes(calls);
    } finally {
      unsubscribe();
    }
  },
);
