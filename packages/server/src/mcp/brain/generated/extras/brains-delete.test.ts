import type { BrainDeleteRequest, BrainDeletion } from '@inkeep/openknowledge-core/shell-bridge';
import { afterEach, expect, test } from 'vitest';
import { connectFetchMcpClient } from '../../../client.test-helper.ts';
import { runBrainsDelete } from '../../federated/brain-delete.ts';
import { createFederatedMcpFetch } from '../../federated/http.ts';
import type {
  FederatedApiCall,
  FederatedBrain,
  FederatedBrains,
  FederatedServeOptions,
  ForwardedToolCall,
  SyncedFolder,
} from '../../federated/types.ts';
import { toolResult } from '../../shared/tool-result.ts';
import { apiOperationsOf } from '../tools/operations.ts';

const connections: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  await Promise.all(connections.splice(0).map((connection) => connection.close()));
});

const LOCAL_ID = 'brn_01m9vht5hheccsq2g7kt50t2ea';
const CLOUD_ID = 'brn_01m9vht5hheccsq2g7kt50t2eb';
const NOTES_FOLDER = '/Users/ana/Documents/OpenKnowledge/notes';
const SYNCED_FOLDER = '/Users/ana/Documents/Team wiki';

const localBrain: FederatedBrain = {
  id: LOCAL_ID,
  scope: 'this-device',
  name: 'notes',
  folder: NOTES_FOLDER,
};
const cloudBrain: FederatedBrain = {
  id: CLOUD_ID,
  projectId: CLOUD_ID,
  scope: 'acme',
  name: 'wiki',
};

interface Recorded {
  readonly steps: string[];
  readonly local: BrainDeleteRequest[];
  readonly forwarded: ForwardedToolCall[];
  readonly api: FederatedApiCall[];
}

function gateway(
  options: {
    readonly deletion?: (request: BrainDeleteRequest) => BrainDeletion;
    readonly synced?: Pick<SyncedFolder, 'path' | 'moveToTrash'>;
    readonly probe?: Awaited<ReturnType<SyncedFolder['probe']>>;
    readonly blocked?: 'busy' | 'not-stopped' | 'changed' | 'cleanup-failed';
  } = {},
) {
  const recorded: Recorded = { steps: [], local: [], forwarded: [], api: [] };
  const projects: FederatedBrains = {
    list: async () => [localBrain, cloudBrain],
    call: async (brain, call) => {
      recorded.steps.push(`cloud delete ${brain.scope}/${brain.name}`);
      recorded.forwarded.push(call);
      return toolResult({ brainId: CLOUD_ID });
    },
    deleteLocalBrain: async (request) => {
      recorded.local.push(request);
      return (
        options.deletion?.(request) ?? {
          kind: 'deleted',
          folder: {
            path: NOTES_FOLDER,
            outcome: request.moveFolderToTrash ? 'moved_to_trash' : 'kept',
          },
        }
      );
    },
    syncedFolder: ({ projectId: brainId }) =>
      options.synced === undefined || brainId !== CLOUD_ID
        ? undefined
        : {
            ...options.synced,
            withSyncOff: async (run, _signal, refuse) => {
              if (options.blocked) return refuse(options.blocked);
              recorded.steps.push(options.synced?.path === null ? 'reserved' : 'folder sync off');
              return run();
            },
            probe: async () => options.probe ?? 'present',
          },
  };
  return { projects, recorded };
}

async function connect(projects: FederatedBrains, options: FederatedServeOptions = {}) {
  const serve = createFederatedMcpFetch('0.0.0');
  const client = await connectFetchMcpClient('https://brains.invalid/mcp', async (url, init) => {
    const request = new Request(String(url), init as RequestInit);
    return serve(request, await request.clone().json(), projects, options);
  });
  connections.push({ close: () => client.close() });
  return async (brain: string, op: Record<string, unknown> = {}) => {
    const result = await client.callTool({
      name: 'brains',
      arguments: { brain, op: { kind: 'delete', ...op } },
    });
    return { isError: result.isError === true, answer: result.structuredContent };
  };
}

test('a brain on this computer is deleted by the background process, never by Cloud', async () => {
  const { projects, recorded } = gateway();
  const remove = await connect(projects);

  expect(await remove('this-device/notes', { moveFolderToTrash: true })).toEqual({
    isError: false,
    answer: {
      brainId: LOCAL_ID,
      folder: { path: NOTES_FOLDER, outcome: 'moved_to_trash' },
    },
  });
  expect(await remove('this-device/notes')).toEqual({
    isError: false,
    answer: { brainId: LOCAL_ID, folder: { path: NOTES_FOLDER, outcome: 'kept' } },
  });
  expect(recorded.local).toEqual([
    { brainId: LOCAL_ID, moveFolderToTrash: true },
    { brainId: LOCAL_ID, moveFolderToTrash: false },
  ]);
  expect(recorded.forwarded).toEqual([]);
});

test.each([
  ['busy', 'concurrent-operation', true],
  ['cloud-move-incomplete', 'cloud-move-incomplete', false],
  ['cloud-move-status-unknown', 'cloud-move-status-unknown', false],
  ['not-stopped', 'brain-not-stopped', true],
  ['trash-unavailable', 'trash-unavailable', false],
  ['not-on-this-computer', 'not-on-this-computer', false],
] as const)(
  'a delete on this computer refused as %s reaches the agent as %s',
  async (reason, code, retryable) => {
    const { projects } = gateway({
      deletion: () => ({
        kind: 'refused',
        refusal:
          reason === 'not-stopped'
            ? { reason, cause: null, message: 'Nothing was deleted.' }
            : { reason, message: 'Nothing was deleted.' },
      }),
    });
    const remove = await connect(projects);

    expect(await remove('this-device/notes')).toEqual({
      isError: true,
      answer: { error: { code, message: 'Nothing was deleted.', retryable } },
    });
  },
);

test('a local delete asking to move a folder when none is recorded is invalid', async () => {
  const { projects } = gateway({
    deletion: () => ({
      kind: 'refused',
      refusal: { reason: 'folder-not-confirmed', finding: 'no-folder', message: 'No folder.' },
    }),
  });
  const remove = await connect(projects);
  expect(await remove('notes', { moveFolderToTrash: true })).toMatchObject({
    isError: true,
    answer: { error: { code: 'invalid-arguments', retryable: false } },
  });
});

test('a lost Cloud reply reports that sync stopped and leaves the folder alone', async () => {
  const { projects, recorded } = gateway({
    synced: {
      path: SYNCED_FOLDER,
      moveToTrash: async () => {
        recorded.steps.push('moved');
        return { kind: 'moved' };
      },
    },
  });
  const remove = await connect({
    ...projects,
    call: async () => {
      throw new Error('connection lost');
    },
  });
  expect(await remove('acme/wiki', { moveFolderToTrash: true })).toMatchObject({
    isError: true,
    answer: {
      error: {
        message: expect.stringContaining(`Folder sync for ${SYNCED_FOLDER} was turned off`),
      },
    },
  });
  expect(recorded.steps).toEqual(['folder sync off']);
});

test('a thrown Trash error after the Cloud delete is a warning on a successful delete', async () => {
  const { projects } = gateway({
    synced: {
      path: SYNCED_FOLDER,
      moveToTrash: async () => {
        throw new Error('The folder is busy.');
      },
    },
  });
  const remove = await connect(projects);
  expect(await remove('acme/wiki', { moveFolderToTrash: true })).toMatchObject({
    isError: false,
    answer: {
      brainId: CLOUD_ID,
      folder: { path: SYNCED_FOLDER, outcome: 'kept' },
      warnings: [
        { code: 'folder_not_moved', detail: expect.stringContaining('The folder is busy.') },
      ],
    },
  });
});

test('a Cloud brain with no folder on this computer is deleted in Cloud and answers no folder, and asking for the Trash deletes nothing', async () => {
  const { projects, recorded } = gateway();
  const remove = await connect(projects);

  expect(await remove('acme/wiki', { moveFolderToTrash: true })).toMatchObject({
    isError: true,
    answer: { error: { code: 'invalid-arguments', retryable: false } },
  });
  expect(recorded.steps).toEqual([]);

  expect(await remove('acme/wiki')).toEqual({
    isError: false,
    answer: { brainId: CLOUD_ID, folder: null },
  });
  expect(recorded.forwarded.map(({ arguments: args }) => args)).toEqual([
    { brain: 'acme/wiki', op: { kind: 'delete' } },
  ]);
  expect(recorded.local).toEqual([]);
});

test('a Cloud delete reserves a brain with no current binding and never claims sync stopped', async () => {
  const { projects, recorded } = gateway({ synced: { path: null, moveToTrash: null } });
  const remove = await connect(projects);
  expect(await remove('acme/wiki', { moveFolderToTrash: true })).toMatchObject({
    isError: true,
    answer: { error: { code: 'invalid-arguments' } },
  });
  expect(await remove('acme/wiki')).toEqual({
    isError: false,
    answer: { brainId: CLOUD_ID, folder: null },
  });
  expect(recorded.steps).toEqual(['reserved', 'cloud delete acme/wiki']);
});

test('a Cloud brain synced to a folder here has its sync turned off, is deleted in Cloud, and then has its folder moved to the Trash', async () => {
  const { projects, recorded } = gateway({
    synced: {
      path: SYNCED_FOLDER,
      moveToTrash: async () => {
        recorded.steps.push('folder to Trash');
        return { kind: 'moved' };
      },
    },
  });
  const remove = await connect(projects);

  expect(await remove('acme/wiki', { moveFolderToTrash: true })).toEqual({
    isError: false,
    answer: {
      brainId: CLOUD_ID,
      folder: { path: SYNCED_FOLDER, outcome: 'moved_to_trash' },
    },
  });
  expect(recorded.steps).toEqual(['folder sync off', 'cloud delete acme/wiki', 'folder to Trash']);
});

test('a synced folder the Trash does not take after the Cloud delete is kept, and the answer says why', async () => {
  const { projects } = gateway({
    synced: {
      path: SYNCED_FOLDER,
      moveToTrash: async () => ({ kind: 'not-moved', detail: 'The folder is in use.' }),
    },
  });
  const remove = await connect(projects);

  expect(await remove('acme/wiki', { moveFolderToTrash: true })).toEqual({
    isError: false,
    answer: {
      brainId: CLOUD_ID,
      folder: { path: SYNCED_FOLDER, outcome: 'kept' },
      warnings: [
        {
          code: 'folder_not_moved',
          detail: `The brain was deleted, but the move of ${SYNCED_FOLDER} to the Trash was not confirmed. The folder is in use.`,
        },
      ],
    },
  });
});

test('a synced folder on a computer with no Trash here refuses moveFolderToTrash before sync is turned off', async () => {
  const { projects, recorded } = gateway({ synced: { path: SYNCED_FOLDER, moveToTrash: null } });
  const remove = await connect(projects);

  expect(await remove('acme/wiki', { moveFolderToTrash: true })).toMatchObject({
    isError: true,
    answer: { error: { code: 'trash-unavailable', retryable: false } },
  });
  expect(recorded.steps).toEqual([]);
});

test('the hosted Cloud MCP deletes a Cloud brain through the API and refuses a brain on this computer as needing the CLI', async () => {
  const api: FederatedApiCall[] = [];
  const hosted: FederatedBrains = {
    list: async () => [cloudBrain],
    call: async () => {
      throw new Error('brain tools are not called here');
    },
    callApi: async (call) => {
      api.push(call);
      return { brainId: CLOUD_ID };
    },
  };
  const remove = await connect(hosted, { cloudHosted: true });

  expect(await remove('this-device/notes')).toMatchObject({
    isError: true,
    answer: {
      error: {
        code: 'gateway-unavailable',
        message: expect.stringContaining('`mcp` command of the OpenKnowledge CLI without `--port`'),
      },
    },
  });
  expect(await remove(CLOUD_ID, { moveFolderToTrash: true })).toMatchObject({ isError: true });
  expect(api).toEqual([]);
  expect(await remove(CLOUD_ID)).toEqual({
    isError: false,
    answer: { brainId: CLOUD_ID, folder: null },
  });
  const brainsDelete = apiOperationsOf('brains').find(
    ({ route }) => route.operationId === 'brains_delete',
  );
  expect(api.map(({ path }) => path)).toEqual([brainsDelete?.path]);
});

test.each(['this-device/notes', 'acme/wiki'])(
  'cancelling while resolving %s starts no deletion',
  async (brain) => {
    const controller = new AbortController();
    const { projects, recorded } = gateway({ synced: { path: SYNCED_FOLDER, moveToTrash: null } });
    const result = await runBrainsDelete(
      { brain, op: { kind: 'delete' } },
      {
        projects: {
          ...projects,
          list: async () => {
            controller.abort();
            return [localBrain, cloudBrain];
          },
        },
        signal: controller.signal,
      },
    );
    expect(result.structuredContent).toMatchObject({ error: { code: 'api-cancelled' } });
    expect(recorded.steps).toEqual([]);
    expect(recorded.local).toEqual([]);
  },
);

test('the Cloud workspace condition cannot be applied to a local brain', async () => {
  const { projects, recorded } = gateway();
  const remove = await connect(projects);
  expect(await remove('this-device/notes', { expectedWorkspaceId: 'acme' })).toMatchObject({
    isError: true,
    answer: { error: { code: 'invalid-arguments' } },
  });
  expect(recorded.local).toEqual([]);
});

test('a failed Cloud call after stopping sync never advises an unchanged retry', async () => {
  const { projects } = gateway({
    synced: { path: SYNCED_FOLDER, moveToTrash: async () => ({ kind: 'moved' }) },
  });
  const remove = await connect({
    ...projects,
    call: async () =>
      toolResult({
        error: {
          code: 'cloud-offline',
          retryable: true,
          message: 'Retrying is safe once the connection is back.',
          data: { appliedNothing: true, retryable: true },
        },
      }),
  });
  const { answer } = await remove('acme/wiki', { moveFolderToTrash: true });
  expect(answer).not.toHaveProperty('error.data.retryable');
  expect(answer).toMatchObject({
    error: {
      code: 'cloud-offline',
      retryable: false,
      data: { appliedNothing: false, folderSync: 'off' },
      message: expect.not.stringContaining('Retrying is safe'),
    },
  });
});

test.each([true, false])(
  'a missing synced folder returns already_gone with moveFolderToTrash %s',
  async (moveFolderToTrash) => {
    const { projects } = gateway({
      probe: 'missing',
      synced: { path: SYNCED_FOLDER, moveToTrash: async () => ({ kind: 'already-gone' }) },
    });
    const remove = await connect(projects);
    expect(await remove('acme/wiki', { moveFolderToTrash })).toEqual({
      isError: false,
      answer: { brainId: CLOUD_ID, folder: { path: SYNCED_FOLDER, outcome: 'already_gone' } },
    });
  },
);

test('a timed-out Trash operation that removed the folder never reports it as kept', async () => {
  const { projects } = gateway({
    probe: 'missing',
    synced: {
      path: SYNCED_FOLDER,
      moveToTrash: async () => ({ kind: 'not-moved', detail: 'The Trash helper timed out.' }),
    },
  });
  const remove = await connect(projects);
  expect(await remove('acme/wiki', { moveFolderToTrash: true })).toMatchObject({
    isError: false,
    answer: {
      brainId: CLOUD_ID,
      folder: { path: SYNCED_FOLDER, outcome: 'already_gone' },
      warnings: [{ code: 'folder_not_moved', detail: expect.stringContaining('timed out') }],
    },
  });
});

test('the hosted MCP does not send a delete after cancellation during name lookup', async () => {
  const controller = new AbortController();
  const calls: FederatedApiCall[] = [];
  const result = await runBrainsDelete(
    { brain: 'acme/wiki', op: { kind: 'delete' } },
    {
      projects: {
        list: async () => {
          controller.abort();
          return [cloudBrain];
        },
        call: async () => {
          throw new Error('unexpected brain tool');
        },
        callApi: async (call) => {
          calls.push(call);
          return { brainId: CLOUD_ID };
        },
      },
      signal: controller.signal,
    },
  );
  expect(result.structuredContent).toMatchObject({ error: { code: 'api-cancelled' } });
  expect(calls).toEqual([]);
});

test.each([true, false])('a local failure reports whether the folder moved (%s)', async (moved) => {
  const { projects } = gateway({
    deletion: () => ({
      kind: 'refused',
      refusal: {
        reason: 'not-deleted',
        message: 'Removing the store failed.',
        folder: { path: NOTES_FOLDER, outcome: moved ? 'moved_to_trash' : 'kept' },
      },
    }),
  });
  const remove = await connect(projects);
  expect(await remove('this-device/notes', { moveFolderToTrash: moved })).toMatchObject({
    isError: true,
    answer: { error: { code: 'brain-not-deleted', data: { folderMovedToTrash: moved } } },
  });
});

test.each([
  ['busy', 'concurrent-operation'],
  ['changed', 'folder-not-confirmed'],
  ['not-stopped', 'brain-not-stopped'],
  ['cleanup-failed', 'gateway-unavailable'],
] as const)(
  'a sync refusal (%s) confirms that no Cloud request was sent',
  async (blocked, code) => {
    const { projects, recorded } = gateway({
      blocked,
      synced: { path: SYNCED_FOLDER, moveToTrash: null },
    });
    const remove = await connect(projects);
    const result = await remove('acme/wiki');
    expect(result).toMatchObject({
      isError: true,
      answer: {
        error: { code, message: expect.stringContaining('No Cloud delete request was sent.') },
      },
    });
    if (blocked === 'cleanup-failed')
      expect(result.answer).toMatchObject({
        error: { data: { appliedNothing: false, folderSync: 'off' } },
      });
    expect(recorded.steps).toEqual([]);
  },
);

test.each(['unknown', 'changed'] as const)(
  'the folder outcome is unconfirmed for a %s probe after a failed move',
  async (probe) => {
    const { projects } = gateway({
      probe,
      synced: {
        path: SYNCED_FOLDER,
        moveToTrash: async () => ({ kind: 'not-moved', detail: 'Cannot verify the folder.' }),
      },
    });
    const remove = await connect(projects);
    expect(await remove('acme/wiki', { moveFolderToTrash: true })).toMatchObject({
      isError: false,
      answer: {
        brainId: CLOUD_ID,
        folder: { path: SYNCED_FOLDER, outcome: 'unconfirmed' },
        warnings: [{ code: 'folder_not_moved' }],
      },
    });
  },
);

test('a stale workspace after turning off sync calls for review before another action', async () => {
  const { projects } = gateway({ synced: { path: SYNCED_FOLDER, moveToTrash: null } });
  const remove = await connect({
    ...projects,
    call: async () =>
      toolResult({
        error: {
          code: 'precondition-failed',
          status: 412,
          message: 'Review it.',
          retryable: false,
        },
      }),
  });
  const { answer } = await remove('acme/wiki', { expectedWorkspaceId: 'acme' });
  expect(answer).toMatchObject({
    error: {
      message: expect.stringContaining('Review the brain and its workspace'),
      retryable: false,
      status: 412,
      data: { folderSync: 'off', appliedNothing: false },
    },
  });
});
