import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { LOCAL_DEVICE_SKILLS_PATH } from '@inkeep/openknowledge-core/local-api';
import type { PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { ORPCError } from '@orpc/client';
import { expect, onTestFinished, test, vi } from 'vitest';
import { createDeviceSkillsApi } from './device-skills-api.ts';
import { skillCopyFixture } from './skill-copy-fixture.test-helper.ts';
import * as placements from './skill-placements.ts';
import * as provenance from './skill-provenance.ts';

test('device skills and files require an existing target for If-Match and accept * on it', async () => {
  const home = skillCopyFixture();
  const { handle } = createDeviceSkillsApi({ home });
  const skill = `https://local.example${LOCAL_DEVICE_SKILLS_PATH}/writer`;
  const file = `${skill}/files?path=guide.md`;
  const dir = join(home, '.agents/skills/writer');
  const write = async (url: string, body?: object, ifMatch: string | null = '*') => {
    const response = await handle(
      new Request(url, {
        method: body ? 'PUT' : 'DELETE',
        headers: {
          'content-type': 'application/json',
          ...(ifMatch !== null && { 'If-Match': ifMatch }),
        },
        ...(body && { body: JSON.stringify(body) }),
      }),
    );
    return response?.status;
  };
  const update = { frontmatter: { description: 'Writes.' } };
  expect(await write(file, undefined, '"stale"')).toBe(404);
  expect(await write(file, { text: 'Guide' }, '"stale"')).toBe(404);
  expect(await write(skill, update, '"stale"')).toBe(412);
  expect(await write(skill, update)).toBe(412);
  expect(existsSync(dir)).toBe(false);
  expect(await write(skill)).toBe(412);
  expect(await write(skill, update, null)).toBe(201);
  expect(await write(skill, update)).toBe(200);

  const guide = { text: 'Guide' };
  const removeFile = (condition: string) =>
    handle(new Request(file, { method: 'DELETE', headers: { 'If-Match': condition } }));
  expect(await write(file, guide, '"stale"')).toBe(412);
  expect(await write(file, guide)).toBe(412);
  expect(existsSync(join(dir, 'guide.md'))).toBe(false);
  const missing = await removeFile('*');
  expect(missing?.status).toBe(412);
  expect(await missing?.json()).not.toHaveProperty('data.etag');
  expect(await write(file, guide, null)).toBe(201);
  expect(await write(file, { text: 'Changed' }, '"stale"')).toBe(412);
  expect(await write(file, { text: 'Changed', ifNoneMatch: '*' })).toBe(412);
  expect(readFileSync(join(dir, 'guide.md'), 'utf8')).toBe('Guide');
  const read = async () => {
    const response = await handle(new Request(file));
    expect(response?.status).toBe(200);
    if (!response) throw new Error('Missing skill file response');
    return ((await response.json()) as { etag: string }).etag;
  };
  const tag = await read();
  expect(await write(file, { text: 'Changed', ifMatch: `"sha256-${'0'.repeat(64)}"` }, tag)).toBe(
    412,
  );
  expect(await write(file, { text: 'Changed' }, `"old", ${tag}`)).toBe(200);
  const stale = await removeFile(tag);
  expect(stale?.status).toBe(412);
  const current = await read();
  expect(current).not.toBe(tag);
  expect(await stale?.json()).toMatchObject({
    code: 'PRECONDITION_FAILED',
    data: { type: 'urn:openknowledge:error:precondition-failed', etag: current },
  });
  expect(readFileSync(join(dir, 'guide.md'), 'utf8')).toBe('Changed');
  expect((await removeFile(current))?.status).toBe(200);
  expect(await write(skill)).toBe(200);
  expect(existsSync(dir)).toBe(false);
});

test.each([null, '*'])(
  'Global skill folder deletion rejects a file tag and removes the tree with If-Match %s',
  async (ifMatch) => {
    const home = skillCopyFixture();
    const dir = join(home, '.agents/skills/writer');
    const folder = join(dir, 'references');
    const file = join(folder, 'nested/guide.md');
    mkdirSync(join(folder, 'nested'), { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), '---\nname: writer\ndescription: Writes.\n---\n');
    writeFileSync(file, 'Guide');
    const { handle } = createDeviceSkillsApi({ home });
    const url = `https://local.example${LOCAL_DEVICE_SKILLS_PATH}/writer/files?path=references`;
    const remove = (condition: string | null) =>
      handle(
        new Request(url, {
          method: 'DELETE',
          headers: condition === null ? {} : { 'If-Match': condition },
        }),
      );

    const refused = await remove('"stale"');
    expect(refused?.status).toBe(412);
    expect(await refused?.json()).not.toHaveProperty('data.etag');
    expect(readFileSync(file, 'utf8')).toBe('Guide');

    const deleted = await remove(ifMatch);
    expect(deleted?.status).toBe(200);
    expect(await deleted?.json()).toEqual({ path: 'references', existed: true });
    expect(existsSync(folder)).toBe(false);
    expect(existsSync(join(dir, 'SKILL.md'))).toBe(true);

    const missing = await remove(null);
    expect(missing?.status).toBe(200);
    expect(await missing?.json()).toEqual({ path: 'references', existed: false });
  },
);

test.each([
  { method: 'PATCH', removeFolder: false },
  { method: 'DELETE', removeFolder: false },
  { method: 'DELETE', removeFolder: true },
])(
  'conditional $method refuses a skill removed during copy sync (removeFolder=$removeFolder)',
  async ({ method, removeFolder }) => {
    const home = skillCopyFixture();
    const { handle } = createDeviceSkillsApi({ home });
    const url = `https://local.example${LOCAL_DEVICE_SKILLS_PATH}/writer`;
    const manifest = join(home, '.agents/skills/writer/SKILL.md');
    const created = await handle(
      new Request(url, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ frontmatter: { description: 'Writes.' } }),
      }),
    );
    expect(created?.status).toBe(201);
    const sync = vi
      .spyOn(placements, 'resyncRecordedSkillCopies')
      .mockImplementationOnce(async () => {
        unlinkSync(manifest);
        if (removeFolder) rmdirSync(join(home, '.agents/skills/writer'));
        return { refreshed: 0, refused: 0 };
      });
    onTestFinished(() => {
      sync.mockRestore();
    });
    const response = await handle(
      new Request(url, {
        method,
        headers: { 'If-Match': '*', 'content-type': 'application/json' },
        ...(method === 'PATCH' && {
          body: JSON.stringify({ listChanges: { tags: { add: ['docs'] } } }),
        }),
      }),
    );
    expect(existsSync(manifest)).toBe(false);
    expect(existsSync(join(home, '.agents/skills/writer'))).toBe(!removeFolder);
    expect(response?.status).toBe(412);
  },
);

test.each([
  {
    refusal: new ORPCError('BRAIN_BUSY', { status: 429, message: 'The brain is busy.' }),
    status: 429,
    code: 'BRAIN_BUSY',
    retryAfter: true,
  },
  {
    refusal: new ORPCError('STORAGE_FULL', { status: 507, message: 'The brain is full.' }),
    status: 507,
    code: 'STORAGE_FULL',
    retryAfter: false,
  },
  {
    refusal: new ORPCError('PAYLOAD_TOO_LARGE', {
      status: 413,
      message: 'The skill is too large.',
      data: { committed: false, type: 'urn:openknowledge:error:document-too-large' },
    }),
    status: 413,
    code: 'PAYLOAD_TOO_LARGE',
    retryAfter: false,
    data: { type: 'urn:openknowledge:error:document-too-large' },
  },
])(
  'a move into a brain that refuses with $code answers the brain’s own refusal and keeps the Global skill',
  async ({ refusal, status, code, retryAfter, data }) => {
    const home = skillCopyFixture();
    mkdirSync(join(home, '.agents/skills/pdf'), { recursive: true });
    writeFileSync(
      join(home, '.agents/skills/pdf/SKILL.md'),
      '---\nname: pdf\ndescription: PDF.\n---\n# PDF\n',
    );
    const missing = new ORPCError('NOT_FOUND', { status: 404, message: 'No skill pdf.' });
    const refusing = (name?: string | symbol): unknown =>
      new Proxy(() => {}, {
        get: (_target, next) => refusing(next),
        apply: () => Promise.reject(name === 'get' ? missing : refusal),
      });
    const { handle } = createDeviceSkillsApi({
      home,
      brain: async (brainId) => ({
        kind: 'brain',
        brainId,
        api: refusing() as PublicApiClient,
        bytes: () => Promise.reject(refusal),
      }),
    });

    const response = await handle(
      new Request(`https://local.example${LOCAL_DEVICE_SKILLS_PATH}/move-scope`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'pdf',
          brainId: 'brn_0000000000000000000000',
          fromScope: 'global',
          toScope: 'brain',
        }),
      }),
    );

    expect(response?.status).toBe(status);
    expect(response?.headers.has('retry-after')).toBe(retryAfter);
    expect(await response?.json()).toMatchObject({ code, ...(data === undefined ? {} : { data }) });
    expect(existsSync(join(home, '.agents/skills/pdf/SKILL.md'))).toBe(true);
  },
);

function forkedDeviceSkill(
  duringRead?: (home: string) => void,
  copies: ReadonlyArray<readonly [string, string]> = [
    ['.agents/skills', 'Agents copy.'],
    ['.claude/skills', 'Claude copy, edited by hand.'],
  ],
) {
  const home = skillCopyFixture();
  for (const [root, body] of copies) {
    mkdirSync(join(home, root, 'writer'), { recursive: true });
    writeFileSync(
      join(home, root, 'writer/SKILL.md'),
      `---\nname: writer\ndescription: Writes.\n---\n${body}\n`,
    );
  }
  if (duringRead !== undefined) {
    const create = provenance.createSkillProvenance;
    const spy = vi.spyOn(provenance, 'createSkillProvenance').mockImplementation((options) => {
      const real = create(options);
      return {
        ...real,
        listPass: () => {
          const pass = real.listPass();
          return {
            ...pass,
            fields: async (row) => {
              duringRead(home);
              return pass.fields(row);
            },
          };
        },
      };
    });
    onTestFinished(() => {
      spy.mockRestore();
    });
  }
  const { handle } = createDeviceSkillsApi({ home });
  const remove = async (query = '', headers: Record<string, string> = {}) => {
    const response = await handle(
      new Request(`https://local.example${LOCAL_DEVICE_SKILLS_PATH}/writer${query}`, {
        method: 'DELETE',
        headers,
      }),
    );
    return { status: response?.status, body: await response?.json() };
  };
  const exists = (root: string) => existsSync(join(home, root, 'writer'));
  return { remove, exists };
}

test('a name-only delete of a Global skill whose copies differ is refused and deletes nothing', async () => {
  const { remove, exists } = forkedDeviceSkill();
  const refused = await remove();
  expect(refused.status).toBe(409);
  expect(refused.body).toMatchObject({
    code: 'SKILL_FORKED',
    message: expect.stringMatching(/agents.*claude/),
  });
  expect(exists('.agents/skills')).toBe(true);
  expect(exists('.claude/skills')).toBe(true);
});

test('a resent delete of the Global copy a host names leaves the other copy in place', async () => {
  const { remove, exists } = forkedDeviceSkill();
  expect(await remove('?host=agents')).toMatchObject({ status: 200, body: { existed: true } });
  expect(await remove('?host=agents')).toMatchObject({ status: 200, body: { existed: false } });
  expect(exists('.agents/skills')).toBe(false);
  expect(exists('.claude/skills')).toBe(true);
});

test('a delete that names the Global copy the list does not prefer removes only that copy', async () => {
  const { remove, exists } = forkedDeviceSkill();
  expect(await remove('?host=claude')).toMatchObject({ status: 200, body: { existed: true } });
  expect(exists('.agents/skills')).toBe(true);
  expect(exists('.claude/skills')).toBe(false);
});

test('a name-only delete of the last Global copy removes it, and a resent one deletes nothing', async () => {
  const { remove, exists } = forkedDeviceSkill();
  await remove('?host=claude');
  expect(await remove()).toMatchObject({ status: 200, body: { existed: true } });
  expect(await remove()).toMatchObject({ status: 200, body: { existed: false } });
  expect(exists('.agents/skills')).toBe(false);
});

test('a delete of the Global copy a host names keeps the other copy when the named one goes first', async () => {
  const { remove, exists } = forkedDeviceSkill((home) =>
    rmSync(join(home, '.agents/skills/writer'), { recursive: true, force: true }),
  );
  expect(await remove('?host=agents')).toMatchObject({ status: 200, body: { existed: false } });
  expect(exists('.claude/skills')).toBe(true);
});

test('a conditional delete of a Global copy that goes away first answers 412', async () => {
  const { remove, exists } = forkedDeviceSkill((home) =>
    rmSync(join(home, '.claude/skills/writer'), { recursive: true, force: true }),
  );
  expect(await remove('?host=claude', { 'If-Match': '*' })).toMatchObject({ status: 412 });
  expect(exists('.agents/skills')).toBe(true);
});

test('a delete that names one host of a shared Global copy removes that copy from every host holding it', async () => {
  const { remove, exists } = forkedDeviceSkill(undefined, [
    ['.agents/skills', 'Agents copy.'],
    ['.claude/skills', 'Copy edited by hand.'],
    ['.codex/skills', 'Copy edited by hand.'],
  ]);
  expect(await remove('?host=codex')).toMatchObject({ status: 200, body: { existed: true } });
  expect(exists('.claude/skills')).toBe(false);
  expect(exists('.codex/skills')).toBe(false);
  expect(exists('.agents/skills')).toBe(true);
  expect(await remove('?host=codex', { 'If-Match': '*' })).toMatchObject({ status: 412 });
});
