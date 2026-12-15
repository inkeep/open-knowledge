import { expect, test } from 'vitest';
import { createMutationGate } from '../mutation-gate.ts';
import { localBrainAuthorizer } from './brain-authorization.ts';
import {
  createLocalBrainPublicApi,
  LOCAL_ALIAS_BUSY,
  type LocalBrainDetailsChange,
  type LocalBrainIdentity,
  localAliasTaken,
} from './local-brain.ts';
import { brainCallSemantics } from './local-host-composition.ts';

const projectId = 'brn_01jcx3r7m8e9fq2v5w6yz0abcd';

function brainNamed(
  name: string,
  alias: { readonly alias?: string } = { alias: 'notes' },
  taken: readonly string[] = [],
) {
  const writes: LocalBrainDetailsChange[] = [];
  let current = { name, description: '' };
  let currentAlias = alias.alias;
  const brain: LocalBrainIdentity = {
    folder: '/Users/someone/Documents/notes',
    alias: () => currentAlias,
    readDetails: async () => current,
    updateDetails: async (change) => {
      writes.push(change);
      current = { ...current, ...change };
      return current;
    },
    changeAlias: async (next) => {
      if (taken.includes(next)) return 'taken';
      if (next === currentAlias) return 'unchanged';
      currentAlias = next;
      return 'changed';
    },
  };
  return { brain, writes };
}

function serve(brain: LocalBrainIdentity, semantics?: ReturnType<typeof brainCallSemantics>) {
  return createLocalBrainPublicApi({
    projectId,
    acceptLocalAlias: true,
    authorize: localBrainAuthorizer(projectId),
    brain,
    ...(semantics === undefined ? {} : { semantics }),
  });
}

async function call(
  served: (request: Request) => Promise<Response>,
  method: string,
  id: string,
  body?: unknown,
) {
  const response = await served(
    new Request(`http://127.0.0.1:5173/v1/brains/${id}`, {
      method,
      ...(body === undefined
        ? { headers: { 'openknowledge-connection-type': 'cli' } }
        : {
            headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }),
    }),
  );
  return {
    status: response.status,
    retryAfter: response.headers.get('retry-after'),
    body: await response.json(),
  };
}

test.each(['local', projectId])('reading brain %s answers the local brain', async (id) => {
  const { brain } = brainNamed('My notes');
  expect(await call(serve(brain), 'GET', id)).toStrictEqual({
    status: 200,
    retryAfter: null,
    body: {
      kind: 'local',
      id: projectId,
      name: 'My notes',
      alias: 'notes',
      description: '',
      folder: '/Users/someone/Documents/notes',
    },
  });
});

test('a brain this computer has not given an alias answers without one', async () => {
  const { brain } = brainNamed('My notes', {});
  const { body } = await call(serve(brain), 'GET', 'local');
  expect(body).toStrictEqual({
    kind: 'local',
    id: projectId,
    name: 'My notes',
    alias: null,
    description: '',
    folder: '/Users/someone/Documents/notes',
  });
});

test('another brain is not this server’s to read', async () => {
  const { brain } = brainNamed('My notes');
  expect((await call(serve(brain), 'GET', 'brn_01jcx3r7m8e9fq2v5w6yz0wxyz')).status).toBe(404);
});

test('renaming changes the display name and answers the renamed local brain', async () => {
  const { brain, writes } = brainNamed('My notes');
  const served = serve(brain);
  const renamed = await call(served, 'PATCH', 'local', { name: '  Team notes ' });
  expect(renamed).toStrictEqual({
    status: 200,
    retryAfter: null,
    body: {
      kind: 'local',
      id: projectId,
      name: 'Team notes',
      alias: 'notes',
      description: '',
      folder: '/Users/someone/Documents/notes',
    },
  });
  expect(writes).toEqual([{ name: 'Team notes' }]);
  expect((await call(served, 'GET', 'local')).body.name).toBe('Team notes');
});

test('a new alias becomes the brain’s alias, and reads answer it', async () => {
  const { brain, writes } = brainNamed('My notes');
  const served = serve(brain);
  const changed = await call(served, 'PATCH', 'local', { alias: 'team-notes' });
  expect(changed).toStrictEqual({
    status: 200,
    retryAfter: null,
    body: {
      kind: 'local',
      id: projectId,
      name: 'My notes',
      alias: 'team-notes',
      description: '',
      folder: '/Users/someone/Documents/notes',
    },
  });
  expect(writes).toEqual([]);
  expect((await call(served, 'GET', 'local')).body.alias).toBe('team-notes');
});

test('a name and an alias change together', async () => {
  const { brain } = brainNamed('My notes');
  const { status, body } = await call(serve(brain), 'PATCH', 'local', {
    name: 'Team notes',
    alias: 'team-notes',
  });
  expect(status).toBe(200);
  expect(body).toMatchObject({ name: 'Team notes', alias: 'team-notes' });
});

test('an alias another brain holds is refused as alias_taken and the alias stays', async () => {
  const { brain, writes } = brainNamed('My notes', { alias: 'notes' }, ['journal']);
  const served = serve(brain);
  const refused = await call(served, 'PATCH', 'local', { alias: 'journal' });
  expect(refused.status).toBe(409);
  expect(refused.body).toMatchObject({ defined: true, code: 'ALIAS_TAKEN' });
  expect(refused.body).not.toHaveProperty('data');
  expect(refused.body.message).toBe(localAliasTaken('journal'));
  expect(writes).toEqual([]);
  expect((await call(served, 'GET', 'local')).body).toMatchObject({
    name: 'My notes',
    alias: 'notes',
  });
});

test('with a name and an alias another brain holds, nothing is changed and the answer says so', async () => {
  const { brain, writes } = brainNamed('My notes', { alias: 'notes' }, ['journal']);
  const served = serve(brain);
  const refused = await call(served, 'PATCH', 'local', { name: 'Team notes', alias: 'journal' });
  expect(refused.status).toBe(409);
  expect(refused.body).toMatchObject({ defined: true, code: 'ALIAS_TAKEN' });
  expect(refused.body.message).toBe(
    'The alias `journal` belongs to another brain. Nothing was changed.',
  );
  expect(writes).toEqual([]);
  expect((await call(served, 'GET', 'local')).body).toMatchObject({
    name: 'My notes',
    alias: 'notes',
  });
});

test('a rename that fails after the alias changed names the applied alias and the failed rename', async () => {
  const { brain } = brainNamed('My notes');
  const failing: LocalBrainIdentity = {
    ...brain,
    updateDetails: async () => {
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    },
  };
  const served = serve(failing);
  const refused = await call(served, 'PATCH', 'local', { name: 'Team notes', alias: 'team-notes' });
  expect(refused.status).toBe(503);
  expect(refused.body).toMatchObject({ defined: true, code: 'RENAME_INCOMPLETE' });
  expect(refused.body.data).toEqual({ applied: { alias: 'team-notes' } });
  expect(refused.retryAfter).toBe('2');
  expect(refused.body.message).toBe(
    'The alias changed to `team-notes`, but the new name or description could not be written (ENOSPC). Retry without the alias.',
  );
  expect((await call(served, 'GET', 'local')).body).toMatchObject({
    name: 'My notes',
    alias: 'team-notes',
  });
});

test.each([
  ['committed by this request', 'changed', 503],
  ['already in force', 'unchanged', 500],
] as const)(
  'a rename that fails after asking for the alias the brain shows answers by whether the alias was %s',
  async (_, outcome, status) => {
    const { brain } = brainNamed('My notes', { alias: 'team-notes' });
    const failing: LocalBrainIdentity = {
      ...brain,
      changeAlias: async () => outcome,
      updateDetails: async () => {
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      },
    };
    const refused = await call(serve(failing), 'PATCH', 'local', {
      name: 'Team notes',
      alias: 'team-notes',
    });
    expect(refused.status).toBe(status);
  },
);

test('a rename that fails without an alias change answers a plain failure', async () => {
  const { brain } = brainNamed('My notes');
  const failing: LocalBrainIdentity = {
    ...brain,
    updateDetails: async () => {
      throw new Error('disk full');
    },
  };
  const refused = await call(serve(failing), 'PATCH', 'local', { name: 'Team notes' });
  expect(refused.status).toBe(500);
});

test.each([[{ alias: 'team-notes' }], [{ name: 'Team notes', alias: 'team-notes' }]])(
  'an alias change that cannot get the alias lock answers a retryable busy 409 and changes nothing (%j)',
  async (body) => {
    const { brain, writes } = brainNamed('My notes');
    const busy: LocalBrainIdentity = { ...brain, changeAlias: async () => 'busy' };
    const served = serve(busy);
    const refused = await call(served, 'PATCH', 'local', body);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ defined: true, code: 'CONCURRENT_OPERATION' });
    expect(refused.retryAfter).toBe('2');
    expect(refused.body.message).toBe(LOCAL_ALIAS_BUSY);
    expect(writes).toEqual([]);
    expect((await call(served, 'GET', 'local')).body).toMatchObject({
      name: 'My notes',
      alias: 'notes',
    });
  },
);

test('a description alone is stored and answered, and reads answer it', async () => {
  const { brain, writes } = brainNamed('My notes');
  const served = serve(brain);
  const described = await call(served, 'PATCH', 'local', {
    description: '  Runbooks for the payments team ',
  });
  expect(described).toStrictEqual({
    status: 200,
    retryAfter: null,
    body: {
      kind: 'local',
      id: projectId,
      name: 'My notes',
      alias: 'notes',
      description: 'Runbooks for the payments team',
      folder: '/Users/someone/Documents/notes',
    },
  });
  expect(writes).toEqual([{ description: 'Runbooks for the payments team' }]);
  expect((await call(served, 'GET', 'local')).body.description).toBe(
    'Runbooks for the payments team',
  );
});

test('an empty description clears it', async () => {
  const { brain } = brainNamed('My notes');
  const served = serve(brain);
  await call(served, 'PATCH', 'local', { description: 'Runbooks' });
  const cleared = await call(served, 'PATCH', 'local', { description: '' });
  expect(cleared.status).toBe(200);
  expect(cleared.body.description).toBe('');
});

test('a name, an alias and a description change together in one write after the alias', async () => {
  const { brain, writes } = brainNamed('My notes');
  const { status, body } = await call(serve(brain), 'PATCH', 'local', {
    name: 'Team notes',
    alias: 'team-notes',
    description: 'Runbooks',
  });
  expect(status).toBe(200);
  expect(body).toMatchObject({ name: 'Team notes', alias: 'team-notes', description: 'Runbooks' });
  expect(writes).toEqual([{ name: 'Team notes', description: 'Runbooks' }]);
});

test.each([
  ['a line break', 'Runbooks\nfor payments'],
  ['more than 300 characters', 'x'.repeat(301)],
])('a description with %s is refused with 400 and changes nothing', async (_, description) => {
  const { brain, writes } = brainNamed('My notes');
  const served = serve(brain);
  const refused = await call(served, 'PATCH', 'local', { description });
  expect(refused.status).toBe(400);
  expect(writes).toEqual([]);
  expect((await call(served, 'GET', 'local')).body.description).toBe('');
});

test.each(['Team Notes', 'team_notes', '-team'])(
  'an alias that is not lowercase kebab-case (%j) is refused',
  async (alias) => {
    const { brain } = brainNamed('My notes');
    const refused = await call(serve(brain), 'PATCH', 'local', { alias });
    expect(refused.status).toBe(400);
    expect((await call(serve(brain), 'GET', 'local')).body.alias).toBe('notes');
  },
);

test('a rename is refused in a single-file preview and while the server is stopping, and reads go on', async () => {
  const { brain, writes } = brainNamed('My notes');
  const preview = serve(
    brain,
    brainCallSemantics(createMutationGate({ runWithinWriteWaitBudget: (write) => write() }), {
      singleFile: true,
    }),
  );
  expect((await call(preview, 'PATCH', 'local', { name: 'Changed' })).status).toBe(403);
  const mutations = createMutationGate({ runWithinWriteWaitBudget: (write) => write() });
  const stopping = serve(brain, brainCallSemantics(mutations));
  await mutations.close();
  expect((await call(stopping, 'PATCH', 'local', { name: 'Changed' })).status).toBe(503);
  expect((await call(stopping, 'GET', 'local')).status).toBe(200);
  expect(writes).toEqual([]);
});
