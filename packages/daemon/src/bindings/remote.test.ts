import { serveMethodRelay } from '@inkeep/openknowledge-core/server';
import { expect, test } from 'vitest';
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
