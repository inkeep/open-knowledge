import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { LOCAL_DEVICE_SKILLS_PATH } from '@inkeep/openknowledge-core/local-api';
import type { PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { ORPCError } from '@orpc/client';
import { expect, onTestFinished, test, vi } from 'vitest';
import { createDeviceSkillsApi } from './device-skills-api.ts';
import * as disk from './fs-traced.ts';
import { readInstalledSkills, recordSkillInstall } from './installed-skills-marker.ts';
import { skillCopyFixture, skillHash } from './skill-copy-fixture.test-helper.ts';
import * as placements from './skill-placements.ts';
import { readSkillPlacementsStore } from './skill-placements-store.ts';
import * as provenance from './skill-provenance.ts';

function writerRequest(method: 'PUT' | 'PATCH', body: object) {
  return new Request(`https://local.example${LOCAL_DEVICE_SKILLS_PATH}/writer`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('a create-only Global PUT creates once and refuses to overwrite the skill', async () => {
  const home = skillCopyFixture();
  const { handle } = createDeviceSkillsApi({ home });
  const create = (body: string) =>
    handle(
      writerRequest('PUT', { createOnly: true, frontmatter: { description: 'Writes.' }, body }),
    );
  expect((await create('Original'))?.status).toBe(201);
  const path = join(home, '.agents/skills/writer/SKILL.md');
  const original = readFileSync(path, 'utf8');
  const collision = await create('Replacement');
  expect(collision?.status).toBe(409);
  expect(await collision?.json()).toMatchObject({ code: 'DOCUMENT_ALREADY_EXISTS' });
  expect(readFileSync(path, 'utf8')).toBe(original);
});

test.each(['empty', 'companion-only'])(
  'a create-only Global PUT adds a missing manifest in an existing %s folder',
  async (kind) => {
    const home = skillCopyFixture();
    const dir = join(home, '.agents/skills/writer');
    mkdirSync(dir, { recursive: true });
    const guide = join(dir, 'guide.md');
    if (kind === 'companion-only') writeFileSync(guide, 'Keep me');
    const { handle } = createDeviceSkillsApi({ home });
    const response = await handle(
      writerRequest('PUT', { createOnly: true, frontmatter: { description: 'Writes.' }, body: '' }),
    );
    expect(response?.status).toBe(201);
    expect(readFileSync(join(dir, 'SKILL.md'), 'utf8')).toContain('description: Writes.');
    if (kind === 'companion-only') expect(readFileSync(guide, 'utf8')).toBe('Keep me');
  },
);

test('a create-only Global PUT refuses an obstructed manifest in another skill root', async () => {
  const home = skillCopyFixture();
  const dir = join(home, '.agents/skills/writer');
  const obstruction = join(home, '.claude/skills/writer/SKILL.md');
  mkdirSync(dir, { recursive: true });
  mkdirSync(obstruction, { recursive: true });
  const { handle } = createDeviceSkillsApi({ home });
  const response = await handle(
    writerRequest('PUT', { createOnly: true, frontmatter: { description: 'Writes.' }, body: '' }),
  );
  expect(response?.status).toBe(409);
  expect(existsSync(join(dir, 'SKILL.md'))).toBe(false);
  expect(lstatSync(obstruction).isDirectory()).toBe(true);
});

test.each(['PUT', 'PATCH'] as const)(
  'a Global %s identifies a reserved frontmatter key without writing the skill',
  async (method) => {
    const home = skillCopyFixture();
    const { handle } = createDeviceSkillsApi({ home });
    const path = join(home, '.agents/skills/writer/SKILL.md');
    const original = '---\nname: writer\ndescription: Writes.\n---\nOriginal';
    if (method === 'PATCH') {
      mkdirSync(join(home, '.agents/skills/writer'), { recursive: true });
      writeFileSync(path, original);
    }
    const response = await handle(
      writerRequest(method, {
        frontmatter: { description: 'Writes.', frontmatter: 'reserved' },
        body: '',
      }),
    );
    expect(response?.status).toBe(400);
    expect(await response?.json()).toMatchObject({
      code: 'FRONTMATTER_MALFORMED',
      message: expect.stringContaining("'frontmatter' is reserved"),
    });
    if (method === 'PATCH') expect(readFileSync(path, 'utf8')).toBe(original);
    else expect(existsSync(path)).toBe(false);
  },
);

test('a Global body PATCH keeps the closing fence and the complete file an earlier reader opened', async () => {
  const home = skillCopyFixture();
  const dir = join(home, '.agents/skills/writer');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'SKILL.md');
  const original = '---\r\nname: writer\r\ndescription: Writes.\r\n---';
  writeFileSync(path, original);
  const reader = openSync(path, 'r');
  onTestFinished(() => closeSync(reader));
  const { handle } = createDeviceSkillsApi({ home });
  const response = await handle(writerRequest('PATCH', { body: '# Updated' }));
  expect(response?.status).toBe(200);
  expect(readFileSync(path, 'utf8')).toBe(`${original}\r\n# Updated`);
  expect(readFileSync(reader, 'utf8')).toBe(original);
});

test('a Global body PATCH updates the target of an in-folder SKILL.md link', async () => {
  const home = skillCopyFixture();
  const dir = join(home, '.agents/skills/writer');
  mkdirSync(join(dir, 'source'), { recursive: true });
  const path = join(dir, 'SKILL.md');
  const target = join(dir, 'source', 'writer.md');
  const header = '---\nname: writer\ndescription: Writes.\n---\n';
  writeFileSync(target, `${header}Original`);
  symlinkSync('source/writer.md', path, 'file');
  const { handle } = createDeviceSkillsApi({ home });
  const response = await handle(writerRequest('PATCH', { body: 'Updated' }));
  expect(response?.status).toBe(200);
  expect(lstatSync(path).isSymbolicLink()).toBe(true);
  expect(readFileSync(target, 'utf8')).toBe(`${header}Updated`);
});

test('a Global body PATCH refuses a manifest link retargeted during copy sync', async () => {
  const home = skillCopyFixture();
  const dir = join(home, '.agents/skills/writer');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'SKILL.md');
  const original = '---\nname: writer\ndescription: Writes.\n---\nOriginal';
  writeFileSync(path, original);
  const other = join(dir, 'other.md');
  writeFileSync(other, original);
  const { handle } = createDeviceSkillsApi({ home });
  const sync = vi
    .spyOn(placements, 'resyncRecordedSkillCopies')
    .mockImplementationOnce(async () => {
      unlinkSync(path);
      symlinkSync(other, path, 'file');
      return { refreshed: 0, refused: 0 };
    });
  onTestFinished(() => sync.mockRestore());
  const response = await handle(writerRequest('PATCH', { body: 'Updated' }));
  expect(lstatSync(path).isSymbolicLink()).toBe(true);
  expect(response?.status).toBe(404);
  expect(readFileSync(other, 'utf8')).toBe(original);
});

test('a Global body PATCH leaves the target untouched if its link disappears during the write', async () => {
  const home = skillCopyFixture();
  const dir = join(home, '.agents/skills/writer');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'SKILL.md');
  const target = join(dir, 'writer.md');
  const original = '---\nname: writer\ndescription: Writes.\n---\nOriginal';
  writeFileSync(target, original);
  symlinkSync(target, path, 'file');
  const { handle } = createDeviceSkillsApi({ home });
  const write = disk.tracedWriteFileSync;
  const staged = vi.spyOn(disk, 'tracedWriteFileSync').mockImplementationOnce((...args) => {
    write(...args);
    unlinkSync(path);
  });
  onTestFinished(() => staged.mockRestore());
  const response = await handle(writerRequest('PATCH', { body: 'Updated' }));
  expect(existsSync(path)).toBe(false);
  expect(response?.status).toBe(404);
  expect(readFileSync(target, 'utf8')).toBe(original);
});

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
  const update = { frontmatter: { description: 'Writes.' }, body: '' };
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
        body: JSON.stringify({ frontmatter: { description: 'Writes.' }, body: '' }),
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
      new Request(`https://local.example${LOCAL_DEVICE_SKILLS_PATH}/pdf/move-scope`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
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

function deviceSkillRequest(home: string, websiteFetch?: typeof fetch) {
  const { handle } = createDeviceSkillsApi({ home, websiteFetch });
  return async (method: string, path: string, body?: object, headers?: Record<string, string>) => {
    const response = await handle(
      new Request(`https://local.example${LOCAL_DEVICE_SKILLS_PATH}/${path}`, {
        method,
        headers: { ...(body && { 'content-type': 'application/json' }), ...headers },
        ...(body && { body: JSON.stringify(body) }),
      }),
    );
    return { status: response?.status, body: await response?.json() };
  };
}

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
  const request = deviceSkillRequest(home);
  const remove = (query = '', headers: Record<string, string> = {}) =>
    request('DELETE', `writer${query}`, undefined, headers);
  const exists = (root: string) => existsSync(join(home, root, 'writer'));
  const read = (root: string, name = 'writer') =>
    readFileSync(join(home, root, name, 'SKILL.md'), 'utf8');
  return { home, remove, exists, request, read };
}

test('a listed editor link to a shared skill can be read by host', async () => {
  const home = skillCopyFixture();
  const dir = join(home, 'shared-store/writer');
  const text = '---\nname: writer\ndescription: Shared.\n---\nBody.\n';
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), text);
  mkdirSync(join(home, '.claude/skills'), { recursive: true });
  symlinkSync(
    dir,
    join(home, '.claude/skills/writer'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  const request = deviceSkillRequest(home);
  const listed = await request('GET', 'writer?includeContent=true');
  expect(listed).toMatchObject({ status: 200, body: { hosts: ['claude'], files: [{ text }] } });
  expect(await request('GET', 'writer?host=claude&includeContent=true')).toEqual(listed);
});

test('an explicit host edits its own folder when two forks have identical content', async () => {
  const { request, read } = forkedDeviceSkill(undefined, [
    ['.agents/skills', 'Original.'],
    ['.claude/skills', 'Fork.'],
    ['.codex/skills', 'Fork.'],
  ]);
  const original = read('.agents/skills');
  const other = read('.claude/skills');
  const path = '.codex/skills/writer/SKILL.md';
  expect(await request('GET', 'writer?host=codex')).toMatchObject({ status: 200, body: { path } });
  expect(
    await request('PUT', 'writer', {
      host: 'codex',
      frontmatter: { description: 'Writes.' },
      body: 'Original.\n',
    }),
  ).toMatchObject({ status: 200, body: { path } });
  expect(read('.codex/skills')).toBe(original);
  expect(
    await request('PATCH', 'writer', {
      host: 'codex',
      listChanges: { tags: { add: ['draft'] } },
    }),
  ).toMatchObject({ status: 200, body: { path } });
  expect(read('.codex/skills')).toContain('draft');
  expect(read('.claude/skills')).toBe(other);
  expect(read('.agents/skills')).toBe(original);
});

test.each([
  ['copy', 'PUT', 'writer', { frontmatter: { description: 'Updated.' }, body: '' }],
  ['copy', 'PUT', 'writer', { frontmatter: { description: 'Updated.' }, body: '' }, 412],
  ['copy', 'PATCH', 'writer', { listChanges: { tags: { add: ['draft'] } } }, 412],
  ['link', 'PUT', 'writer', { frontmatter: { description: 'Updated.' }, body: '' }],
  ['link', 'PATCH', 'writer', { listChanges: { tags: { add: ['draft'] } } }],
  ['link', 'POST', 'writer/rename', { toName: 'draft' }],
  ['link', 'POST', 'writer/duplicate', { toName: 'draft' }],
] as const)(
  'a vanished %s stops %s %s before it can change another folder (case %#)',
  async (kind, method, path, body, status = 404) => {
    const { home, request, read, exists } = forkedDeviceSkill();
    const original = read('.agents/skills');
    const target = join(home, '.claude/skills/writer');
    if (kind === 'link') {
      rmSync(target, { recursive: true });
      symlinkSync(
        join(home, '.agents/skills/writer'),
        target,
        process.platform === 'win32' ? 'junction' : 'dir',
      );
    } else {
      await placements.recordSkillPlacement(home, 'writer', {
        path: '.claude/skills/writer',
        mode: 'copy',
        hash: skillHash(target),
      });
    }
    const before = readSkillPlacementsStore(home).skills;
    expect((await request('GET', 'writer?host=claude')).status).toBe(200);
    const sync = vi
      .spyOn(placements, 'resyncRecordedSkillCopies')
      .mockImplementationOnce(async () => {
        rmSync(target, { recursive: true });
        return { refreshed: 0, refused: 0 };
      });
    onTestFinished(() => {
      sync.mockRestore();
    });
    const headers = status === 412 ? { 'If-Match': '*' } : undefined;
    expect((await request(method, path, { host: 'claude', ...body }, headers)).status).toBe(status);
    expect(readSkillPlacementsStore(home).skills).toEqual(before);
    expect(exists('.claude/skills')).toBe(false);
    expect(existsSync(join(home, '.agents/skills/draft'))).toBe(false);
    expect(read('.agents/skills')).toBe(original);
  },
);

test('reading and editing a Global skill by host returns that copy with the others as forks', async () => {
  const { request, read } = forkedDeviceSkill();
  const original = read('.agents/skills');
  const path = '.claude/skills/writer/SKILL.md';
  expect(await request('GET', 'writer?host=claude&includeContent=true')).toMatchObject({
    status: 200,
    body: {
      path,
      hosts: ['claude'],
      files: [{ path: 'SKILL.md', text: read('.claude/skills') }],
      forks: [{ host: 'agents', path: '.agents/skills/writer/SKILL.md' }],
    },
  });
  expect(
    await request('PUT', 'writer', {
      host: 'claude',
      frontmatter: { description: 'Editing.' },
      body: 'Revised.',
    }),
  ).toMatchObject({ status: 200, body: { path, description: 'Editing.' } });
  expect(
    await request('PATCH', 'writer', {
      host: 'claude',
      listChanges: { tags: { add: ['review'] } },
    }),
  ).toMatchObject({ status: 200, body: { path } });
  expect(read('.claude/skills')).toContain('Revised.');
  expect(read('.claude/skills')).toContain('review');
  expect(read('.agents/skills')).toBe(original);
  expect(await request('GET', 'writer?includeContent=true')).toMatchObject({
    body: { files: [{ text: original }] },
  });
});

test('duplicate and rename use the chosen Global skill and leave the preferred copy alone', async () => {
  const { request, read, exists } = forkedDeviceSkill(undefined, [
    ['.agents/skills', 'Run /writer for a draft.'],
    ['.claude/skills', 'Claude copy.'],
  ]);
  const original = read('.agents/skills');
  expect(
    await request('POST', 'writer/duplicate', { host: 'claude', toName: 'draft' }),
  ).toMatchObject({ status: 201, body: { path: '.agents/skills/draft/SKILL.md' } });
  expect(read('.agents/skills', 'draft')).toContain('Claude copy');
  expect(
    await request('POST', 'writer/rename', { host: 'claude', toName: 'editor' }),
  ).toMatchObject({ status: 200, body: { path: '.claude/skills/editor/SKILL.md' } });
  expect(read('.claude/skills', 'editor')).toContain('Claude copy');
  expect(exists('.claude/skills')).toBe(false);
  expect(exists('.agents/skills')).toBe(true);
  expect(read('.agents/skills')).toBe(original);
});

test('an absent host cannot select or create a different Global skill', async () => {
  const { request, read, exists } = forkedDeviceSkill();
  const original = read('.agents/skills');
  expect((await request('GET', 'writer?host=codex')).status).toBe(404);
  const body = { host: 'codex', frontmatter: { description: 'Wrong copy.' }, body: '' };
  expect((await request('PUT', 'writer', body)).status).toBe(404);
  expect((await request('PUT', 'writer', body, { 'If-Match': '*' })).status).toBe(412);
  expect((await request('PUT', 'absent', body)).status).toBe(404);
  expect((await request('GET', 'absent')).status).toBe(404);
  expect(
    (await request('PATCH', 'writer', { host: 'codex', listChanges: { tags: { add: ['wrong'] } } }))
      .status,
  ).toBe(404);
  expect((await request('GET', 'writer/upstream?host=codex')).status).toBe(404);
  expect((await request('POST', 'writer/reimport', { host: 'codex' })).status).toBe(404);
  for (const action of ['duplicate', 'rename']) {
    expect(
      (await request('POST', `writer/${action}`, { host: 'codex', toName: 'draft' })).status,
    ).toBe(404);
  }
  expect(exists('.codex/skills')).toBe(false);
  expect(read('.agents/skills')).toBe(original);
});

async function importedDeviceFork() {
  const home = skillCopyFixture();
  const skill = (body: string) => `---\nname: writer\ndescription: Writes.\n---\n${body}\n`;
  let published = skill('First');
  let duringFetch: (() => void) | undefined;
  const request = deviceSkillRequest(home, async (url) => {
    duringFetch?.();
    return String(url).endsWith('/index.json')
      ? Response.json({ skills: [{ name: 'writer', files: ['SKILL.md'] }] })
      : new Response(published);
  });
  expect(
    (await request('POST', 'import', { source: 'skills.fixture.example', skill: 'writer' })).status,
  ).toBe(201);
  const fork = join(home, '.claude/skills/writer');
  mkdirSync(fork, { recursive: true });
  writeFileSync(join(fork, 'SKILL.md'), skill('Hand edited'));
  published = skill('Second');
  return {
    home,
    request,
    fork,
    published,
    skill,
    publish(body: string) {
      published = skill(body);
    },
    restoreDuringFetch() {
      duringFetch = () => writeFileSync(join(fork, 'SKILL.md'), skill('First'));
    },
    removePreferredDuringFetch() {
      duringFetch = () =>
        rmSync(join(home, '.agents/skills/writer'), { recursive: true, force: true });
    },
  };
}

test('a fork that rejoins the preferred copy during reimport cannot redirect the write', async () => {
  const { request, restoreDuringFetch } = await importedDeviceFork();
  restoreDuringFetch();
  expect(await request('POST', 'writer/reimport', { host: 'claude' })).toMatchObject({
    status: 409,
    body: { code: 'CONCURRENT_OPERATION' },
  });
  expect(await request('GET', 'writer?includeContent=true')).toMatchObject({
    body: { files: [{ text: expect.stringContaining('First') }] },
  });
});

test('reimport refuses to write if the selected fork becomes preferred during the download', async () => {
  const { request, fork, skill, removePreferredDuringFetch } = await importedDeviceFork();
  removePreferredDuringFetch();
  expect(await request('POST', 'writer/reimport', { host: 'claude' })).toMatchObject({
    status: 409,
    body: { code: 'CONCURRENT_OPERATION' },
  });
  expect(readFileSync(join(fork, 'SKILL.md'), 'utf8')).toBe(skill('Hand edited'));
});

test.each(['replace', 'reimport'])(
  'sync cannot undo a fork %s that restores the last recorded copy',
  async (operation) => {
    const { home, request, fork, published, skill } = await importedDeviceFork();
    const agents = join(home, '.agents/skills/writer/SKILL.md');
    writeFileSync(agents, skill('Preferred edit'));
    writeFileSync(join(fork, 'SKILL.md'), published);
    await placements.recordSkillPlacement(home, 'writer', {
      path: '.claude/skills/writer',
      mode: 'copy',
      hash: skillHash(fork),
    });
    writeFileSync(join(fork, 'SKILL.md'), skill('Hand edited'));
    const result =
      operation === 'reimport'
        ? await request('POST', 'writer/reimport', { host: 'claude' })
        : await request('PUT', 'writer', {
            host: 'claude',
            frontmatter: { description: 'Writes.' },
            body: 'Second\n',
          });
    expect(result).toMatchObject({
      status: 200,
      body: { origin: null, modified: false },
    });
    expect(readFileSync(join(fork, 'SKILL.md'), 'utf8')).toBe(published);
    expect(readFileSync(agents, 'utf8')).toBe(skill('Preferred edit'));
  },
);

test.each(['reimport', 'rename', 'duplicate'])(
  '%s detects a host copy refreshed by sync just before writing',
  async (action) => {
    const { home, fork, request, skill } = await importedDeviceFork();
    await placements.recordSkillPlacement(home, 'writer', {
      path: '.claude/skills/writer',
      mode: 'copy',
      hash: skillHash(fork),
    });
    const input = action === 'reimport' ? { host: 'claude' } : { host: 'claude', toName: 'draft' };
    expect(await request('POST', `writer/${action}`, input)).toMatchObject({
      status: 409,
      body: { code: 'CONCURRENT_OPERATION' },
    });
    expect(readFileSync(join(fork, 'SKILL.md'), 'utf8')).toBe(skill('First'));
    expect((await request('GET', 'draft')).status).toBe(404);
  },
);

test('a reimported fork repairs the import record after the old preferred copy is removed', async () => {
  const { request, publish } = await importedDeviceFork();
  expect((await request('POST', 'writer/reimport', { host: 'claude' })).status).toBe(200);
  expect((await request('DELETE', 'writer?host=agents')).status).toBe(200);
  expect(await request('GET', 'writer/upstream')).toMatchObject({
    status: 200,
    body: { updateAvailable: false },
  });
  expect(await request('POST', 'writer/reimport', {})).toMatchObject({
    status: 200,
    body: { updated: false, modified: false },
  });
  publish('First');
  expect(await request('GET', 'writer/upstream')).toMatchObject({
    body: { updateAvailable: true, localBody: 'Second\n', upstreamBody: 'First\n' },
  });
});

test('preview and reimport target the chosen fork without marking the preferred copy current', async () => {
  const { home, request, fork, published, skill } = await importedDeviceFork();
  const install = {
    scope: 'global' as const,
    hosts: ['agents'],
    scripts: true,
    installedAt: '2026-12-01T00:00:00.000Z',
  };
  await recordSkillInstall(home, 'writer', install);
  expect(await request('GET', 'writer?host=claude')).toMatchObject({
    body: { origin: null, modified: false },
  });
  expect(await request('GET', 'writer')).toMatchObject({
    body: { origin: { source: 'skills.fixture.example' }, modified: false },
  });
  expect(await request('GET', 'writer/upstream?host=claude')).toMatchObject({
    status: 200,
    body: { updateAvailable: true, localBody: 'Hand edited\n', upstreamBody: 'Second\n' },
  });
  expect(readFileSync(join(fork, 'SKILL.md'), 'utf8')).toBe(skill('Hand edited'));
  expect(await request('POST', 'writer/reimport', { host: 'claude' })).toMatchObject({
    status: 200,
    body: { updated: true, path: '.claude/skills/writer/SKILL.md', origin: null, modified: false },
  });
  expect(readInstalledSkills(home).skills.writer).toEqual(install);
  expect(readFileSync(join(fork, 'SKILL.md'), 'utf8')).toBe(published);
  expect(await request('GET', 'writer/upstream?host=claude')).toMatchObject({
    body: { updateAvailable: false },
  });
  expect((await request('POST', 'writer/rename', { host: 'claude', toName: 'draft' })).status).toBe(
    200,
  );
  expect(readInstalledSkills(home).skills.writer).toEqual(install);
  expect(await request('GET', 'writer/upstream')).toMatchObject({
    body: { updateAvailable: true, localBody: 'First\n' },
  });
});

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
  expect(await remove('?host=claude')).toMatchObject({
    status: 200,
    body: { existed: true, skill: { path: '.claude/skills/writer/SKILL.md' } },
  });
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
