import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { parseFrontmatterRecord } from '@inkeep/openknowledge-core';
import { LOCAL_DEVICE_SKILLS_PATH } from '@inkeep/openknowledge-core/local-api';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import {
  createDeviceSkillsApi,
  type DeviceSkillsBrain,
} from '@inkeep/openknowledge-server/device-skills-api';
import { afterEach, expect, test, vi } from 'vitest';
import {
  createLocalFolderBrain,
  startFolderBrainHost,
} from '../testing/local-folder-brain.test-helper.ts';
import { createDeviceSkillsBrains } from './device-skills-brains.ts';
import { startLocalEndpoint } from './local-endpoint.ts';
import { NO_DEVICE_SETTINGS_CALLS, NO_SETTINGS_CALLS } from './me-settings.test-helper.ts';
import { openPageSession } from './page-stand-in.test-helper.ts';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(() => vi.unstubAllEnvs());
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const chmodIgnored = process.platform === 'win32' || process.getuid?.() === 0;

function holdReadOnly(dir: string) {
  chmodSync(dir, 0o555);
  cleanups.push(async () => chmodSync(dir, 0o755));
}

const skillMd = (name: string, description: string, body = `# ${name}\n`) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n${body}`;

async function device(
  brain?: (brainId: string) => Promise<DeviceSkillsBrain>,
  websiteFetch?: typeof fetch,
) {
  const home = await mkdtemp(join(tmpdir(), 'ok-device-skills-'));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  const endpoint = await startLocalEndpoint({
    event: () => {},
    listBrains: async () => [],
    deviceSettings: NO_DEVICE_SETTINGS_CALLS,
    mySettings: NO_SETTINGS_CALLS,
    deviceSkills: createDeviceSkillsApi({
      home,
      ...(brain === undefined ? {} : { brain }),
      ...(websiteFetch === undefined ? {} : { websiteFetch }),
    }).handle,
  });
  cleanups.push(() => endpoint.close());
  const session = await openPageSession(endpoint.value);
  cleanups.push(() => session.close());
  const call = async (method: string, path: string, body?: unknown) => {
    const answer = await session.request({
      method,
      path: `${LOCAL_DEVICE_SKILLS_PATH}${path}`,
      ...(body === undefined
        ? {}
        : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
    return {
      status: answer.status,
      body: answer.body === '' ? undefined : JSON.parse(answer.body),
      retryAfter: answer.headers['retry-after'],
    };
  };
  const seed = (name: string, files: Readonly<Record<string, string>> = {}, root = '.agents') => {
    const dir = join(home, root, 'skills', name);
    for (const [path, text] of Object.entries({
      'SKILL.md': skillMd(name, `About ${name}`),
      ...files,
    })) {
      mkdirSync(join(dir, path, '..'), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    return dir;
  };
  return { home, call, seed };
}

test('a Global skill is created, listed, read with its content, changed and deleted for good', async () => {
  const { home, call } = await device();

  const created = await call('PUT', '/pdf', {
    frontmatter: { description: 'Reads PDF files' },
    body: '# PDF\n',
  });
  expect(created).toMatchObject({
    status: 201,
    body: { name: 'pdf', path: '.agents/skills/pdf/SKILL.md', hosts: ['agents'], forks: [] },
  });
  expect(created.body).not.toHaveProperty('created');

  const listed = await call('GET', '');
  expect(listed.status).toBe(200);
  expect(listed.body).toMatchObject({ etag: null, items: [{ name: 'pdf' }] });
  expect(listed.body.items).toHaveLength(1);
  expect(listed.body.items[0]).not.toHaveProperty('files');

  const read = await call('GET', '/pdf?includeContent=true');
  expect(read.body.files).toEqual([
    { path: 'SKILL.md', text: readFileSync(join(home, '.agents/skills/pdf/SKILL.md'), 'utf-8') },
  ]);
  expect(read.body.files[0].text).toContain('description: Reads PDF files');

  const patched = await call('PATCH', '/pdf', {
    listChanges: { tags: { add: ['documents', 'reading'] } },
  });
  expect(patched).toMatchObject({ status: 200, body: { name: 'pdf' } });
  expect(patched.body).toEqual((await call('GET', '/pdf')).body);
  expect(patched.body).not.toHaveProperty('files');
  const afterPatch = readFileSync(join(home, '.agents/skills/pdf/SKILL.md'), 'utf-8');
  expect(afterPatch).toContain('documents');
  expect(afterPatch).toContain('# PDF');
  expect((await call('PATCH', '/absent', { listChanges: { tags: { add: ['x'] } } })).status).toBe(
    404,
  );

  const deleted = await call('DELETE', '/pdf');
  expect(deleted).toMatchObject({
    status: 200,
    body: { existed: true, skill: { name: 'pdf' } },
  });
  expect(deleted.body).not.toHaveProperty('trashEntry');
  for (const { body } of [created, patched, deleted]) expect(body).not.toHaveProperty('warnings');
  expect(existsSync(join(home, '.agents/skills/pdf'))).toBe(false);
  expect((await call('DELETE', '/pdf')).body).toEqual({
    existed: false,
    skill: null,
  });
  expect((await call('GET', '/pdf')).status).toBe(404);
});

test('Global skill PUT replaces the whole manifest and leaves companion files alone', async () => {
  const { call, seed } = await device();
  const original = '---\nname: pdf\ndescription: Old\nlicense: MIT\n---\n# Old\n';
  const dir = seed('pdf', { 'SKILL.md': original, 'references/a.md': 'Keep me' });
  const read = () => readFileSync(join(dir, 'SKILL.md'), 'utf-8');
  const frontmatter = { description: 'New', tags: ['docs'] };

  expect((await call('PUT', '/pdf', { frontmatter })).status).toBe(400);
  expect(read()).toBe(original);
  expect((await call('PUT', '/pdf', { frontmatter, body: '' })).status).toBe(200);
  expect(parseFrontmatterRecord(read())).toEqual({ name: 'pdf', ...frontmatter });
  expect(read()).toMatch(/\n---\n$/);
  expect(readFileSync(join(dir, 'references/a.md'), 'utf-8')).toBe('Keep me');
});

test('Global skill PATCH edits properties, body and lists separately or together', async () => {
  const { call, seed } = await device();
  const dir = seed('pdf');
  const read = () => readFileSync(join(dir, 'SKILL.md'), 'utf-8');
  const patch = async (changes: unknown) => {
    const response = await call('PATCH', '/pdf', changes);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
  };

  await patch({ frontmatter: { license: 'MIT' } });
  expect(read()).toMatch(/\n---\n# pdf\n$/);
  await patch({ body: '' });
  expect(read()).toMatch(/\n---\n$/);
  expect(parseFrontmatterRecord(read())).toEqual({
    name: 'pdf',
    description: 'About pdf',
    license: 'MIT',
  });
  await patch({
    frontmatter: { description: 'New' },
    listChanges: { tags: { add: ['docs'] } },
    body: '# Updated\n',
  });
  expect(parseFrontmatterRecord(read())).toEqual({
    name: 'pdf',
    description: 'New',
    license: 'MIT',
    tags: ['docs'],
  });
  expect(read()).toMatch(/\n---\n# Updated\n$/);
  expect((await call('PATCH', '/absent', { body: 'Missing' })).status).toBe(404);
});

test.each([
  {},
  { frontmatter: { name: 'other' } },
  { frontmatter: { tags: ['one'] }, listChanges: { tags: { add: ['two'] } } },
  { frontmatter: { description: '<tag>' }, body: 'Invalid' },
  { body: 'Invalid\u0000' },
])('Global skill PATCH refuses %j without writing', async (changes) => {
  const { call, seed } = await device();
  const dir = seed('pdf');
  expect((await call('PATCH', '/pdf', changes)).status).toBe(400);
  expect(readFileSync(join(dir, 'SKILL.md'), 'utf-8')).toBe(skillMd('pdf', 'About pdf'));
});

test('a Global skill is renamed and duplicated', async () => {
  const { home, call, seed } = await device();
  seed('notes', { 'references/guide.md': 'Guide\n' });

  const renamed = await call('POST', '/notes/rename', { toName: 'journal' });
  expect(renamed.status).toBe(200);
  expect(renamed.body).toEqual((await call('GET', '/journal')).body);
  expect(existsSync(join(home, '.agents/skills/notes'))).toBe(false);
  expect(readFileSync(join(home, '.agents/skills/journal/SKILL.md'), 'utf-8')).toContain(
    'name: journal',
  );

  const copied = await call('POST', '/journal/duplicate', { toName: 'journal-two' });
  expect(copied).toMatchObject({
    status: 201,
    body: { name: 'journal-two', filePaths: ['references/guide.md'] },
  });
  expect(copied.body).toEqual((await call('GET', '/journal-two')).body);
  expect((await call('POST', '/journal/duplicate', { toName: 'journal-two' })).status).toBe(409);
  expect((await call('GET', '')).body.items.map((item: { name: string }) => item.name)).toEqual([
    'journal',
    'journal-two',
  ]);
});

test('a Global skill duplicate resent with the same idempotency key answers the original copy', async () => {
  const { call, seed } = await device();
  seed('notes', { 'references/guide.md': 'Guide\n' });
  const idempotencyKey = crypto.randomUUID();

  const first = await call('POST', '/notes/duplicate', { toName: 'notes-two', idempotencyKey });
  expect(first.status).toBe(201);
  expect(await call('POST', '/notes/duplicate', { toName: 'notes-two', idempotencyKey })).toEqual(
    first,
  );
  const otherRequest = await call('POST', '/notes/duplicate', {
    toName: 'notes-three',
    idempotencyKey,
  });
  expect(otherRequest).toMatchObject({ status: 409, body: { code: 'IDEMPOTENCY_KEY_REUSED' } });
  expect((await call('POST', '/notes/duplicate', { toName: 'notes-two' })).status).toBe(409);
});

test('a rename that moved the folder but cannot read its SKILL.md answers the renamed skill with the warning', async () => {
  const { home, call } = await device();
  const folder = join(home, '.claude/skills/alpha');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'manifest.md'), skillMd('alpha', 'Alpha'));
  symlinkSync('../alpha/manifest.md', join(folder, 'SKILL.md'));

  const renamed = await call('POST', '/alpha/rename', { toName: 'beta' });

  expect(renamed).toMatchObject({
    status: 200,
    body: {
      name: 'beta',
      path: '.claude/skills/beta/SKILL.md',
      warnings: [{ code: 'skill_frontmatter_not_updated' }],
    },
  });
  expect(existsSync(join(home, '.claude/skills/alpha'))).toBe(false);
});

test('an inline bundle is imported once, replaced on request, and a folder path is refused', async () => {
  const { home, call } = await device();
  const bundle = {
    source: 'upload:demo.zip',
    skill: 'demo',
    files: [
      { path: 'SKILL.md', text: skillMd('demo', 'A demo') },
      { path: 'references/a.md', text: 'A\n' },
    ],
  };

  const imported = await call('POST', '/import', bundle);
  expect(imported).toMatchObject({
    status: 201,
    body: { outcome: 'created', name: 'demo', filePaths: ['references/a.md'] },
  });
  expect(readFileSync(join(home, '.agents/skills/demo/references/a.md'), 'utf-8')).toBe('A\n');

  expect((await call('POST', '/import', bundle)).status).toBe(409);
  const replaced = await call('POST', '/import', {
    ...bundle,
    replace: true,
    files: [{ path: 'SKILL.md', text: skillMd('demo', 'A newer demo') }],
  });
  expect(replaced).toMatchObject({ status: 200, body: { outcome: 'replaced' } });
  const { outcome: _outcome, ...replacedSkill } = replaced.body;
  expect(replacedSkill).toEqual((await call('GET', '/demo')).body);
  expect(existsSync(join(home, '.agents/skills/demo/references/a.md'))).toBe(false);

  const fromFolder = await call('POST', '/import', { source: join(home, 'some/folder') });
  expect(fromFolder.status).toBe(400);
  expect(fromFolder.body.message).toContain('not a source');
});

test('a Global skill imported from a website is checked against it and updated from it only when it changed', async () => {
  let published = skillMd('writer', 'Writes', 'First\n');
  const { home, call, seed } = await device(undefined, async (input) =>
    String(input).endsWith('/index.json')
      ? Response.json({ skills: [{ name: 'writer', files: ['SKILL.md'] }] })
      : new Response(published),
  );
  const installed = () => readFileSync(join(home, '.agents/skills/writer/SKILL.md'), 'utf-8');

  const imported = await call('POST', '/import', {
    source: 'skills.fixture.example',
    skill: 'writer',
  });
  expect(imported).toMatchObject({ status: 201, body: { outcome: 'created' } });
  expect((await call('GET', '/writer/upstream')).body).toMatchObject({ updateAvailable: false });
  expect(await call('POST', '/writer/reimport', {})).toMatchObject({
    status: 200,
    body: { name: 'writer', updated: false, source: 'skills.fixture.example' },
  });

  published = skillMd('writer', 'Writes', 'Second\n');
  expect((await call('GET', '/writer/upstream')).body).toMatchObject({
    updateAvailable: true,
    localBody: 'First\n',
    upstreamBody: 'Second\n',
  });
  expect(installed()).toContain('First');
  expect(await call('POST', '/writer/reimport', {})).toMatchObject({
    status: 200,
    body: { name: 'writer', updated: true, source: 'skills.fixture.example' },
  });
  expect(installed()).toContain('Second');
  expect((await call('GET', '/writer/upstream')).body).toMatchObject({ updateAvailable: false });

  seed('notes');
  expect((await call('POST', '/notes/reimport', {})).status).toBe(400);
  expect((await call('POST', '/absent/reimport', {})).status).toBe(404);
});

test('an update whose new version cannot be recorded is still reported as made, with a warning', async () => {
  let published = skillMd('writer', 'Writes', 'First\n');
  let unreadableRecord: string | undefined;
  const { home, call } = await device(undefined, async (input) => {
    if (unreadableRecord !== undefined) writeFileSync(unreadableRecord, '{');
    return String(input).endsWith('/index.json')
      ? Response.json({ skills: [{ name: 'writer', files: ['SKILL.md'] }] })
      : new Response(published);
  });
  await call('POST', '/import', { source: 'skills.fixture.example', skill: 'writer' });
  published = skillMd('writer', 'Writes', 'Second\n');
  unreadableRecord = join(home, '.openknowledge/skills-lock.json');
  expect(existsSync(unreadableRecord)).toBe(true);

  const updated = await call('POST', '/writer/reimport', {});

  expect(updated).toMatchObject({
    status: 200,
    body: { updated: true, warnings: [{ code: 'skill_update_not_recorded' }] },
  });
  expect(readFileSync(join(home, '.agents/skills/writer/SKILL.md'), 'utf-8')).toContain('Second');
});

test('a file of a Global skill is read, saved against its etag, created only once, moved and deleted', async () => {
  const { home, call, seed } = await device();
  const dir = seed('notes', { 'references/guide.md': 'First\n' });
  const file = '/notes/files?path=references%2Fguide.md';

  const read = await call('GET', file);
  expect(read).toMatchObject({
    status: 200,
    body: { path: 'references/guide.md', text: 'First\n' },
  });
  const { etag } = read.body;
  expect(etag).toMatch(/^"sha256-[0-9a-f]{64}"$/);

  const saved = await call('PUT', file, { text: 'Second\n', ifMatch: etag });
  expect(saved).toEqual({ status: 200, body: (await call('GET', file)).body });
  expect(saved.body).toMatchObject({ path: 'references/guide.md', text: 'Second\n' });
  expect(saved.body.etag).not.toBe(etag);

  const stale = await call('PUT', file, { text: 'Third\n', ifMatch: etag });
  expect(stale.status).toBe(412);
  expect(stale.body).toMatchObject({
    code: 'PRECONDITION_FAILED',
    data: { etag: saved.body.etag },
  });
  expect(readFileSync(join(dir, 'references/guide.md'), 'utf-8')).toBe('Second\n');

  const taken = await call('PUT', file, { text: 'Fourth\n', ifNoneMatch: '*' });
  expect(taken.status).toBe(412);
  expect(taken.body.data).toMatchObject({ etag: saved.body.etag });
  const fresh = await call('PUT', '/notes/files?path=references%2Fnew.md', {
    text: 'New\n',
    ifNoneMatch: '*',
  });
  expect(fresh).toEqual({
    status: 201,
    body: (await call('GET', '/notes/files?path=references%2Fnew.md')).body,
  });
  expect(fresh.body).toMatchObject({ path: 'references/new.md', text: 'New\n' });
  expect((await call('PUT', file, { text: 'x', ifMatch: etag, ifNoneMatch: '*' })).status).toBe(
    400,
  );

  const manifest = await call('GET', '/notes/files?path=SKILL.md');
  expect(manifest.body.text).toBe(skillMd('notes', 'About notes'));

  const moved = await call('POST', '/notes/files/move', {
    from: 'references/new.md',
    to: 'references/renamed.md',
  });
  expect(moved).toEqual({
    status: 200,
    body: { path: 'references/renamed.md', text: 'New\n', etag: fresh.body.etag },
  });
  expect(readFileSync(join(dir, 'references/renamed.md'), 'utf-8')).toBe('New\n');

  const onto = await call('POST', '/notes/files/move', {
    from: 'references/renamed.md',
    to: 'references/guide.md',
  });
  expect(onto.status).toBe(409);
  expect(onto.body).toMatchObject({ code: 'DOCUMENT_ALREADY_EXISTS' });
  expect(readFileSync(join(dir, 'references/guide.md'), 'utf-8')).toBe('Second\n');
  expect(
    (await call('POST', '/notes/files/move', { from: 'references/gone.md', to: 'references/x.md' }))
      .status,
  ).toBe(404);

  mkdirSync(join(dir, 'references/folder'));
  const folder = await call('POST', '/notes/files/move', {
    from: 'references/folder',
    to: 'references/elsewhere',
  });
  expect(folder.status).toBe(404);
  expect([
    existsSync(join(dir, 'references/folder')),
    existsSync(join(dir, 'references/elsewhere')),
  ]).toEqual([true, false]);

  expect((await call('DELETE', '/notes/files?path=references%2Frenamed.md')).body).toEqual({
    path: 'references/renamed.md',
    existed: true,
  });
  expect((await call('DELETE', '/notes/files?path=references%2Frenamed.md')).body).toEqual({
    path: 'references/renamed.md',
    existed: false,
  });
  expect((await call('GET', '/notes/files?path=references%2Frenamed.md')).status).toBe(404);
  expect((await call('GET', '/notes/files?path=..%2F..%2Fsecret')).status).toBe(400);
  expect(existsSync(join(home, 'secret'))).toBe(false);
});

test('different copies of one name are one skill with a fork until a winner is chosen', async () => {
  const { home, call, seed } = await device();
  seed('shared');
  mkdirSync(join(home, '.claude'), { recursive: true });
  const claude = seed('shared', { 'SKILL.md': skillMd('shared', 'The Claude copy') }, '.claude');

  const listed = await call('GET', '');
  expect(listed.body.items).toHaveLength(1);
  expect(listed.body.items[0]).toMatchObject({
    name: 'shared',
    path: '.agents/skills/shared/SKILL.md',
    forks: [{ host: 'claude', path: '.claude/skills/shared/SKILL.md' }],
  });
  expect((await call('POST', '/shared/resolve-fork', { keep: 'codex' })).status).toBe(400);

  const resolved = await call('POST', '/shared/resolve-fork', { keep: 'claude' });
  expect(resolved.status).toBe(200);
  expect(resolved.body).toMatchObject({ name: 'shared', forks: [] });
  expect(resolved.body).not.toHaveProperty('trashEntries');
  expect(readFileSync(join(home, '.agents/skills/shared/SKILL.md'), 'utf-8')).toContain(
    'The Claude copy',
  );
  expect(readFileSync(join(claude, 'SKILL.md'), 'utf-8')).toContain('The Claude copy');
  expect(await call('POST', '/shared/resolve-fork', { keep: 'agents' })).toMatchObject({
    status: 409,
    body: { code: 'NOT_FORKED' },
  });
});

test('choosing a winner settles every copy, including two losing copies that match each other', async () => {
  const { home, call, seed } = await device();
  seed('shared');
  const losing = { 'SKILL.md': skillMd('shared', 'The other copy') };
  const claude = seed('shared', losing, '.claude');
  const codex = seed('shared', losing, '.codex');

  const resolved = await call('POST', '/shared/resolve-fork', { keep: 'agents' });

  expect(resolved.status).toBe(200);
  expect(resolved.body).toMatchObject({ name: 'shared', forks: [] });
  for (const dir of [join(home, '.agents/skills/shared'), claude, codex])
    expect(readFileSync(join(dir, 'SKILL.md'), 'utf-8')).toContain('About shared');
});

test('choosing a winner deletes nothing when ~/.agents/skills is a link', async () => {
  const { home, call, seed } = await device();
  const claude = seed('shared', { 'SKILL.md': skillMd('shared', 'Claude') }, '.claude');
  const codex = seed('shared', { 'SKILL.md': skillMd('shared', 'Codex') }, '.codex');
  mkdirSync(join(home, 'elsewhere'));
  await rm(join(home, '.agents/skills'), { recursive: true, force: true });
  mkdirSync(join(home, '.agents'), { recursive: true });
  symlinkSync(join(home, 'elsewhere'), join(home, '.agents/skills'));

  const refused = await call('POST', '/shared/resolve-fork', { keep: 'claude' });

  expect(refused.status).toBe(409);
  expect(refused.body.message).toContain('~/.agents/skills is a link');
  for (const dir of [claude, codex]) expect(existsSync(join(dir, 'SKILL.md'))).toBe(true);
});

test.skipIf(chmodIgnored)(
  'choosing a winner that fails partway names the copies already deleted',
  async () => {
    const { home, call, seed } = await device();
    seed('shared');
    const claude = seed('shared', { 'SKILL.md': skillMd('shared', 'Claude') }, '.claude');
    const codex = seed('shared', { 'SKILL.md': skillMd('shared', 'Codex') }, '.codex');
    holdReadOnly(join(home, '.claude/skills'));

    const refused = await call('POST', '/shared/resolve-fork', { keep: 'agents' });

    expect(refused).toMatchObject({
      status: 503,
      body: { code: 'STORAGE_ERROR', data: { committed: true } },
    });
    expect(existsSync(codex)).toBe(false);
    expect(existsSync(join(claude, 'SKILL.md'))).toBe(true);
    expect(refused.body.message).toContain('already deleted: codex.');
  },
);

test.skipIf(process.platform !== 'darwin' || chmodIgnored)(
  'choosing a winner whose losing copy is removed but not cleaned up says the copy was deleted',
  async () => {
    const { home, call, seed } = await device();
    seed('shared');
    const claude = seed('shared', { 'SKILL.md': skillMd('shared', 'Claude') }, '.claude');
    const pinned = join(claude, 'SKILL.md');
    execFileSync('/usr/bin/chflags', ['uchg', pinned], { env: {} });
    cleanups.push(async () =>
      execFileSync('/usr/bin/chflags', ['-R', '-P', 'nouchg', home], { env: {} }),
    );

    const refused = await call('POST', '/shared/resolve-fork', { keep: 'agents' });

    expect(refused).toMatchObject({ status: 503, body: { data: { committed: true } } });
    expect(refused.body.message).toContain('already deleted: claude.');
    expect(existsSync(claude)).toBe(false);
  },
);

test('a skill whose SKILL.md links outside the home folder is never written through the link', async () => {
  const { home, call, seed } = await device();
  const outside = await mkdtemp(join(tmpdir(), 'ok-device-skills-outside-'));
  cleanups.push(() => rm(outside, { recursive: true, force: true }));
  const target = join(outside, 'SKILL.md');
  writeFileSync(target, skillMd('notes', 'Outside'));
  const dir = seed('notes');
  await rm(join(dir, 'SKILL.md'));
  symlinkSync(target, join(dir, 'SKILL.md'));

  const saved = await call('PUT', '/notes/files?path=SKILL.md', { text: 'overwritten' });
  const updated = await call('PUT', '/notes', { frontmatter: { description: 'New' }, body: 'x' });

  expect(saved.status).toBeGreaterThanOrEqual(400);
  expect(updated.status).toBeGreaterThanOrEqual(400);
  expect(readFileSync(target, 'utf-8')).toBe(skillMd('notes', 'Outside'));
  expect(existsSync(join(home, '.agents/skills/notes'))).toBe(true);
});

test.skipIf(chmodIgnored)(
  'a move to ~/.agents/skills that fails says what happened and where the skill is',
  async () => {
    const { home, call, seed } = await device();
    mkdirSync(join(home, '.claude'), { recursive: true });
    seed('notes', {}, '.claude');
    const agents = join(home, '.agents/skills');
    mkdirSync(agents, { recursive: true });
    holdReadOnly(agents);

    const moved = await call('POST', '/notes/move-to-agents');

    expect(moved.status).toBe(503);
    expect(moved.body.message).toContain(
      `Couldn't move "notes" to ~/.agents/skills, so it was left where it was.`,
    );
    expect(existsSync(join(home, '.claude/skills/notes/SKILL.md'))).toBe(true);
  },
);

function seedPluginSkill(home: string, files: Readonly<Record<string, string>> = {}): string {
  const installPath = join(home, '.claude/plugins/cache/team/eng/1.0.0');
  const dir = join(installPath, 'skills/review');
  for (const [path, text] of Object.entries({
    'SKILL.md': skillMd('review', 'Reviews code'),
    ...files,
  })) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  mkdirSync(join(installPath, '.claude-plugin'), { recursive: true });
  writeFileSync(
    join(installPath, '.claude-plugin/plugin.json'),
    JSON.stringify({ name: 'eng', version: '1.0.0' }),
  );
  writeFileSync(
    join(home, '.claude/plugins/installed_plugins.json'),
    JSON.stringify({
      version: 2,
      plugins: { 'eng@team': [{ scope: 'user', installPath, version: '1.0.0' }] },
    }),
  );
  return dir;
}

const fileOf = (skillPath: string, path: string) =>
  `/detected/files?${new URLSearchParams({ skillPath, path })}`;

test('detected lists the user-level skills of agent plugins that are not Global skills', async () => {
  const { home, call, seed } = await device();
  seed('notes');
  seedPluginSkill(home);

  const detected = await call('GET', '/detected');

  expect(detected.status).toBe(200);
  expect(detected.body.items).toEqual([
    expect.objectContaining({
      name: 'review',
      description: 'Reviews code',
      outsideBrain: true,
      filePaths: [],
      plugin: expect.objectContaining({ name: 'eng', marketplace: 'team' }),
    }),
  ]);
});

test('a file of a detected skill is read by the path and file name the detected list gives', async () => {
  const { home, call } = await device();
  const dir = seedPluginSkill(home, { 'references/guide.md': 'Guide\n' });

  const [item] = (await call('GET', '/detected')).body.items;
  expect(item).toMatchObject({ path: dir, filePaths: ['references/guide.md'] });

  const manifest = await call('GET', fileOf(item.path, 'SKILL.md'));
  expect(manifest).toMatchObject({
    status: 200,
    body: { path: 'SKILL.md', text: skillMd('review', 'Reviews code') },
  });
  expect(manifest.body.etag).toMatch(/^"sha256-[0-9a-f]{64}"$/);
  expect((await call('GET', fileOf(item.path, 'references/guide.md'))).body).toMatchObject({
    path: 'references/guide.md',
    text: 'Guide\n',
  });
});

test('the detected file read answers only what the detected list names', async () => {
  const { home, call, seed } = await device();
  const notes = seed('notes');
  const dir = seedPluginSkill(home, { 'references/guide.md': 'Guide\n' });
  const secret = join(home, '.ssh/id_rsa');
  mkdirSync(join(home, '.ssh'));
  writeFileSync(secret, 'PRIVATE KEY\n');
  symlinkSync(secret, join(dir, 'references/leak.md'));
  symlinkSync(join(home, '.ssh'), join(dir, 'scripts'));

  const [item] = (await call('GET', '/detected')).body.items;
  expect(item.filePaths).toEqual(['scripts/id_rsa', 'references/guide.md']);

  const refused = {
    'a path that climbs out of the skill folder': fileOf(dir, relative(dir, secret)),
    'an absolute path': fileOf(dir, secret),
    'a real folder that is not a detected skill': fileOf(join(home, '.ssh'), 'id_rsa'),
    'a Global skill, which is not detected': fileOf(notes, 'SKILL.md'),
    'a link inside the skill to a file outside it': fileOf(dir, 'references/leak.md'),
    'a listed file reached through a linked folder that leaves the skill': fileOf(
      dir,
      'scripts/id_rsa',
    ),
    'a file the skill does not list': fileOf(dir, 'references/absent.md'),
  };
  for (const [what, path] of Object.entries(refused)) {
    const answer = await call('GET', path);
    expect([what, answer.status]).toEqual([what, 404]);
    expect(JSON.stringify(answer.body)).not.toContain('PRIVATE KEY');
  }

  for (const query of ['', '?path=SKILL.md', `?skillPath=${encodeURIComponent(dir)}`, '?path='])
    expect([query, (await call('GET', `/detected/files${query}`)).status]).toEqual([query, 400]);
  for (const method of ['PUT', 'DELETE'])
    expect((await call(method, fileOf(dir, 'SKILL.md'), { text: 'x' })).status).not.toBe(200);
  expect(readFileSync(join(dir, 'SKILL.md'), 'utf-8')).toBe(skillMd('review', 'Reviews code'));
});

test('the other copy of a forked Global skill is read by the path the list gives its fork', async () => {
  const { home, call, seed } = await device();
  seed('shared');
  mkdirSync(join(home, '.codex'), { recursive: true });
  seed(
    'shared',
    { 'SKILL.md': skillMd('shared', 'The Codex copy'), 'references/guide.md': 'Codex guide\n' },
    '.codex',
  );

  const [skill] = (await call('GET', '')).body.items;
  const [fork] = skill.forks;
  expect(fork).toMatchObject({ host: 'codex', path: '.codex/skills/shared/SKILL.md' });

  const kept = await call('GET', '/shared/files?path=SKILL.md');
  const other = await call('GET', fileOf(fork.path, 'SKILL.md'));
  expect(kept.body.text).toBe(skillMd('shared', 'About shared'));
  expect(other).toMatchObject({
    status: 200,
    body: { path: 'SKILL.md', text: skillMd('shared', 'The Codex copy') },
  });
  expect((await call('GET', fileOf(fork.path, 'references/guide.md'))).body.text).toBe(
    'Codex guide\n',
  );

  expect((await call('GET', fileOf(skill.path, 'SKILL.md'))).status).toBe(404);
  expect(
    (await call('GET', fileOf(fork.path, '../../../.agents/skills/shared/SKILL.md'))).status,
  ).toBe(404);
  expect((await call('POST', '/shared/resolve-fork', { keep: 'agents' })).status).toBe(200);
  expect((await call('GET', fileOf(fork.path, 'SKILL.md'))).status).toBe(404);
});

test('a Global skill cannot be created as, imported as, duplicated to or renamed to detected', async () => {
  const { home, call, seed } = await device();
  seed('notes');

  const refusals = [
    await call('PUT', '/detected', { frontmatter: { description: 'Taken' }, body: '# Taken\n' }),
    await call('POST', '/import', {
      source: 'upload:detected.zip',
      skill: 'detected',
      files: [{ path: 'SKILL.md', text: skillMd('detected', 'Taken') }],
    }),
    await call('POST', '/notes/duplicate', { toName: 'detected' }),
    await call('POST', '/notes/rename', { toName: 'detected' }),
  ];

  for (const refused of refusals) {
    expect(refused.status).toBe(400);
    expect(refused.body.message).toContain('cannot be named "detected"');
  }
  expect(existsSync(join(home, '.agents/skills/detected'))).toBe(false);
  expect(existsSync(join(home, '.agents/skills/notes/SKILL.md'))).toBe(true);
});

type BrainSkillCall = (input: never, ...rest: never[]) => Promise<unknown>;
type BrainSkillFaults = Partial<
  Record<'delete' | 'get' | 'import', (real: () => Promise<unknown>) => Promise<unknown>>
>;

async function thisMacBrain(faults: BrainSkillFaults = {}) {
  const root = await mkdtemp(join(tmpdir(), 'ok-device-skills-brain-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  vi.stubEnv('HOME', root);
  vi.stubEnv('USERPROFILE', root);
  const stateRoot = join(root, 'state');
  const brain = await createLocalFolderBrain('notes', {
    stateRoot,
    channel: 'stable',
    files: {},
  });
  const host = await startFolderBrainHost(brain, { stateRoot, skillsHome: root });
  cleanups.push(() => host.close());
  const brainId = brain.projectId;
  const real = createDeviceSkillsBrains({
    localBrain: async (id) => (id === brainId ? brain : undefined),
    startFolder: async () => host.url,
  });
  const brainCall = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${host.url}/v1/brains/local/skills${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        'openknowledge-connection-type': 'desktop',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: text === '' ? undefined : JSON.parse(text) };
  };
  const reach = async (id: string): Promise<DeviceSkillsBrain> => {
    const reached = await real(id);
    if (reached.kind !== 'brain') return reached;
    const { skills } = reached.api.brains;
    const faulty = new Proxy(skills, {
      get: (from, name) => {
        const fault = faults[name as keyof BrainSkillFaults];
        const real = Reflect.get(from, name) as BrainSkillCall;
        return fault === undefined
          ? real
          : (...args: [never, ...never[]]) => fault(() => real(...args));
      },
    });
    const brains = new Proxy(reached.api.brains, {
      get: (from, name) => (name === 'skills' ? faulty : Reflect.get(from, name)),
    });
    return { ...reached, api: { brains } as unknown as typeof reached.api };
  };
  return { brainId, brainCall, reach, folder: brain.contentRoot };
}

test('a skill moves from Global into a brain on this computer and back, in one call each way', async () => {
  const brain = await thisMacBrain();
  const { home, call, seed } = await device(brain.reach);
  seed('pdf', { 'references/guide.md': 'Guide\n' });

  for (const input of [
    { fromScope: 'global', toScope: 'brain' },
    { brainId: brain.brainId, fromScope: 'global', toScope: 'global' },
  ]) {
    expect(await call('POST', '/pdf/move-scope', input)).toMatchObject({ status: 400 });
  }

  const toBrain = await call('POST', '/pdf/move-scope', {
    brainId: brain.brainId,
    fromScope: 'global',
    toScope: 'brain',
    toName: null,
  });
  expect(toBrain).toMatchObject({
    status: 200,
    body: {
      name: 'pdf',
      path: '.agents/skills/pdf/SKILL.md',
      filePaths: ['references/guide.md'],
    },
  });
  expect(toBrain.body).not.toHaveProperty('warnings');
  expect(existsSync(join(home, '.agents/skills/pdf'))).toBe(false);
  expect((await brain.brainCall('GET', '/pdf')).status).toBe(200);
  expect((await call('GET', '/pdf')).status).toBe(404);

  const back = await call('POST', '/pdf/move-scope', {
    brainId: brain.brainId,
    fromScope: 'brain',
    toScope: 'global',
    toName: 'pdf-reader',
  });
  expect(back).toMatchObject({
    status: 200,
    body: { name: 'pdf-reader', path: '.agents/skills/pdf-reader/SKILL.md' },
  });
  expect(readFileSync(join(home, '.agents/skills/pdf-reader/SKILL.md'), 'utf-8')).toContain(
    'name: pdf-reader',
  );
  expect(readFileSync(join(home, '.agents/skills/pdf-reader/references/guide.md'), 'utf-8')).toBe(
    'Guide\n',
  );
  expect((await brain.brainCall('GET', '/pdf')).status).toBe(404);
}, 60_000);

test('a move that cannot remove the source removes its copy and leaves the source in place', async () => {
  const brain = await thisMacBrain({
    delete: async () => {
      throw new Error('the brain refused the delete');
    },
  });
  const { home, call, seed } = await device(brain.reach);
  expect(
    (
      await brain.brainCall('PUT', '/pdf', {
        frontmatter: { description: 'Reads PDF files' },
        body: '# PDF\n',
      })
    ).status,
  ).toBe(201);

  const refused = await call('POST', '/pdf/move-scope', {
    brainId: brain.brainId,
    fromScope: 'brain',
    toScope: 'global',
  });

  expect(refused).toMatchObject({
    status: 409,
    body: {
      code: 'DEVICE_SKILL_MOVE_REFUSED',
      data: { moveRefusal: 'source_not_removed', copyRemoved: true },
    },
  });
  expect(existsSync(join(home, '.agents/skills/pdf'))).toBe(false);
  expect((await brain.brainCall('GET', '/pdf')).status).toBe(200);

  seed('taken');
  expect(
    (
      await brain.brainCall('PUT', '/taken', {
        frontmatter: { description: 'In the brain' },
        body: '# Taken\n',
      })
    ).status,
  ).toBe(201);
  const occupied = await call('POST', '/taken/move-scope', {
    brainId: brain.brainId,
    fromScope: 'brain',
    toScope: 'global',
  });
  expect(occupied).toMatchObject({ status: 409, body: { code: 'DOCUMENT_ALREADY_EXISTS' } });
  expect(readFileSync(join(home, '.agents/skills/taken/SKILL.md'), 'utf-8')).toContain(
    'About taken',
  );
  expect(
    await call('POST', '/pdf/move-scope', {
      brainId: '00000000-0000-4000-8000-000000000000',
      fromScope: 'brain',
      toScope: 'global',
    }),
  ).toMatchObject({ status: 404 });
  expect(
    await call('POST', '/pdf/move-scope', {
      brainId: brain.brainId,
      fromScope: 'brain',
      toScope: 'global',
      toName: 'detected',
    }),
  ).toMatchObject({ status: 400, body: { code: 'BAD_REQUEST' } });
  expect(existsSync(join(home, '.agents/skills/detected'))).toBe(false);
}, 60_000);

const LOGO = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0x0a]);
const MOVE_LIMIT = 60_000;
const unanswered = new Error('the connection closed before the answer');
const globalToBrain = (brainId: string) => ({
  brainId,
  fromScope: 'global',
  toScope: 'brain',
});
const brainToGlobal = (brainId: string) => ({
  brainId,
  fromScope: 'brain',
  toScope: 'global',
});
const inBrain = { frontmatter: { description: 'Reads PDF files' }, body: '# PDF\n' };

async function cloudRefusal(
  code: string,
  status: number,
  message: string,
  data: unknown,
  headers: Readonly<Record<string, string>> = {},
) {
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://cloud.example.test',
    validation: 'except-outputs',
    fetch: async () => Response.json({ defined: true, code, message, data }, { status, headers }),
  });
  return api.brains.skills
    .get({ brainId: '11111111-1111-4111-8111-111111111111', name: 'pdf' })
    .then(
      () => {
        throw new Error('the stub brain answered');
      },
      (error: unknown) => error,
    );
}

test.each([
  { refusal: 'history the brain cannot read', code: 'HISTORY_UNAVAILABLE', status: 503, data: {} },
  { refusal: 'an unreadable version', code: 'VERSION_UNREADABLE', status: 410, data: {} },
  {
    refusal: 'a file the brain could not read',
    code: 'SERVICE_UNAVAILABLE',
    status: 503,
    data: { type: 'urn:openknowledge:error:read-failed' },
  },
  {
    refusal: 'a read-only workspace',
    code: 'WORKSPACE_READ_ONLY',
    status: 409,
    data: { reasons: ['workspace_read_only'] },
  },
  {
    refusal: 'the role',
    code: 'INSUFFICIENT_ROLE',
    status: 403,
    data: { reasons: ['insufficient_role'] },
  },
])(
  'a copy the brain refuses for $refusal is refused with its message, not as a name taken',
  async ({ code, status, data }) => {
    const message = `Refused for ${code}.`;
    const refusal = await cloudRefusal(code, status, message, data);
    const brain = await thisMacBrain({
      import: async () => {
        throw refusal;
      },
    });
    const { home, call, seed } = await device(brain.reach);
    seed('pdf');

    const refused = await call('POST', '/pdf/move-scope', globalToBrain(brain.brainId));

    expect(refused).toMatchObject({ status: 400, body: { code: 'BAD_REQUEST', message } });
    expect(readFileSync(join(home, '.agents/skills/pdf/SKILL.md'), 'utf-8')).toContain('About pdf');
    expect((await brain.brainCall('GET', '/pdf')).status).toBe(404);
  },
  MOVE_LIMIT,
);

test.each([
  {
    refusal: 'a busy brain',
    code: 'BRAIN_BUSY',
    status: 429,
    data: {},
    headers: { 'retry-after': '7' },
    retryAfter: '7',
    answered: {},
    gatesReads: false,
  },
  {
    refusal: 'a brain still being moved to the cloud',
    code: 'BRAIN_IMPORTING',
    status: 503,
    data: {},
    headers: { 'retry-after': '30' },
    retryAfter: '30',
    answered: { committed: false },
    gatesReads: true,
  },
  {
    refusal: 'a full brain',
    code: 'STORAGE_FULL',
    status: 507,
    data: {},
    headers: {},
    retryAfter: undefined,
    answered: { committed: false },
    gatesReads: false,
  },
  {
    refusal: 'a skill file over the size limit',
    code: 'PAYLOAD_TOO_LARGE',
    status: 413,
    data: { committed: false, type: 'urn:openknowledge:error:document-too-large' },
    headers: {},
    retryAfter: undefined,
    answered: { committed: false, type: 'urn:openknowledge:error:document-too-large' },
    gatesReads: false,
  },
])(
  'a copy the brain refuses for $refusal answers the brain’s own refusal and keeps the Global skill',
  async ({ code, status, data, headers, retryAfter, answered, gatesReads }) => {
    const message = `Refused for ${code}.`;
    const refusal = await cloudRefusal(code, status, message, data, headers);
    const refuse = async () => {
      throw refusal;
    };
    const brain = await thisMacBrain(
      gatesReads ? { import: refuse, get: refuse } : { import: refuse },
    );
    const { home, call, seed } = await device(brain.reach);
    seed('pdf');

    const refused = await call('POST', '/pdf/move-scope', globalToBrain(brain.brainId));

    expect(refused).toMatchObject({ status, body: { code, message, data: answered }, retryAfter });
    expect(readFileSync(join(home, '.agents/skills/pdf/SKILL.md'), 'utf-8')).toContain('About pdf');
    expect((await brain.brainCall('GET', '/pdf')).status).toBe(404);
  },
  MOVE_LIMIT,
);

test(
  'a full brain that answers after keeping the copy reports the copy it left behind',
  async () => {
    const refusal = await cloudRefusal('STORAGE_FULL', 507, 'The brain is full.', {});
    const brain = await thisMacBrain({
      import: async (real) => {
        await real();
        throw refusal;
      },
    });
    const { home, call, seed } = await device(brain.reach);
    seed('pdf');

    const refused = await call('POST', '/pdf/move-scope', globalToBrain(brain.brainId));

    expect(refused).toMatchObject({
      status: 409,
      body: { code: 'DEVICE_SKILL_MOVE_REFUSED', data: { copyRemoved: false } },
    });
    expect(readFileSync(join(home, '.agents/skills/pdf/SKILL.md'), 'utf-8')).toContain('About pdf');
  },
  MOVE_LIMIT,
);

test(
  'a file that is not text keeps its bytes through a move into a brain and back',
  async () => {
    const brain = await thisMacBrain();
    const { home, call, seed } = await device(brain.reach);
    writeFileSync(join(seed('pdf', { 'assets/a.md': 'A\n' }), 'assets/logo.png'), LOGO);

    expect(await call('POST', '/pdf/move-scope', globalToBrain(brain.brainId))).toMatchObject({
      status: 200,
    });
    expect(existsSync(join(home, '.agents/skills/pdf'))).toBe(false);
    expect(await call('POST', '/pdf/move-scope', brainToGlobal(brain.brainId))).toMatchObject({
      status: 200,
    });

    expect(readFileSync(join(home, '.agents/skills/pdf/assets/logo.png'))).toEqual(LOGO);
  },
  MOVE_LIMIT,
);

test(
  'a move whose source was removed although the answer was lost keeps the new copy',
  async () => {
    const brain = await thisMacBrain({
      delete: async (real) => {
        await real();
        throw unanswered;
      },
    });
    const { home, call } = await device(brain.reach);
    await brain.brainCall('PUT', '/pdf', inBrain);

    const refused = await call('POST', '/pdf/move-scope', brainToGlobal(brain.brainId));

    expect(refused).toMatchObject({
      status: 409,
      body: {
        code: 'DEVICE_SKILL_MOVE_REFUSED',
        data: { moveRefusal: 'source_not_removed', copyRemoved: false },
      },
    });
    expect(readFileSync(join(home, '.agents/skills/pdf/SKILL.md'), 'utf-8')).toContain('# PDF');
    expect((await brain.brainCall('GET', '/pdf')).status).toBe(404);
  },
  MOVE_LIMIT,
);

test(
  'a move that cannot tell whether the source is still there keeps the new copy',
  async () => {
    let lost = false;
    const brain = await thisMacBrain({
      delete: async (real) => {
        await real();
        lost = true;
        throw unanswered;
      },
      get: async (real) => {
        if (lost) throw unanswered;
        return real();
      },
    });
    const { home, call } = await device(brain.reach);
    await brain.brainCall('PUT', '/pdf', inBrain);

    const refused = await call('POST', '/pdf/move-scope', brainToGlobal(brain.brainId));

    expect(refused).toMatchObject({
      status: 409,
      body: {
        code: 'DEVICE_SKILL_MOVE_REFUSED',
        data: { moveRefusal: 'source_not_removed', copyRemoved: false },
      },
    });
    expect(readFileSync(join(home, '.agents/skills/pdf/SKILL.md'), 'utf-8')).toContain('# PDF');
  },
  MOVE_LIMIT,
);

test(
  'a copy made although the answer was lost is left in place',
  async () => {
    const brain = await thisMacBrain({
      import: async (real) => {
        await real();
        throw unanswered;
      },
    });
    const { home, call, seed } = await device(brain.reach);
    seed('pdf');

    const refused = await call('POST', '/pdf/move-scope', globalToBrain(brain.brainId));

    expect(refused).toMatchObject({
      status: 409,
      body: {
        code: 'DEVICE_SKILL_MOVE_REFUSED',
        data: { moveRefusal: 'brain_unreachable', copyRemoved: false },
      },
    });
    expect(existsSync(join(home, '.agents/skills/pdf/SKILL.md'))).toBe(true);
    expect((await brain.brainCall('GET', '/pdf')).status).toBe(200);
  },
  MOVE_LIMIT,
);

test(
  'a move that fails before it writes leaves a matching skill that was already in the brain',
  async () => {
    let failNext = false;
    const brain = await thisMacBrain({
      get: async (real) => {
        if (!failNext) return real();
        failNext = false;
        throw unanswered;
      },
    });
    const { call, seed } = await device(brain.reach);
    seed('pdf');
    expect((await call('POST', '/pdf/move-scope', globalToBrain(brain.brainId))).status).toBe(200);
    seed('pdf');
    failNext = true;

    const refused = await call('POST', '/pdf/move-scope', globalToBrain(brain.brainId));

    expect(refused).toMatchObject({
      status: 409,
      body: { code: 'DEVICE_SKILL_MOVE_REFUSED', data: { copyRemoved: false } },
    });
    expect(failNext).toBe(false);
    expect((await brain.brainCall('GET', '/pdf')).status).toBe(200);
  },
  MOVE_LIMIT,
);

test.each([
  {
    source: 'there, check fails',
    vanishes: false,
    unread: true,
    moveRefusal: 'brain_unreachable',
    left: 404,
  },
  {
    source: 'gone, check fails',
    vanishes: true,
    unread: true,
    moveRefusal: 'brain_unreachable',
    left: 200,
  },
  {
    source: 'gone, check answers',
    vanishes: true,
    unread: false,
    moveRefusal: 'copy_mismatch',
    left: 200,
  },
])(
  'a copy that cannot be confirmed is removed only while its source is there: source $source',
  async ({ vanishes, unread, moveRefusal, left }) => {
    const mac: { home?: string } = {};
    let failNext = false;
    const brain = await thisMacBrain({
      import: async (real) => {
        const made = await real();
        if (vanishes)
          await rm(join(mac.home ?? '', '.agents/skills/pdf'), { recursive: true, force: true });
        failNext = unread;
        return made;
      },
      get: async (real) => {
        if (!failNext) return real();
        failNext = false;
        throw unanswered;
      },
    });
    const { home, call, seed } = await device(brain.reach);
    mac.home = home;
    seed('pdf');

    const refused = await call('POST', '/pdf/move-scope', globalToBrain(brain.brainId));

    expect(refused).toMatchObject({
      status: 409,
      body: { code: 'DEVICE_SKILL_MOVE_REFUSED', data: { moveRefusal, copyRemoved: left === 404 } },
    });
    expect((await brain.brainCall('GET', '/pdf')).status).toBe(left);
  },
  MOVE_LIMIT,
);

test(
  'a copy that does not match its source is removed and the source stays',
  async () => {
    const home: { path?: string } = {};
    const brain = await thisMacBrain({
      import: async (real) => {
        const made = await real();
        writeFileSync(
          join(home.path ?? '', '.agents/skills/pdf/SKILL.md'),
          skillMd('pdf', 'Edited during the move'),
        );
        return made;
      },
    });
    const mac = await device(brain.reach);
    home.path = mac.home;
    mac.seed('pdf');

    const refused = await mac.call('POST', '/pdf/move-scope', globalToBrain(brain.brainId));

    expect(refused).toMatchObject({
      status: 409,
      body: {
        code: 'DEVICE_SKILL_MOVE_REFUSED',
        data: { moveRefusal: 'copy_mismatch', copyRemoved: true },
      },
    });
    expect(readFileSync(join(mac.home, '.agents/skills/pdf/SKILL.md'), 'utf-8')).toContain(
      'Edited during the move',
    );
    expect((await brain.brainCall('GET', '/pdf')).status).toBe(404);
  },
  MOVE_LIMIT,
);

test('an account token that cannot be read is not reported as signed out', async () => {
  const failed = vi.fn();
  const brainOf = (token: () => Promise<string | undefined>) =>
    createDeviceSkillsBrains({
      localBrain: async () => undefined,
      startFolder: async () => '',
      failed,
      cloud: { origin: 'http://127.0.0.1:9', token },
    })('00000000-0000-4000-8000-000000000000');

  expect(await brainOf(async () => undefined)).toEqual({ kind: 'signed_out' });
  expect(failed).not.toHaveBeenCalled();
  expect(
    await brainOf(async () => {
      throw unanswered;
    }),
  ).toEqual({ kind: 'brain_unreachable' });
  expect(failed).toHaveBeenCalledExactlyOnceWith(unanswered);
});
