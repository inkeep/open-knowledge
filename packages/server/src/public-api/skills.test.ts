import type { TrashEntry } from '@inkeep/openknowledge-core';
import { SKILL_CONTENT_LIST_MAX_BYTES } from '@inkeep/openknowledge-core/public-api';
import { describe, expect, test, vi } from 'vitest';
import { memoryStore } from '../bash/crdt-fs.test-helper.ts';
import type { ExecCallOutcome } from '../bash/exec-call.ts';
import { refusalOf } from '../bash/refusals.ts';
import type { BrainApplication } from '../brain-application.ts';
import {
  type BrainEditingDependencies,
  editBrainDocument,
  StaleEtagError,
} from '../brain-editing.ts';
import {
  BrainOperationError,
  CommittedChangeError,
  operationProblem,
  payloadTooLarge,
} from '../brain-operation-error.ts';
import { ConcurrentOverwriteRefusedError } from '../concurrent-overwrite-refused-error.ts';
import { GIT_URL_NOT_ALLOWED } from '../skill-git-spec-guard.ts';
import { SourceNotAvailableError } from '../skills-marketplace/acquire.ts';
import type { ServedSkill } from '../skills-served/catalog.ts';
import { createSkillCatalog, type SkillCatalog } from '../skills-served/catalog.ts';
import { skillLinkRefusal, skillStoreRefusal } from '../skills-served/skill-store-refusals.ts';
import { storedSkillProvenanceHost } from '../skills-served/stored-skill-provenance.ts';
import { skillSourceProblem } from '../skills-served/studio-marketplace.ts';
import { type LocalSkillHost, studioSkillStores } from '../skills-served/studio-store.ts';
import type { BrainCapacityReader } from '../storage/brain-capacity.ts';
import { AgentWriteRefusedError, StaleStagedWriteError } from '../storage/providers.ts';
import { documentEtag } from '../version-hash.ts';
import { type BrainSkillsPublicApiOptions, createBrainSkillsPublicApi } from './skills.ts';

const pathIds = {
  fileById: async (_kind: string, id: string) => ({ kind: 'folder', id, path: id }),
  fileAtPath: async (_kind: string, path: string) => ({ kind: 'folder', id: path, path }),
} as unknown as BrainSkillsPublicApiOptions['namespace'];

const writer: ServedSkill = {
  name: 'writer',
  path: '.agents/skills/writer',
  copies: ['.agents/skills/writer'],
  servable: true,
  description: 'Writes.',
  frontmatter: { name: 'writer', description: 'Writes.' },
  files: [],
};

async function deleteSkill(
  headers: Record<string, string>,
  onWriter: (writer: { readonly id: string; readonly displayName?: string }) => void = () => {},
  localSkills?: LocalSkillHost,
) {
  const deleteDocuments = vi.fn(async () => ({ ok: true }));
  const application = {
    skills: {
      listServedSkills: async () => [writer],
      listServedSkillsWithRevision: async () => ({ skills: [writer], revision: undefined }),
      revision: async () => undefined,
      readServedSkill: async () => undefined,
      readServedSkillFile: async () => undefined,
    },
    docRegistry: { catalogSnapshot: () => [], folderGraph: () => [] },
    deleteDocuments,
  } as unknown as BrainApplication;
  const stores = studioSkillStores(application, {
    runSkillCommand: vi.fn(),
    readStoredHead: vi.fn(),
    ...(localSkills === undefined ? {} : { localSkills }),
  });
  const { skills } = createBrainSkillsPublicApi({
    namespace: pathIds,
    websiteTransport: { fetch: globalThis.fetch },

    projectId: 'local',
    ...(stores === undefined
      ? {}
      : {
          stores: (writer: Parameters<typeof stores>[0]) => {
            onWriter(writer);
            return stores(writer);
          },
        }),
    authorize: async () => ({
      outcome: 'resolved',
      context: { workspaceId: 'local', actor: { kind: 'principal', id: 'person' } },
      principal: { id: 'person', source: 'test' },
    }),
  });
  const response = await skills(
    new Request(
      'https://project.example/v1/brains/local/skills/writer?folderId=.agents/skills/writer',
      {
        method: 'DELETE',
        headers: { 'openknowledge-connection-type': 'cli', ...headers },
      },
    ),
  );
  expect(response?.status).toBe(200);
  return deleteDocuments.mock.calls.map(
    ([request]) =>
      (
        request as {
          attribution: {
            actor: string;
            session: string;
            onBehalfOf?: string;
            summary?: string;
            writer?: unknown;
          };
        }
      ).attribution,
  );
}

function skillWriteApi(
  served: readonly ServedSkill[],
  options: Pick<BrainSkillsPublicApiOptions, 'capacity' | 'catalogTrash'> = {},
  trashEntry?: TrashEntry,
) {
  const editDocument = vi.fn<BrainApplication['editDocument']>();
  const deleteDocuments = vi.fn(async () => ({
    ok: true,
    ...(trashEntry && { trashEntryId: trashEntry.id, trashEntry }),
  }));
  const files = memoryStore(FORKED_FILES);
  const readStoredHead = vi.fn(files.ledger.readStoredHead);
  const beforeWrite = vi.fn();
  const docRegistry = {
    idForPath: (path: string) => path,
    catalogSnapshot: () => [],
    folderGraph: () => [],
    listSymlinks: vi.fn<() => { path: string; target: string }[]>(() => []),
    removeSymlink: vi.fn(async () => ({ ok: true })),
    createSymlink: vi.fn(async () => ({ ok: true })),
  };
  const application = {
    editDocument,
    signal: vi.fn(),
    skills: {
      listServedSkills: async () => served,
      listServedSkillsWithRevision: async () => ({ skills: served, revision: undefined }),
      revision: async () => undefined,
      readServedSkill: async () => undefined,
      readServedSkillFile: createSkillCatalog(files).readServedSkillFile,
    },
    docRegistry,
    deleteDocuments,
  } as unknown as BrainApplication;
  const runSkillCommand = vi.fn();
  const stores = studioSkillStores(application, {
    runSkillCommand,
    exclusiveSkillWrite: (write) => {
      beforeWrite();
      return write();
    },
    readStoredHead,
  });
  const { skills } = createBrainSkillsPublicApi({
    namespace: pathIds,
    websiteTransport: { fetch: globalThis.fetch },
    projectId: 'local',
    ...options,
    ...(stores === undefined ? {} : { stores }),
    authorize: async () => ({
      outcome: 'resolved',
      context: { workspaceId: 'local', actor: { kind: 'principal', id: 'person' } },
      principal: { id: 'person', source: 'test' },
    }),
  });
  return {
    skills,
    runSkillCommand,
    editDocument,
    deleteDocuments,
    readStoredHead,
    beforeWrite,
    docRegistry,
  };
}

test.each(['PUT', 'DELETE'])(
  '%s with If-Match: * requires an existing brain skill',
  async (method) => {
    const { skills, runSkillCommand } = skillWriteApi([]);
    const response = await skills(
      new Request(
        `https://project.example/v1/brains/local/skills/writer${method === 'DELETE' ? '?folderId=.agents/skills/writer' : ''}`,
        {
          method,
          headers: { 'If-Match': '*', 'content-type': 'application/json' },
          ...(method === 'PUT' && {
            body: JSON.stringify({ frontmatter: { description: 'Writes.' }, body: '' }),
          }),
        },
      ),
    );
    expect(response?.status).toBe(412);
    expect(runSkillCommand).not.toHaveBeenCalled();
  },
);

test('If-Match: * cannot recreate a listed skill that disappeared before the queued write', async () => {
  const { skills, editDocument, readStoredHead, beforeWrite } = skillWriteApi([writer]);
  beforeWrite.mockImplementationOnce(() =>
    readStoredHead.mockResolvedValue({ ok: false, reason: 'not-found' }),
  );
  const response = await skills(
    new Request('https://project.example/v1/brains/local/skills/writer', {
      method: 'PUT',
      headers: { 'If-Match': '*', 'content-type': 'application/json' },
      body: JSON.stringify({ frontmatter: { description: 'Writes.' }, body: '# Replacement' }),
    }),
  );
  expect(response?.status).toBe(412);
  expect(editDocument).not.toHaveBeenCalled();
});

test.each([
  ['PUT', { body: '# Replacement' }],
  ['PATCH', {}],
  ['PATCH', { body: '# Edit' }],
] as const)(
  'a conditional skill %s with %j refuses creation when the editor finds the document gone',
  async (method, content) => {
    const { skills, editDocument } = skillWriteApi([writer]);
    const createDocument = vi.fn();
    const kernel = {
      docRegistry: { resolveDocSpelling: () => undefined },
      documentReadService: { exists: () => false },
      sessionManager: { isClosingDocument: () => false },
      createDocument,
    } as unknown as BrainEditingDependencies;
    editDocument.mockImplementation((request) => editBrainDocument(kernel, request));
    const response = await skills(
      new Request('https://project.example/v1/brains/local/skills/writer', {
        method,
        headers: { 'If-Match': '*', 'content-type': 'application/json' },
        body: JSON.stringify({ frontmatter: { description: 'Writes.' }, ...content }),
      }),
    );
    expect(editDocument).toHaveBeenCalledOnce();
    expect(createDocument).not.toHaveBeenCalled();
    expect(response?.status).toBe(412);
  },
);

test('a PUT identifies a reserved property before writing the replacement', async () => {
  const { skills, editDocument } = skillWriteApi([writer]);
  const response = await call(skills, 'PUT', 'skills/writer', {
    frontmatter: { description: 'Writes.', frontmatter: 'reserved' },
    body: '',
  });
  expect(response?.status).toBe(400);
  expect(await response?.json()).toMatchObject({
    code: 'FRONTMATTER_MALFORMED',
    message: expect.stringContaining("'frontmatter' is reserved"),
  });
  expect(editDocument).not.toHaveBeenCalled();
});

test.each([{ frontmatter: { tags: ['new'] } }, { listChanges: { tags: { add: ['new'] } } }])(
  'a property PATCH with %j preserves the field error and explains how to replace the skill',
  async (patch) => {
    const { skills, editDocument } = skillWriteApi([writer]);
    editDocument.mockRejectedValueOnce(
      new BrainOperationError({
        status: 400,
        type: 'urn:openknowledge:error:invalid-frontmatter-patch',
        title: 'Frontmatter patch rejected.',
        options: { extensions: { fieldErrors: { tags: 'Duplicate key' } } },
      }),
    );
    const response = await call(skills, 'PATCH', 'skills/writer', patch);
    expect(response?.status).toBe(400);
    expect(await response?.json()).toMatchObject({
      code: 'FRONTMATTER_MALFORMED',
      message: expect.stringMatching(/brains_skills_replace.*tags: Duplicate key/),
    });
    expect(editDocument).toHaveBeenCalledOnce();
  },
);

test('a body PATCH reports malformed frontmatter without overwriting the skill', async () => {
  const { skills, editDocument, readStoredHead } = skillWriteApi([writer]);
  readStoredHead.mockResolvedValue({
    ok: true,
    content: '---\nname: [unclosed\n---\nOriginal.\n',
  });
  const response = await call(skills, 'PATCH', 'skills/writer', {
    body: '# Edited',
  });
  expect(response?.status).toBe(400);
  expect(await response?.json()).toMatchObject({
    code: 'FRONTMATTER_MALFORMED',
    message: expect.stringMatching(/does not parse.*brains_skills_replace.*parse_failed/),
  });
  expect(editDocument).not.toHaveBeenCalled();
});

test('a body PATCH reports a concurrent overwrite refusal without retrying the write', async () => {
  const { skills, editDocument } = skillWriteApi([writer]);
  editDocument.mockRejectedValueOnce(
    new ConcurrentOverwriteRefusedError('.agents/skills/writer/SKILL.md'),
  );
  const response = await call(skills, 'PATCH', 'skills/writer', { body: '# Edited' });
  expect(response?.status).toBe(409);
  expect(await response?.json()).toMatchObject({
    code: 'CONCURRENT_OVERWRITE_REFUSED',
    message: expect.not.stringMatching(/append|prepend/),
  });
  expect(editDocument).toHaveBeenCalledOnce();
});

test('a body PATCH refuses to overwrite properties that changed after the read', async () => {
  const { skills, editDocument } = skillWriteApi([writer]);
  const path = '.agents/skills/writer/SKILL.md';
  editDocument.mockRejectedValueOnce(new StaleEtagError('"changed"'));
  const response = await call(skills, 'PATCH', 'skills/writer', { body: '# Edited' });
  expect(editDocument).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ ifMatch: documentEtag(path, FORKED_FILES[path]) }),
  );
  expect(response?.status).toBe(409);
  expect(await response?.json()).toMatchObject({
    code: 'CONCURRENT_OVERWRITE_REFUSED',
    message: expect.not.stringMatching(/append|prepend/),
    data: { file: path },
  });
});

test('a create-only PUT cannot replace an existing skill', async () => {
  const { skills, editDocument, runSkillCommand } = skillWriteApi([writer]);
  const response = await call(skills, 'PUT', 'skills/writer', {
    createOnly: true,
    frontmatter: { description: 'New writer.' },
    body: '',
  });
  expect(response?.status).toBe(409);
  expect(await response?.json()).toMatchObject({ code: 'DOCUMENT_ALREADY_EXISTS' });
  expect(editDocument).not.toHaveBeenCalled();
  expect(runSkillCommand).not.toHaveBeenCalled();
});

test('a create-only PUT refuses a skill that appeared before the commit', async () => {
  const served: ServedSkill[] = [];
  const { skills, runSkillCommand } = skillWriteApi(served);
  runSkillCommand.mockImplementationOnce(async () => {
    served.push(writer);
    throw new StaleStagedWriteError();
  });
  const response = await call(skills, 'PUT', 'skills/writer', {
    createOnly: true,
    frontmatter: { description: 'New writer.' },
    body: '',
  });
  expect(runSkillCommand).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      expectedFolders: expect.arrayContaining([{ path: writer.path, files: [] }]),
    }),
  );
  expect(response?.status).toBe(409);
  expect(await response?.json()).toMatchObject({ code: 'DOCUMENT_ALREADY_EXISTS' });
});

test('a conditional skill DELETE leaves links alone if another writer removed the manifest', async () => {
  const { skills, deleteDocuments, docRegistry } = skillWriteApi([writer]);
  const link = { path: '.claude/skills/writer', target: '../../.agents/skills/writer' };
  docRegistry.listSymlinks.mockReturnValue([link]);
  deleteDocuments.mockResolvedValueOnce({ ok: false });
  const response = await skills(
    new Request(
      'https://project.example/v1/brains/local/skills/writer?folderId=.agents/skills/writer',
      {
        method: 'DELETE',
        headers: { 'If-Match': '*' },
      },
    ),
  );
  expect(response?.status).toBe(412);
  expect(docRegistry.removeSymlink).not.toHaveBeenCalled();
  expect(docRegistry.createSymlink).not.toHaveBeenCalled();
  expect(deleteDocuments).toHaveBeenCalledWith(
    expect.objectContaining({
      requiredDocument: '.agents/skills/writer/SKILL.md',
      symlinksToRemove: [link],
    }),
  );
});

function deleteResponse(
  served: readonly ServedSkill[],
  options: Pick<BrainSkillsPublicApiOptions, 'capacity' | 'catalogTrash'>,
  trashEntry?: TrashEntry,
) {
  return call(
    skillWriteApi(served, options, trashEntry).skills,
    'DELETE',
    'skills/writer?folderId=.agents/skills/writer',
  );
}

async function deleteAnswer(served: readonly ServedSkill[], capacity?: BrainCapacityReader) {
  const response = await deleteResponse(served, capacity === undefined ? {} : { capacity });
  expect(response?.status).toBe(200);
  return (await response?.json()) as Record<string, unknown>;
}

describe('skill warnings over /v1', () => {
  test('a delete with nothing to report answers without a warnings key', async () => {
    const answer = await deleteAnswer([writer]);
    expect(answer).toMatchObject({ existed: true, trashEntry: null });
    expect(answer).not.toHaveProperty('warnings');
  });

  test('a delete that leaves a copy made by hand reports it under skill_copy_kept', async () => {
    const handMade: ServedSkill = {
      ...writer,
      path: '.claude/skills/writer',
      copies: ['.claude/skills/writer'],
    };
    expect((await deleteAnswer([writer, handMade])).warnings).toEqual([
      {
        code: 'skill_copy_kept',
        detail:
          'writer still exists in .claude/skills; it was made outside the skills API and was not deleted.',
      },
    ]);
  });

  test('a delete near capacity lists its own warning first and the capacity code last', async () => {
    const handMade: ServedSkill = {
      ...writer,
      path: '.claude/skills/writer',
      copies: ['.claude/skills/writer'],
    };
    const nearFull: BrainCapacityReader = {
      snapshot: () => ({
        bytes: 860_000,
        limitBytes: 1_000_000,
        ratio: 0.86,
        state: 'critical',
        sampledAt: 0,
      }),
    };
    const answer = await deleteAnswer([writer, handMade], nearFull);
    expect(answer.warnings).toMatchObject([
      { code: 'skill_copy_kept' },
      { code: 'capacity_near_full' },
    ]);
  });
});

describe('skill writes over /v1', () => {
  test('deleting a skill returns its folder entry even when the trash list is unavailable', async () => {
    const list = vi.fn().mockRejectedValue(new Error('trash unavailable'));
    const response = await deleteResponse(
      [writer],
      { catalogTrash: { list } },
      {
        id: 'entry-1',
        kind: 'folder',
        path: writer.path,
        deletedAt: Date.UTC(2026, 11, 1),
        expiresAt: Date.UTC(2026, 11, 31),
        bytes: null,
        fileCount: 1,
      },
    );
    expect(response?.status).toBe(200);
    expect(await response?.json()).toMatchObject({
      existed: true,
      trashEntry: {
        id: 'entry-1',
        kind: 'folder',
        path: writer.path,
        expiresAt: '2026-12-31T00:00:00.000Z',
      },
    });
    expect(list).not.toHaveBeenCalled();
  });

  test('keeps the agent display name out of the persisted writer identity', async () => {
    const writers: Array<{ readonly id: string; readonly displayName?: string }> = [];
    const [attribution] = await deleteSkill(
      {
        'openknowledge-session-name': 'Rélease Bot',
        'openknowledge-session-id': 'conn-1',
      },
      (writer) => writers.push(writer),
    );
    const resolved = {
      principalId: 'person',
      clientId: null,
      connectionType: 'cli',
      sessionId: 'conn-1',
      sessionName: 'Rélease Bot',
    };
    expect(attribution).toEqual({
      actor: expect.stringMatching(/^api-caller-[\w-]{43}$/),
      session: expect.stringMatching(/^api-caller-[\w-]{43}$/),
      onBehalfOf: 'person',
      summary: 'skill-delete: writer',
      writer: resolved,
    });
    expect(attribution?.actor).toBe(attribution?.session);
    expect(writers).toEqual([
      {
        id: attribution?.session,
        displayName: 'Rélease Bot',
        refusalHandler: 'public-api',
        session: attribution?.session,
        suppliedWriterId: `agent-${attribution?.session}`,
        onBehalfOf: 'person',
        writer: resolved,
      },
    ]);
  });

  test('credit the principal when no agent is named', async () => {
    expect(await deleteSkill({})).toEqual([
      {
        actor: 'person',
        session: expect.any(String),
        summary: 'skill-delete: writer',
        writer: {
          principalId: 'person',
          clientId: null,
          connectionType: 'cli',
          sessionId: null,
          sessionName: null,
        },
      },
    ]);
  });

  test.each([
    ['an unclassified', new Error('copies table locked')],
    ['a storage', operationProblem(503, 'storage-error', 'Copies could not be recorded.')],
  ])(
    'answer a committed change that %s failure stopped with its progress and no Retry-After',
    async (_, cause) => {
      const { skills } = createBrainSkillsPublicApi({
        namespace: pathIds,
        websiteTransport: { fetch: globalThis.fetch },

        projectId: 'local',
        stores: () => {
          throw new CommittedChangeError(cause, 'copy-placement', {
            deleted: ['.claude/skills/writer'],
            kept: ['.cursor/skills/writer'],
          });
        },
        authorize: async () => ({
          outcome: 'resolved',
          context: { workspaceId: 'local', actor: { kind: 'principal', id: 'person' } },
          principal: { id: 'person', source: 'test' },
        }),
      });
      const response = await skills(
        new Request(
          'https://project.example/v1/brains/local/skills/writer?folderId=.agents/skills/writer',
          {
            headers: { 'openknowledge-connection-type': 'cli' },
            method: 'DELETE',
          },
        ),
      );
      expect(response?.status).toBe(503);
      expect(response?.headers.get('retry-after')).toBeNull();
      expect(JSON.stringify(await response?.clone().json())).not.toContain('copies table locked');
      expect(await response?.json()).toMatchObject({
        data: { committed: true, kept: ['.cursor/skills/writer'] },
      });
    },
  );

  test('answer a fork that stopped after copies were trashed with the trash entries', async () => {
    const { skills } = createBrainSkillsPublicApi({
      websiteTransport: { fetch: globalThis.fetch },
      projectId: 'local',
      stores: () => {
        throw new CommittedChangeError(
          operationProblem(409, 'concurrent-operation', 'The copy was not moved.'),
          'skill-fork-move',
          { trashEntryIds: ['trash:.cursor/skills/writer'] },
        );
      },
      authorize: async () => ({
        outcome: 'resolved',
        context: { workspaceId: 'local', actor: { kind: 'principal', id: 'person' } },
        principal: { id: 'person', source: 'test' },
      }),
    });
    const response = await skills(
      new Request('https://project.example/v1/brains/local/skills/writer/resolve-fork', {
        method: 'POST',
        headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
        body: JSON.stringify({ folderId: 'fold-claude' }),
      }),
    );
    expect(response?.status).toBe(503);
    const body = await response?.json();
    expect(body).toMatchObject({
      data: { committed: true, trashEntries: [{ trashEntryId: 'trash:.cursor/skills/writer' }] },
    });
    expect(body.data).not.toHaveProperty('trashEntryIds');
  });

  test('a project skill reimport preserves the source size refusal', async () => {
    const { skills } = createBrainSkillsPublicApi({
      websiteTransport: { fetch: globalThis.fetch },
      projectId: 'local',
      stores: () => {
        throw payloadTooLarge('The skill exceeds the serving limits.', {
          bytes: 101,
          maxBytes: 100,
        });
      },
      authorize: async () => ({
        outcome: 'resolved',
        context: { workspaceId: 'local', actor: { kind: 'principal', id: 'person' } },
        principal: { id: 'person', source: 'test' },
      }),
    });
    const response = await call(skills, 'POST', 'skills/writer/reimport', {});
    expect(response?.status).toBe(413);
    const body = await response?.json();
    expect(body).toMatchObject({
      code: 'PAYLOAD_TOO_LARGE',
      data: { bytes: 101, maxBytes: 100, committed: false },
    });
    expect(body).not.toHaveProperty('data.reason');
  });

  test.each([
    ['upstream check', 'GET', 'skills/writer/upstream', undefined],
    ['reimport', 'POST', 'skills/writer/reimport', {}],
  ] as const)(
    'the %s answers a source the server may not fetch with URL_NOT_ALLOWED',
    async (_, method, path, body) => {
      const { skills } = createBrainSkillsPublicApi({
        websiteTransport: { fetch: globalThis.fetch },
        projectId: 'local',
        stores: () => {
          throw skillSourceProblem(new SourceNotAvailableError(GIT_URL_NOT_ALLOWED));
        },
        authorize: async () => ({
          outcome: 'resolved',
          context: { workspaceId: 'local', actor: { kind: 'principal', id: 'person' } },
          principal: { id: 'person', source: 'test' },
        }),
      });
      const response = await call(skills, method, path, body);
      expect(response?.status).toBe(400);
      expect(await response?.json()).toMatchObject({
        code: 'URL_NOT_ALLOWED',
        message: GIT_URL_NOT_ALLOWED,
      });
    },
  );

  test('answer a storage failure that committed nothing with Retry-After', async () => {
    const { skills } = createBrainSkillsPublicApi({
      namespace: pathIds,
      websiteTransport: { fetch: globalThis.fetch },

      projectId: 'local',
      stores: () => {
        throw operationProblem(503, 'storage-error', 'Copies could not be recorded.');
      },
      authorize: async () => ({
        outcome: 'resolved',
        context: { workspaceId: 'local', actor: { kind: 'principal', id: 'person' } },
        principal: { id: 'person', source: 'test' },
      }),
    });
    const response = await skills(
      new Request(
        'https://project.example/v1/brains/local/skills/writer?folderId=.agents/skills/writer',
        {
          headers: { 'openknowledge-connection-type': 'cli' },
          method: 'DELETE',
        },
      ),
    );
    expect(response?.status).toBe(503);
    expect(response?.headers.get('retry-after')).toBe('2');
    expect(await response?.json()).toMatchObject({ code: 'STORAGE_ERROR' });
  });
});

describe('a refused skill write over /v1', () => {
  function refusingApi(refusal: Error) {
    return createBrainSkillsPublicApi({
      websiteTransport: { fetch: globalThis.fetch },
      projectId: 'local',
      stores: () => {
        throw refusal;
      },
      authorize: async () => ({
        outcome: 'resolved',
        context: { workspaceId: 'local', actor: { kind: 'principal', id: 'person' } },
        principal: { id: 'person', source: 'test' },
      }),
    });
  }

  test.each([
    ['invalid-name', 400, 'BAD_REQUEST'],
    ['binary-unsupported', 400, 'BAD_REQUEST'],
    ['exec-budget-exceeded', 413, 'PAYLOAD_TOO_LARGE'],
    ['read-failed', 503, 'SERVICE_UNAVAILABLE'],
  ] as const)(
    'a %s refusal answers %s %s naming the reason in data.type',
    async (reason, status, code) => {
      const { skills } = refusingApi(
        skillStoreRefusal(refusalOf(reason, 'write', '.agents/skills/writer/SKILL.md')),
      );
      const response = await call(skills, 'PUT', 'skills/writer', {
        frontmatter: { name: 'writer', description: 'Writes.' },
        body: '# Writer\n',
      });
      expect(response?.status).toBe(status);
      expect(await response?.json()).toMatchObject({
        code,
        data: { type: `urn:openknowledge:error:${reason}` },
      });
    },
  );

  test.each([
    ['loop', 'symlink-loop'],
    ['kind-mismatch', 'symlink-kind-mismatch'],
    ['invalid-path', 'invalid-name'],
  ] as const)(
    'a %s link refusal answers BAD_REQUEST naming %s in data.type',
    async (reason, name) => {
      const { skills } = refusingApi(skillLinkRefusal('.claude/skills/writer', reason));
      const response = await call(skills, 'POST', 'skills/import', { source: 'acme/tools' });
      expect(response?.status).toBe(400);
      expect(await response?.json()).toMatchObject({
        code: 'BAD_REQUEST',
        data: { type: `urn:openknowledge:error:${name}` },
      });
    },
  );
});

function readOnlyApi() {
  return createBrainSkillsPublicApi({
    websiteTransport: { fetch: globalThis.fetch },

    projectId: 'local',
    catalog: createSkillCatalog(
      memoryStore({
        '.agents/skills/writer/SKILL.md':
          '---\nname: writer\ndescription: Writes.\nlicense: MIT\nmetadata:\n  team: docs\n---\n# Writer\n',
      }),
    ),
    stores: () => {
      throw new Error('no writes expected');
    },
    authorize: async () => ({
      outcome: 'resolved',
      context: { workspaceId: 'local', actor: { kind: 'principal', id: 'person' } },
      principal: { id: 'person', source: 'test' },
    }),
  });
}

function apiOverCatalog(
  catalog: SkillCatalog,
  flush: () => void = () => {},
  namespace: BrainSkillsPublicApiOptions['namespace'] = pathIds,
) {
  return createBrainSkillsPublicApi({
    namespace,
    websiteTransport: { fetch: globalThis.fetch },
    projectId: 'local',
    catalog,
    skillProvenance: {
      forStore: () => {
        throw new Error('no writes expected');
      },
      forList: () => ({
        fields: async () => ({
          origin: {
            source: 'acme/skills',
            publisher: null,
            skill: null,
            importedAt: '2026-10-01T00:00:00.000Z',
            autoUpdate: null,
          },
        }),
        flush,
      }),
    },
    authorize: async () => ({
      outcome: 'resolved',
      context: { workspaceId: 'local', actor: { kind: 'principal', id: 'person' } },
      principal: { id: 'person', source: 'test' },
    }),
  });
}

function forkedApi(
  files: Record<string, string> = FORKED_FILES,
  namespace: BrainSkillsPublicApiOptions['namespace'] = pathIds,
) {
  return apiOverCatalog(
    createSkillCatalog(
      memoryStore(files, ['.claude/skills/writer/assets'], {
        assets: { '.claude/skills/writer/assets/logo.png': { byteLength: 3 } },
      }),
    ),
    () => {},
    namespace,
  );
}

const FORKED_FILES = {
  '.agents/skills/writer/SKILL.md': '---\nname: writer\ndescription: Writes.\n---\n# Writer\n',
  '.claude/skills/writer/SKILL.md':
    '---\nname: writer\ndescription: Writes, the Claude way.\nlicense: MIT\n---\n# Fork\n',
  '.claude/skills/writer/references/guide.md': '# Guide\n',
};

function call(
  serve: (request: Request) => Promise<Response | undefined>,
  method: string,
  path: string,
  body?: object,
) {
  return serve(
    new Request(`https://project.example/v1/brains/local/${path}`, {
      method,
      ...(body === undefined
        ? { headers: { 'openknowledge-connection-type': 'cli' } }
        : {
            headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }),
    }),
  );
}

async function answered(serve: (request: Request) => Promise<Response | undefined>, path: string) {
  const response = await call(serve, 'GET', path);
  if (response === undefined) throw new Error(`Nothing served GET ${path}`);
  expect(response.status).toBe(200);
  return response.json();
}

describe('skill contract over /v1', () => {
  test('pages the skills by name and reads provenance only for the skills on the page', async () => {
    const named = (name: string): ServedSkill => ({
      ...writer,
      name,
      path: `.agents/skills/${name}`,
      copies: [`.agents/skills/${name}`],
      frontmatter: { name, description: 'Writes.' },
    });
    const served = ['gamma', 'alpha', 'beta'].map(named);
    const fields = vi.fn(async (_skill: ServedSkill) => ({}));
    const api = createBrainSkillsPublicApi({
      websiteTransport: { fetch: globalThis.fetch },
      projectId: 'local',
      catalog: {
        listServedSkills: async () => served,
        listServedSkillsWithRevision: async () => ({ skills: served, revision: 'r1' }),
        revision: async () => 'r1',
        readServedSkill: async () => undefined,
        readServedSkillFile: async () => undefined,
      },
      skillProvenance: {
        forStore: () => {
          throw new Error('no writes expected');
        },
        forList: () => ({ fields, flush: () => {} }),
      },
      authorize: async () => ({
        outcome: 'resolved',
        context: { workspaceId: 'local', actor: { kind: 'principal', id: 'person' } },
        principal: { id: 'person', source: 'test' },
      }),
    });
    const first = await answered(api.skills, 'skills?limit=2');
    expect(first.items.map(({ name }: { name: string }) => name)).toEqual(['alpha', 'beta']);
    expect(first.etag).toBe('r1');
    expect(fields.mock.calls.map(([skill]) => skill.name)).toEqual(['alpha', 'beta']);
    fields.mockClear();
    const second = await answered(
      api.skills,
      `skills?limit=2&cursor=${encodeURIComponent(first.nextCursor)}`,
    );
    expect(second).toMatchObject({ items: [{ name: 'gamma' }], nextCursor: null, etag: 'r1' });
    expect(fields.mock.calls.map(([skill]) => skill.name)).toEqual(['gamma']);
  });

  describe('includeTotalCount', () => {
    const skillMd = (name: string) => `---\nname: ${name}\ndescription: ${name}.\n---\n# ${name}\n`;
    const countedFiles = {
      ...FORKED_FILES,
      '.agents/skills/alpha/SKILL.md': skillMd('alpha'),
      '.agents/skills/beta/SKILL.md': skillMd('beta'),
      '.agents/skills/zeta/SKILL.md': skillMd('zeta'),
    };

    test.each(
      [false, true].flatMap((includeContent) => [1, 3].map((limit) => ({ includeContent, limit }))),
    )(
      'counts each skill once, forks included, on every page of a walk at limit $limit with includeContent $includeContent',
      async ({ includeContent, limit }) => {
        const api = forkedApi(countedFiles);
        const counts: unknown[] = [];
        const listed: string[] = [];
        let cursor: string | null = null;
        do {
          const query = new URLSearchParams({
            limit: String(limit),
            includeTotalCount: 'true',
            includeContent: String(includeContent),
          });
          if (cursor !== null) query.set('cursor', cursor);
          const page = await answered(api.skills, `skills?${query}`);
          counts.push(page.totalCount);
          listed.push(...page.items.map(({ name }: { name: string }) => name));
          cursor = page.nextCursor;
        } while (cursor !== null);

        expect(listed).toEqual(['alpha', 'beta', 'writer', 'zeta']);
        expect(counts.length).toBeGreaterThan(1);
        expect(counts).toEqual(counts.map(() => 4));
      },
    );

    test.each(['skills?limit=1', 'skills?limit=1&includeTotalCount=false'])(
      '%s carries no count',
      async (path) => {
        const page = await answered(forkedApi(countedFiles).skills, path);
        expect(page.items).toHaveLength(1);
        expect(page).not.toHaveProperty('totalCount');
      },
    );

    test('a brain with no skills counts none when asked', async () => {
      const api = createBrainSkillsPublicApi({
        websiteTransport: { fetch: globalThis.fetch },
        projectId: 'local',
        authorize: async () => ({
          outcome: 'resolved',
          context: { workspaceId: 'local', actor: { kind: 'principal', id: 'person' } },
          principal: { id: 'person', source: 'test' },
        }),
      });
      expect(await answered(api.skills, 'skills?includeTotalCount=true')).toMatchObject({
        items: [],
        nextCursor: null,
        totalCount: 0,
      });
      expect(await answered(api.skills, 'skills')).not.toHaveProperty('totalCount');
    });
  });

  test('gives every page the etag of one version while nothing changes, and null when the skills changed before the content was read', async () => {
    const files = {
      ...FORKED_FILES,
      '.agents/skills/zeta/SKILL.md': '---\nname: zeta\ndescription: Last.\n---\n# Zeta\n',
    };
    const api = apiOverCatalog(createSkillCatalog(memoryStore(files)));
    const first = await answered(api.skills, 'skills?limit=1');
    const second = await answered(
      api.skills,
      `skills?limit=1&cursor=${encodeURIComponent(first.nextCursor)}`,
    );
    expect([first.items[0].name, second.items[0].name]).toEqual(['writer', 'zeta']);
    expect(first.etag).toEqual(expect.any(String));
    expect(second.etag).toBe(first.etag);
    expect((await answered(api.skills, 'skills?limit=1&includeContent=true')).etag).toBe(
      first.etag,
    );

    const listedBefore = createSkillCatalog(memoryStore(files));
    const changedSince = createSkillCatalog(
      memoryStore({
        ...files,
        '.agents/skills/omega/SKILL.md': '---\nname: omega\ndescription: Added.\n---\n# Omega\n',
      }),
    );
    const readAcrossAChange: SkillCatalog = {
      ...changedSince,
      listServedSkillsWithRevision: listedBefore.listServedSkillsWithRevision,
    };
    const across = await answered(
      apiOverCatalog(readAcrossAChange).skills,
      'skills?limit=1&includeContent=true',
    );
    expect(across.items[0].name).toBe('writer');
    expect(across.etag).toBeNull();
  });

  test('reads the content of only the skills on the page, and answers no etag when that read was not at the listed version', async () => {
    const files = {
      ...FORKED_FILES,
      '.agents/skills/zeta/SKILL.md': '---\nname: zeta\ndescription: Last.\n---\n# Zeta\n',
    };
    const real = createSkillCatalog(memoryStore(files));
    const readFor: (readonly string[] | undefined)[] = [];
    let behindHead = false;
    const watched: SkillCatalog = {
      ...real,
      async listServedSkillsWithContent(options) {
        readFor.push(options.names === undefined ? undefined : [...options.names]);
        const listing = await real.listServedSkillsWithContent(options);
        return listing.kind === 'listed' && behindHead ? { ...listing, atHead: false } : listing;
      },
    };
    const api = apiOverCatalog(watched);
    const page = await answered(api.skills, 'skills?limit=1&includeContent=true');
    expect(page.items.map(({ name }: { name: string }) => name)).toEqual(['writer']);
    expect(readFor).toEqual([['writer']]);
    expect(page.etag).toEqual(expect.any(String));

    behindHead = true;
    expect((await answered(api.skills, 'skills?limit=1&includeContent=true')).etag).toBeNull();
  });

  test('lists the provenance a local host records for each skill', async () => {
    const fields = vi.fn(async () => ({
      origin: {
        source: 'acme/skills',
        publisher: null,
        skill: null,
        importedAt: '2026-10-01T00:00:00.000Z',
        autoUpdate: null,
      },
      modified: true as const,
    }));
    const flush = vi.fn();
    const api = createBrainSkillsPublicApi({
      websiteTransport: { fetch: globalThis.fetch },

      projectId: 'local',
      catalog: {
        listServedSkills: async () => [writer],
        listServedSkillsWithRevision: async () => ({ skills: [writer], revision: undefined }),
        revision: async () => undefined,
        readServedSkill: async () => undefined,
        readServedSkillFile: async () => undefined,
      },
      skillProvenance: {
        forStore: () => {
          throw new Error('no writes expected');
        },
        forList: () => ({ fields, flush }),
      },
      authorize: async () => ({
        outcome: 'resolved',
        context: { workspaceId: 'local', actor: { kind: 'principal', id: 'person' } },
        principal: { id: 'person', source: 'test' },
      }),
    });
    const response = await call(api.skills, 'GET', 'skills');
    expect(response?.status).toBe(200);
    expect(await response?.json()).toEqual({
      items: [
        {
          name: 'writer',
          description: 'Writes.',
          path: '.agents/skills/writer/SKILL.md',
          hosts: ['agents'],
          symlinkedHosts: [],
          forks: [],
          filePaths: [],
          size: null,
          unservableReason: null,
          managed: false,
          origin: {
            source: 'acme/skills',
            publisher: null,
            skill: null,
            marketplaceUrl: null,
            importedAt: '2026-10-01T00:00:00.000Z',
            autoUpdate: null,
          },
          modified: true,
          revertable: false,
          plugin: null,
        },
      ],
      nextCursor: null,
      etag: null,
      hostAliases: {},
    });
    expect(fields).toHaveBeenCalledWith(writer);
    expect(flush).toHaveBeenCalledOnce();
  });

  test('a read with includeContent returns SKILL.md as it is stored, first among the files', async () => {
    const read = await answered(readOnlyApi().skills, 'skills/writer?includeContent=true');
    expect(read.files).toEqual([
      {
        path: 'SKILL.md',
        text: '---\nname: writer\ndescription: Writes.\nlicense: MIT\nmetadata:\n  team: docs\n---\n# Writer\n',
      },
    ]);
    expect(read).not.toHaveProperty('frontmatter');
    expect(read).not.toHaveProperty('body');
    expect(read).not.toHaveProperty('scope');
  });

  test('a skill whose copies differ is one entry, with the other copies as forks', async () => {
    const api = forkedApi();
    const { items } = await answered(api.skills, 'skills');
    expect(items).toMatchObject([
      {
        name: 'writer',
        path: '.agents/skills/writer/SKILL.md',
        description: 'Writes.',
        origin: { source: 'acme/skills' },
        forks: [
          {
            host: 'claude',
            path: '.claude/skills/writer/SKILL.md',
            description: 'Writes, the Claude way.',
          },
        ],
      },
    ]);
    expect(items).toHaveLength(1);
    expect(await answered(api.skills, 'skills/writer')).toEqual(items[0]);
  });

  test('each fork carries the folder ID that reads that copy', async () => {
    const api = forkedApi();
    const { items } = await answered(api.skills, 'skills');
    const [fork] = items[0].forks;
    expect(fork).toMatchObject({ host: 'claude', folderId: '.claude/skills/writer' });
    const read = await answered(api.skills, `skills/writer?folderId=${fork.folderId}`);
    expect(read).toMatchObject({
      path: '.claude/skills/writer/SKILL.md',
      forks: [{ host: 'agents', folderId: '.agents/skills/writer' }],
    });
  });

  test('a fork whose folder path now resolves to another folder has a null folder ID', async () => {
    const linked = {
      ...pathIds,
      fileAtPath: async (_kind: string, path: string) => ({
        kind: 'folder',
        id: 'fld_agents',
        path: path.replace('.claude', '.agents'),
      }),
    } as unknown as BrainSkillsPublicApiOptions['namespace'];
    const { items } = await answered(forkedApi(FORKED_FILES, linked).skills, 'skills');
    expect(items[0].forks).toEqual([expect.objectContaining({ host: 'claude', folderId: null })]);
  });

  test('a fork read after the selected copy moved into its folder has a null folder ID', async () => {
    const movedIntoFork = {
      ...pathIds,
      fileAtPath: async (_kind: string, path: string) =>
        path === '.claude/skills/writer' ? undefined : { kind: 'folder', id: 'fld_claude', path },
    } as unknown as BrainSkillsPublicApiOptions['namespace'];
    const api = forkedApi(FORKED_FILES, movedIntoFork);
    const read = await answered(api.skills, 'skills/writer?folderId=.claude/skills/writer');
    expect(read.path).toBe('.claude/skills/writer/SKILL.md');
    expect(read.forks).toEqual([expect.objectContaining({ host: 'agents', folderId: null })]);
  });

  test('includeContent adds the files of the preferred copy to the list and the read alike', async () => {
    const api = forkedApi();
    const { items } = await answered(api.skills, 'skills?includeContent=true');
    const read = await answered(api.skills, 'skills/writer?includeContent=true');
    expect(read).toEqual(items[0]);
    expect(read).toMatchObject({
      path: '.agents/skills/writer/SKILL.md',
      files: [{ path: 'SKILL.md', text: FORKED_FILES['.agents/skills/writer/SKILL.md'] }],
    });
  });

  test('a folder ID selects the files and metadata of that fork and lists the other copy', async () => {
    const read = await answered(
      forkedApi().skills,
      'skills/writer?folderId=.claude/skills/writer&includeContent=true',
    );
    expect(read).toMatchObject({
      path: '.claude/skills/writer/SKILL.md',
      description: 'Writes, the Claude way.',
      origin: null,
      hosts: ['claude'],
      forks: [{ host: 'agents', path: '.agents/skills/writer/SKILL.md' }],
      files: [
        { path: 'SKILL.md', text: FORKED_FILES['.claude/skills/writer/SKILL.md'] },
        { path: 'references/guide.md', text: '# Guide\n' },
        { path: 'assets/logo.png', text: null },
      ],
    });
  });

  test('a folder ID selects its own assets even when both copies have the same Markdown', async () => {
    const text = FORKED_FILES['.agents/skills/writer/SKILL.md'];
    const api = forkedApi({
      '.agents/skills/writer/SKILL.md': text,
      '.claude/skills/writer/SKILL.md': text,
    });
    const route = 'skills/writer?folderId=.claude/skills/writer';
    const selected = await answered(api.skills, route);
    expect(selected).toMatchObject({
      path: '.claude/skills/writer/SKILL.md',
      forks: [],
      filePaths: ['assets/logo.png'],
      origin: null,
    });
    expect(await answered(api.skills, `${route}&includeContent=true`)).toEqual({
      ...selected,
      files: [
        { path: 'SKILL.md', text },
        { path: 'assets/logo.png', text: null },
      ],
    });
    expect(await answered(api.skills, 'skills/writer')).toMatchObject({
      filePaths: [],
      origin: { source: 'acme/skills' },
    });
  });

  test('no skills route takes a host', async () => {
    const api = forkedApi();
    expect((await call(api.skills, 'GET', 'skills/writer?host=claude'))?.status).toBe(400);
  });

  test('a missing skill with an invalid name still answers 400', async () => {
    expect((await call(forkedApi().skills, 'GET', 'skills/Bad_Name'))?.status).toBe(400);
  });

  test('a read expands only the preferred copy', async () => {
    const expanded: (string | undefined)[] = [];
    const base = createSkillCatalog(memoryStore(FORKED_FILES));
    const catalog: SkillCatalog = {
      ...base,
      listServedSkillsWithContent: async (options) => {
        expanded.push(options.folderPath);
        return await base.listServedSkillsWithContent(options);
      },
    };
    const read = await answered(
      apiOverCatalog(catalog).skills,
      'skills/writer?includeContent=true',
    );
    expect(read).toMatchObject({ path: '.agents/skills/writer/SKILL.md' });
    expect(expanded).toEqual(['.agents/skills/writer']);
  });

  test('a read whose copy loses a file answers 409 rather than 404', async () => {
    const base = createSkillCatalog(memoryStore(FORKED_FILES));
    const path = '.agents/skills/writer';
    const catalog: SkillCatalog = {
      ...base,
      listServedSkillsWithContent: async () => ({
        kind: 'listed',
        skills: await base.listServedSkills({ name: 'writer' }),
        bundles: new Map(),
        missing: new Set([path]),
        atHead: false,
        revision: undefined,
      }),
    };
    const response = await call(
      apiOverCatalog(catalog).skills,
      'GET',
      'skills/writer?includeContent=true',
    );
    expect(response?.status).toBe(409);
    expect(response?.headers.get('retry-after')).not.toBeNull();
    expect(await response?.json()).toMatchObject({ code: 'CONCURRENT_OPERATION' });
  });

  test('a read of a missing skill answers 404 without recording provenance', async () => {
    const flush = vi.fn();
    const api = apiOverCatalog(createSkillCatalog(memoryStore(FORKED_FILES)), flush);
    const response = await call(api.skills, 'GET', 'skills/reader');
    expect(response?.status).toBe(404);
    expect(flush).not.toHaveBeenCalled();
  });

  test('a list with includeContent whose text passes the byte bound answers 400 with what to do instead', async () => {
    const large = 'x'.repeat(SKILL_CONTENT_LIST_MAX_BYTES / 2);
    const api = forkedApi({
      '.agents/skills/writer/SKILL.md': `---\nname: writer\ndescription: Writes.\n---\n${large}`,
      '.agents/skills/reader/SKILL.md': `---\nname: reader\ndescription: Reads.\n---\n${large}`,
    });
    const response = await call(api.skills, 'GET', 'skills?includeContent=true');
    expect(response?.status).toBe(400);
    expect(await response?.json()).toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('includeContent set to true'),
    });
    expect((await call(api.skills, 'GET', 'skills'))?.status).toBe(200);
  });

  test.each(['PUT', 'PATCH'])('%s refuses frontmatter naming another skill', async (method) => {
    const response = await call(readOnlyApi().skills, method, 'skills/writer', {
      frontmatter: { name: 'other', description: 'Writes.' },
      body: '',
    });
    expect(response?.status).toBe(400);
  });

  test.each([
    ['skills/writer/resolve-fork', {}],
    ['skills/writer/rename', { toName: 'reader', host: 'claude' }],
    ['skills/import', { source: 'acme/tools', path: '.claude/skills' }],
    ['skills/import', { source: 'acme/tools', install: false }],
    ['skills/import', { source: 'acme/tools', marketplace: true }],
  ])('%s refuses %j', async (path, body) => {
    const response = await call(readOnlyApi().skills, 'POST', path, body);
    expect(response?.status).toBe(400);
  });
});

describe('a skill write the page size limit refuses', () => {
  function sizeRefusingApi() {
    const editDocument = vi.fn(async () => {
      throw new AgentWriteRefusedError('document-too-large', 'Too large.', { bytes: 9, limit: 8 });
    });
    const application = {
      skills: {
        listServedSkills: async () => [writer],
        listServedSkillsWithRevision: async () => ({ skills: [writer], revision: undefined }),
        revision: async () => undefined,
        readServedSkill: async () => undefined,
        readServedSkillFile: async () => undefined,
      },
      docRegistry: { catalogSnapshot: () => [], folderGraph: () => [] },
      editDocument,
    } as unknown as BrainApplication;
    const stores = studioSkillStores(application, {
      runSkillCommand: vi.fn(),
      readStoredHead: vi.fn(),
    });
    const { skills } = createBrainSkillsPublicApi({
      websiteTransport: { fetch: globalThis.fetch },
      projectId: 'local',
      ...(stores === undefined ? {} : { stores }),
      authorize: async () => ({
        outcome: 'resolved',
        context: { workspaceId: 'local', actor: { kind: 'principal', id: 'person' } },
        principal: { id: 'person', source: 'test' },
      }),
    });
    return { skills, editDocument };
  }

  test.each([
    ['PUT', { frontmatter: { name: 'writer', description: 'Writes.' }, body: '# Writer\n' }],
    ['PATCH', { frontmatter: { name: 'writer', description: 'Writes more.' } }],
    ['PATCH', { listChanges: { tags: { add: ['docs'] } } }],
  ])('%s %j answers 413 with the measured bytes and no change', async (method, body) => {
    const { skills, editDocument } = sizeRefusingApi();
    const response = await call(skills, method, 'skills/writer', body);
    expect(editDocument).toHaveBeenCalledOnce();
    expect(response?.status).toBe(413);
    expect(await response?.json()).toMatchObject({
      code: 'PAYLOAD_TOO_LARGE',
      data: { committed: false, bytes: 9, maxBytes: 8 },
    });
  });
});

function twoCopyRig({ forked = false } = {}) {
  const folders = new Map([
    ['.agents/skills/other', 'fold-other'],
    ['.agents/skills/writer', 'fold-agents'],
    ['.claude/skills/writer', 'fold-claude'],
  ]);
  let served: ServedSkill[] = forked
    ? [
        { ...writer, copies: ['.agents/skills/writer'] },
        { ...writer, path: '.claude/skills/writer', copies: ['.claude/skills/writer'] },
      ]
    : [{ ...writer, copies: ['.agents/skills/writer', '.claude/skills/writer'] }];
  const deleted: string[] = [];
  const edited: string[] = [];
  const commands: string[] = [];
  const editDocument = vi.fn(async ({ documentPath }: { documentPath: string }) => {
    edited.push(documentPath);
  });
  const application = {
    editDocument,
    skills: {
      listServedSkills: async (query?: { readonly name?: string }) =>
        served.filter((skill) => query?.name === undefined || skill.name === query.name),
      listServedSkillsWithRevision: async () => ({ skills: served, revision: undefined }),
      revision: async () => undefined,
      readServedSkill: async (path: string) => ({
        skill: { ...writer, path },
        files: [
          {
            path: `${path}/SKILL.md`,
            text: `---\nname: writer\ndescription: Writes.\n---\nFrom ${path}.\n`,
          },
        ],
      }),
      readServedSkillFile: async () => undefined,
    },
    docRegistry: {
      catalogSnapshot: () => [],
      folderGraph: () => [],
      idForPath: (path: string) => path,
    },
    deleteDocuments: async ({ path, expectedId }: { path: string; expectedId?: string }) => {
      if (folders.get(path) !== expectedId) return { ok: false, reason: 'not-found' };
      deleted.push(path);
      folders.delete(path);
      served = served.flatMap((skill) => {
        const copies = skill.copies.filter((copy) => copy !== path);
        const [first] = copies;
        return first === undefined ? [] : [{ ...skill, path: first, copies }];
      });
      return { ok: true };
    },
  } as unknown as BrainApplication;
  const row = (id: string, path: string) => ({ kind: 'folder', id, path });
  const namespace = {
    fileById: async (_kind: string, id: string) => {
      const path = [...folders].find(([, folderId]) => folderId === id)?.[0];
      return path === undefined ? undefined : row(id, path);
    },
    fileAtPath: async (_kind: string, path: string) => {
      const id = folders.get(path);
      return id === undefined ? undefined : row(id, path);
    },
  } as unknown as BrainSkillsPublicApiOptions['namespace'];
  const stores = studioSkillStores(application, {
    runSkillCommand: async ({ command }: { command: string }) => {
      commands.push(command);
      served = [
        ...served,
        { ...writer, name: 'copy', path: '.agents/skills/copy', copies: ['.agents/skills/copy'] },
      ];
      return { kind: 'ran', run: { exitCode: 0 } } as ExecCallOutcome;
    },
    readStoredHead: memoryStore(
      forked
        ? FORKED_FILES
        : {
            '.agents/skills/writer/SKILL.md': FORKED_FILES['.agents/skills/writer/SKILL.md'],
            '.claude/skills/writer/SKILL.md': FORKED_FILES['.agents/skills/writer/SKILL.md'],
          },
    ).ledger.readStoredHead,
    skillProvenance: storedSkillProvenanceHost({
      records: {
        read: async () => ({
          writer: {
            source: 'acme/skills',
            skill: 'writer',
            contentHash: 'previous',
            importedAt: '2026-10-01T00:00:00.000Z',
          },
        }),
        change: vi.fn(),
      },
    }),
  });
  const { skills } = createBrainSkillsPublicApi({
    fetch: async () =>
      Response.json({
        files: [
          { path: 'SKILL.md', contents: '---\nname: writer\ndescription: Writes.\n---\nNew.\n' },
        ],
        hash: 'new',
      }),
    websiteTransport: { fetch: globalThis.fetch },
    projectId: 'local',
    catalog: application.skills,
    namespace,
    ...(stores === undefined ? {} : { stores }),
    authorize: async () => ({
      outcome: 'resolved',
      context: { workspaceId: 'local', actor: { kind: 'principal', id: 'person' } },
      principal: { id: 'person', source: 'test' },
    }),
  });
  return { skills, deleted, edited, commands, editDocument };
}

describe('skill reads by folder ID', () => {
  test('the upstream preview compares the selected fork without writing', async () => {
    const { skills, commands, edited } = twoCopyRig({ forked: true });
    expect(await answered(skills, 'skills/writer/upstream?folderId=fold-claude')).toMatchObject({
      updateAvailable: true,
      localBody: '# Fork\n',
      upstreamBody: 'New.\n',
    });
    expect(commands).toEqual([]);
    expect(edited).toEqual([]);
  });

  test.each(['skills/writer', 'skills/writer/upstream'])(
    '%s refuses a missing folder without falling back',
    async (route) => {
      const { skills } = twoCopyRig({ forked: true });
      expect((await call(skills, 'GET', `${route}?folderId=fold-gone`))?.status).toBe(404);
    },
  );

  test.each(['skills/writer', 'skills/writer/upstream'])(
    '%s refuses a folder belonging to another skill',
    async (route) => {
      const { skills } = twoCopyRig({ forked: true });
      expect((await call(skills, 'GET', `${route}?folderId=fold-other`))?.status).toBe(404);
    },
  );
});

describe('skill edits by folder ID', () => {
  const tags = { listChanges: { tags: { add: ['docs'] } } };

  test.each(['PATCH', 'PUT'])(
    'a conditional %s edits just the selected copy while the copies match',
    async (method) => {
      const { skills, edited } = twoCopyRig();
      const response = await skills(
        new Request('https://project.example/v1/brains/local/skills/writer', {
          method,
          headers: { 'If-Match': '*', 'content-type': 'application/json' },
          body: JSON.stringify({
            folderId: 'fold-claude',
            ...(method === 'PUT' && { frontmatter: { description: 'Writes.' } }),
            body: '# Edited',
          }),
        }),
      );
      expect(response?.status).toBe(200);
      expect(await response?.json()).toMatchObject({ path: '.claude/skills/writer/SKILL.md' });
      expect(edited).toEqual(['.claude/skills/writer/SKILL.md']);
    },
  );

  test('a patch by name alone edits the copy the server prefers while the copies differ', async () => {
    const { skills, edited } = twoCopyRig({ forked: true });
    expect((await call(skills, 'PATCH', 'skills/writer', tags))?.status).toBe(200);
    expect(edited).toEqual(['.agents/skills/writer/SKILL.md']);
  });

  test('a body patch keeps the selected copy’s properties when the copies differ', async () => {
    const { skills, editDocument } = twoCopyRig({ forked: true });
    const response = await call(skills, 'PATCH', 'skills/writer', {
      folderId: 'fold-claude',
      body: '# Edited',
    });
    expect(response?.status).toBe(200);
    expect(editDocument).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        documentPath: '.claude/skills/writer/SKILL.md',
        body: {
          markdown:
            '---\nname: writer\ndescription: Writes, the Claude way.\nlicense: MIT\n---\n# Edited',
          position: 'replace',
        },
      }),
    );
  });

  test('a patch that names the copy the server does not prefer edits only that copy', async () => {
    const { skills, edited } = twoCopyRig({ forked: true });
    const patched = await call(skills, 'PATCH', 'skills/writer', {
      ...tags,
      folderId: 'fold-claude',
    });
    expect(patched?.status).toBe(200);
    expect(await patched?.json()).toMatchObject({
      path: '.claude/skills/writer/SKILL.md',
      forks: [{ host: 'agents' }],
    });
    expect(edited).toEqual(['.claude/skills/writer/SKILL.md']);
  });

  test('a patch by name alone edits the only copy', async () => {
    const { skills, edited } = twoCopyRig({ forked: true });
    await call(skills, 'DELETE', 'skills/writer?folderId=fold-claude');
    expect((await call(skills, 'PATCH', 'skills/writer', tags))?.status).toBe(200);
    expect(edited).toEqual(['.agents/skills/writer/SKILL.md']);
  });

  test('a patch by name alone edits the preferred copy while the copies match', async () => {
    const { skills, edited } = twoCopyRig();
    expect((await call(skills, 'PATCH', 'skills/writer', tags))?.status).toBe(200);
    expect(edited).toEqual(['.agents/skills/writer/SKILL.md']);
  });

  test('a patch whose folderId holds no copy of the skill changes nothing', async () => {
    const { skills, edited } = twoCopyRig({ forked: true });
    const refused = await call(skills, 'PATCH', 'skills/writer', {
      ...tags,
      folderId: 'fold-gone',
    });
    expect(refused?.status).toBe(404);
    expect(edited).toEqual([]);
  });
});

describe('skill duplicate by folder ID', () => {
  const copied = (commands: readonly string[]) =>
    commands.flatMap((command) => command.match(/From [^\n]+\./g) ?? []);

  test('a duplicate by name alone copies the copy the server prefers while the copies differ', async () => {
    const { skills, commands } = twoCopyRig({ forked: true });
    const duplicated = await call(skills, 'POST', 'skills/writer/duplicate', { toName: 'copy' });
    expect(duplicated?.status).toBe(201);
    expect(copied(commands)).toEqual(['From .agents/skills/writer.']);
  });

  test('a duplicate that names the copy the server does not prefer copies that copy', async () => {
    const { skills, commands } = twoCopyRig({ forked: true });
    const duplicated = await call(skills, 'POST', 'skills/writer/duplicate', {
      toName: 'copy',
      folderId: 'fold-claude',
    });
    expect(duplicated?.status).toBe(201);
    expect(copied(commands)).toEqual(['From .claude/skills/writer.']);
  });

  test('a duplicate by name alone copies the only copy', async () => {
    const { skills, commands } = twoCopyRig({ forked: true });
    await call(skills, 'DELETE', 'skills/writer?folderId=fold-agents');
    const duplicated = await call(skills, 'POST', 'skills/writer/duplicate', { toName: 'copy' });
    expect(duplicated?.status).toBe(201);
    expect(copied(commands)).toEqual(['From .claude/skills/writer.']);
  });

  test('a duplicate whose folderId holds no copy of the skill writes nothing', async () => {
    const { skills, commands } = twoCopyRig({ forked: true });
    const refused = await call(skills, 'POST', 'skills/writer/duplicate', {
      toName: 'copy',
      folderId: 'fold-gone',
    });
    expect(refused?.status).toBe(404);
    expect(commands).toEqual([]);
  });
});

describe('a skill refusal that names its copies', () => {
  test('a move into .agents/skills of a skill whose copies differ lists each copy by folder ID', async () => {
    const { skills } = twoCopyRig({ forked: true });
    const refused = await call(skills, 'POST', 'skills/writer/move-to-agents', {});
    expect(refused?.status).toBe(409);
    expect(await refused?.json()).toMatchObject({
      code: 'SKILL_FORKED',
      message: expect.stringContaining('brains_skills_resolveFork'),
      data: {
        copies: [
          { path: '.agents/skills/writer/SKILL.md', folderId: 'fold-agents' },
          { path: '.claude/skills/writer/SKILL.md', folderId: 'fold-claude' },
        ],
      },
    });
  });

  test('a delete by name of a skill with two copies lists each copy by folder ID', async () => {
    const { skills, deleted } = twoCopyRig();
    const refused = await call(skills, 'DELETE', 'skills/writer');
    expect(await refused?.json()).toMatchObject({
      data: {
        copies: [
          { path: '.agents/skills/writer/SKILL.md', folderId: 'fold-agents' },
          { path: '.claude/skills/writer/SKILL.md', folderId: 'fold-claude' },
        ],
      },
    });
    expect(deleted).toEqual([]);
  });
});

describe('skill delete by folder ID', () => {
  test('a resent delete of a copy already in the trash leaves the other copy in place', async () => {
    const { skills, deleted } = twoCopyRig();
    const first = await call(skills, 'DELETE', 'skills/writer?folderId=fold-agents');
    expect(first?.status).toBe(200);
    expect(await first?.json()).toMatchObject({ existed: true });
    const resent = await call(skills, 'DELETE', 'skills/writer?folderId=fold-agents');
    expect(resent?.status).toBe(200);
    expect(await resent?.json()).toMatchObject({ existed: false, skill: null, trashEntry: null });
    expect(deleted).toEqual(['.agents/skills/writer']);
  });

  test('a delete that names the copy the server does not prefer removes only that copy', async () => {
    const { skills, deleted } = twoCopyRig();
    const removed = await call(skills, 'DELETE', 'skills/writer?folderId=fold-claude');
    expect(removed?.status).toBe(200);
    expect(await removed?.json()).toMatchObject({
      existed: true,
      skill: { path: '.claude/skills/writer/SKILL.md' },
    });
    expect(deleted).toEqual(['.claude/skills/writer']);
    expect(await (await call(skills, 'GET', 'skills/writer'))?.json()).toMatchObject({
      path: '.agents/skills/writer/SKILL.md',
    });
  });

  test('a delete by name alone is refused while the skill has more than one copy', async () => {
    const { skills, deleted } = twoCopyRig();
    const refused = await call(skills, 'DELETE', 'skills/writer');
    expect(refused?.status).toBe(409);
    expect(await refused?.json()).toMatchObject({ code: 'SKILL_FORKED' });
    expect(deleted).toEqual([]);
  });

  test('a delete by name alone removes the only copy, and a resent one deletes nothing', async () => {
    const { skills, deleted } = twoCopyRig();
    await call(skills, 'DELETE', 'skills/writer?folderId=fold-claude');
    const first = await call(skills, 'DELETE', 'skills/writer');
    expect(first?.status).toBe(200);
    expect(await first?.json()).toMatchObject({ existed: true });
    const resent = await call(skills, 'DELETE', 'skills/writer');
    expect(resent?.status).toBe(200);
    expect(await resent?.json()).toMatchObject({ existed: false, skill: null, trashEntry: null });
    expect(deleted).toEqual(['.claude/skills/writer', '.agents/skills/writer']);
  });
});
