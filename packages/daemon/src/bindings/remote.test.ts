import { serveMethodRelay } from '@inkeep/openknowledge-core/server';
import { expect, test } from 'vitest';
import { readFolderMessage, readFolderRequest, writeFolderMessage } from './folder-messages.ts';
import { createRemoteFolderBindingManager, RELAYED_FOLDER_METHODS } from './remote.ts';

const BRAIN = 'https://cloud.example/brains/11111111-1111-4111-8111-111111111111';

function remoteManager(sent: { kind: string; method: unknown; args: unknown }[]) {
  return createRemoteFolderBindingManager({
    request: async (kind, params) => {
      sent.push({ kind, method: params.method, args: params.args });
      return { value: null };
    },
    subscribe: () => () => {},
    roots: {
      loadBindings: () => [],
      currentPrincipal: () => null,
      currentCredential: () => null,
      stagingRoots: {
        locate: () => '/staging',
        record: () => {},
        recorded: () => false,
        forget: () => {},
        list: () => [],
      },
      realpath: (folder) => folder,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    },
  });
}

test('the app asks a background process to resume a brain as resumeForBrain', async () => {
  const sent: { kind: string; method: unknown; args: unknown }[] = [];
  await remoteManager(sent).resumeForBrain(BRAIN);
  expect(sent).toEqual([{ kind: 'folder', method: 'resumeForBrain', args: [BRAIN] }]);
});

test('a background process resumes a brain asked for as resumeForBrain and refuses the earlier resumeForProject', async () => {
  const resumed: string[] = [];
  const relay = serveMethodRelay(
    {
      resumeForBrain: async (brainUrl: string) => {
        resumed.push(brainUrl);
      },
    },
    RELAYED_FOLDER_METHODS,
  );
  const connection = { client: 'app' } as never;
  await expect(relay({ method: 'resumeForBrain', args: [BRAIN] }, connection)).resolves.toEqual({
    value: null,
  });
  await expect(
    relay({ method: 'resumeForProject', args: [BRAIN] }, connection),
  ).rejects.toMatchObject({
    code: 'unsupported',
    message: 'Method resumeForProject is not relayed.',
  });
  expect(resumed).toEqual([BRAIN]);
});

test('folder relays use the same paths with an earlier desktop or host', () => {
  const path = 'plans/draft.md';
  const sent: { kind: string; method: unknown; args: unknown }[] = [];
  remoteManager(sent).leaseLinks(BRAIN, { relPath: 'a.png', documentPath: path });
  const lease = { relPath: 'a.png', docName: path };
  expect(sent[0].args).toEqual([BRAIN, lease]);
  expect(readFolderRequest({ args: [BRAIN, lease] }).args).toEqual([
    BRAIN,
    { relPath: 'a.png', documentPath: path },
  ]);
  expect(writeFolderMessage({ args: [BRAIN, { pagePath: null }] })).toEqual({
    args: [BRAIN, { pageDocName: null }],
  });
  const query = {
    command: { kind: 'synced-location', item: { kind: 'document', documentPath: path } },
  };
  const wireQuery = {
    command: { kind: 'synced-location', item: { kind: 'document', docName: path } },
  };
  expect(writeFolderMessage(query)).toEqual(wireQuery);
  expect(readFolderMessage(wireQuery)).toEqual(query);
  for (const field of ['value', 'event', 'result']) {
    const internal = { [field]: { documentPath: path } };
    const wire = { [field]: { docName: path } };
    expect(writeFolderMessage(internal)).toEqual(wire);
    expect(readFolderMessage(wire)).toEqual(internal);
  }
  const state = { state: { stuck: [{ documentPath: path }] } };
  const stored = { state: { stuck: [{ docName: path }] } };
  expect(writeFolderMessage(state)).toEqual(stored);
  expect(readFolderMessage([stored])).toEqual([state]);
});
