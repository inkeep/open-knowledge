import { describe, expect, it } from 'vitest';
import { onlyCloudBrain } from './brain-read.ts';
import { brainCapabilities, brainMemberWithoutNamedRoleCapabilities } from './capabilities.ts';
import {
  BrainMemberSchema,
  BrainSchema,
  CloudBrainAnswerSchema,
  CloudBrainSchema,
} from './schemas.ts';

const identity = {
  brainId: '11111111-2222-4333-8444-555555555555',
  workspaceId: '33333333-2222-4333-8444-555555555555',
  name: 'Wine notes',
  alias: 'wine',
  description: '',
};

const cloudRead = {
  ...identity,
  audience: 'team',
  status: 'ready',
  origin: null,
  url: null,
  collabUrl: null,
  createdAt: '2026-09-01T09:00:00.000Z',
  updatedAt: '2026-10-02T10:30:00.000Z',
  ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
};

const localRead = { kind: 'local', brainId: 'local', name: 'Notebook', folder: '/brains/notes' };

describe('a Cloud brain answer without kind', () => {
  it('reads as a Cloud brain from brains_get and brains_update', () => {
    expect(BrainSchema.parse(cloudRead).kind).toBe('cloud');
  });
});

describe('the brain kind', () => {
  it('tells a Cloud brain from a local brain', () => {
    expect(BrainSchema.parse({ ...cloudRead, kind: 'cloud' }).kind).toBe('cloud');
    expect(BrainSchema.parse(localRead).kind).toBe('local');
  });

  it('rejects undeclared brain kinds on the server', () => {
    expect(BrainSchema.safeParse({ ...cloudRead, kind: 'remote' }).success).toBe(false);
  });

  it('accepts only a Cloud brain', () => {
    expect(() => onlyCloudBrain({ kind: 'unknown', raw: { kind: 'remote' } })).toThrow(
      'Unrecognized brain storage',
    );
    expect(onlyCloudBrain(BrainSchema.parse(cloudRead)).workspaceId).toBe(identity.workspaceId);
    expect(() => onlyCloudBrain(BrainSchema.parse(localRead))).toThrow(
      'Brain local is kept on a computer, not in Cloud.',
    );
  });

  it('refuses a Cloud reply that carries only the renamed fields', () => {
    expect(BrainSchema.safeParse({ ...identity, kind: 'cloud' }).success).toBe(false);
    expect(CloudBrainSchema.safeParse({ ...identity, id: identity.brainId }).success).toBe(false);
  });
});

describe('a brain answer from a server that does not send id, lastOpenedAt or owners yet', () => {
  it.each([
    ['brains_get', BrainSchema],
    ['workspaces_brains_get', CloudBrainAnswerSchema],
  ])(
    'fills a Cloud get from %s with id from brainId, lastOpenedAt null and owners empty, and keeps no brainId',
    (_name, schema) => {
      const read = schema.parse({ ...cloudRead, kind: 'cloud' });
      expect(read).toMatchObject({ id: identity.brainId, lastOpenedAt: null, owners: [] });
      expect(read).not.toHaveProperty('brainId');
    },
  );

  it('keeps what the server sent', () => {
    const owners = [{ id: 'user-1', name: 'Ada', image: null, email: 'ada@example.test' }];
    const read = {
      ...cloudRead,
      id: identity.brainId,
      lastOpenedAt: '2026-10-03T08:00:00.000Z',
      owners,
    };
    expect(BrainSchema.parse(read)).toMatchObject({
      lastOpenedAt: '2026-10-03T08:00:00.000Z',
      owners,
    });
  });

  it('reads a local brain from brains_get and brains_update with id from brainId in its place, a missing alias as null and a missing description as empty', () => {
    const { brainId: _brainId, ...local } = localRead;
    expect(BrainSchema.parse(localRead)).toEqual({
      ...local,
      id: 'local',
      alias: null,
      description: '',
    });
    const named = { ...localRead, alias: 'notes' };
    const { brainId: _namedId, ...namedLocal } = named;
    expect(BrainSchema.parse(named)).toEqual({ ...namedLocal, id: 'local', description: '' });
  });
});

describe('a brain answer that carries only id', () => {
  it('reads a Cloud brain and a local brain with no brainId', () => {
    const { brainId, ...cloudUnnamed } = cloudRead;
    const read = BrainSchema.parse({
      ...cloudUnnamed,
      id: brainId,
      kind: 'cloud',
      lastOpenedAt: null,
      owners: [],
    });
    expect(read).toMatchObject({ id: brainId, kind: 'cloud' });
    expect(read).not.toHaveProperty('brainId');
    const { brainId: localId, ...local } = localRead;
    expect(BrainSchema.parse({ ...local, id: localId })).toEqual({
      ...local,
      id: localId,
      alias: null,
      description: '',
    });
  });
});

describe('brain member etags', () => {
  it.each([
    ['brain', '"sha256-1"', true],
    ['brain', 'sha256-1', false],
    ['brain', 'W/"sha256-1"', false],
    ['brain', null, false],
    ['workspace', null, true],
    ['workspace', '"sha256-1"', false],
    ['future-source', null, true],
  ] as const)('checks etag %s / %s', (accessFrom, etag, valid) => {
    const result = BrainMemberSchema.safeParse({
      user: { id: 'user-1', name: 'Kai', email: 'kai@example.com', image: null },
      role: 'editor',
      accessFrom,
      etag,
      createdAt: null,
      updatedAt: null,
      ...brainMemberWithoutNamedRoleCapabilities(),
    });
    expect(result.success).toBe(valid);
  });
});
