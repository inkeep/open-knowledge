import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { createFolderSkillAssetWriter, type FolderSkillAssetsOptions } from './skill-assets.ts';

const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const OLD = 'echo old\n';
const NEW = 'echo new\n';

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

async function folder(overrides: (root: string) => Partial<FolderSkillAssetsOptions> = () => ({})) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-skill-assets-')));
  roots.push(root);
  const contentDir = join(root, 'content');
  const uploadStagingDir = join(root, 'staging');
  await mkdir(join(contentDir, 'skills', 'tool'), { recursive: true });
  await writeFile(join(contentDir, 'skills', 'tool', 'SKILL.md'), '---\nname: tool\n---\n');
  await mkdir(join(root, 'outside'));
  await symlink(join(root, 'outside'), join(contentDir, 'skills', 'tool', 'linked'));
  const write = createFolderSkillAssetWriter({
    contentDir,
    brainDir: root,
    uploadStagingDir,
    assertContentPath: () => undefined,
    isSkillFolderFile: (path) => path.startsWith('skills/tool/'),
    hold: async () => () => undefined,
    storedSha256: () => undefined,
    settleProjection: async () => true,
    ...overrides(root),
  });
  const attempt = (path: string, text = 'echo\n', authorized = () => true) =>
    write({
      path,
      bytes: new TextEncoder().encode(text),
      principalId: 'test',
      attribution: { actor: 'test', session: 'skill-assets', onBehalfOf: null },
      authorized,
    }).then(
      () => 'written',
      (error: unknown) => ({
        status: (error as { problem?: { status?: number } }).problem?.status,
        message: error instanceof Error ? error.message : String(error),
      }),
    );
  const script = join(contentDir, 'skills', 'tool', 'run.sh');
  const aside = async () =>
    (
      await readdir(join(root, '.openknowledge', 'local', 'skill-files-replaced')).catch(() => [])
    ).filter((name) => name.startsWith('skill-file-'));
  return { root, contentDir, uploadStagingDir, attempt, script, aside };
}

test('refuses paths that leave the brain, cross a symlink or sit outside a skill folder, writing nothing', async () => {
  const { root, contentDir, attempt } = await folder();

  expect({
    parent: await attempt('skills/tool/../../escape.sh'),
    absolute: await attempt('/etc/escape.sh'),
    state: await attempt('.openknowledge/escape.sh'),
    linked: await attempt('skills/tool/linked/run.sh'),
    outsideSkill: await attempt('notes/run.sh'),
  }).toEqual({
    parent: { status: 400, message: expect.stringContaining('not a content path') },
    absolute: { status: 400, message: expect.stringContaining('not a content path') },
    state: { status: 400, message: expect.stringContaining('not a content path') },
    linked: { status: 400, message: expect.stringContaining('real folders') },
    outsideSkill: { status: 400, message: expect.stringContaining('not inside a skill folder') },
  });
  expect({
    outside: await readdir(join(root, 'outside')),
    skill: (await readdir(join(contentDir, 'skills', 'tool'))).sort(),
  }).toEqual({ outside: [], skill: ['SKILL.md', 'linked'] });
});

test('replaces a cataloged companion with the new bytes and keeps nothing aside', async () => {
  let stored = sha256(OLD);
  const { attempt, script, aside } = await folder(() => ({
    storedSha256: () => stored,
    settleProjection: async () => {
      stored = sha256(await readFile(script, 'utf8'));
      return true;
    },
  }));
  await writeFile(script, OLD);

  expect(await attempt('skills/tool/run.sh', NEW)).toBe('written');
  expect({ script: await readFile(script, 'utf8'), aside: await aside() }).toEqual({
    script: NEW,
    aside: [],
  });
});

test('refuses to replace a companion whose disk bytes no longer match the catalog, leaving them', async () => {
  const { attempt, script, aside } = await folder(() => ({ storedSha256: () => sha256(OLD) }));
  await writeFile(script, 'echo edited outside\n');

  expect(await attempt('skills/tool/run.sh', NEW)).toEqual({
    status: 409,
    message: expect.stringContaining('changed on disk'),
  });
  expect({ script: await readFile(script, 'utf8'), aside: await aside() }).toEqual({
    script: 'echo edited outside\n',
    aside: [],
  });
});

test('puts the previous companion back when the store refuses the new bytes', async () => {
  const { uploadStagingDir, attempt, script, aside } = await folder(() => ({
    storedSha256: () => sha256(OLD),
  }));
  await writeFile(uploadStagingDir, '');
  await writeFile(script, OLD);

  expect(await attempt('skills/tool/run.sh', NEW)).toEqual({
    status: 500,
    message: expect.stringContaining('write refused'),
  });
  expect({ script: await readFile(script, 'utf8'), aside: await aside() }).toEqual({
    script: OLD,
    aside: [],
  });
});

test('refuses to replace a cataloged companion that is no longer a regular file, leaving it', async () => {
  const { attempt, script, aside } = await folder(() => ({ storedSha256: () => sha256(OLD) }));
  await mkdir(join(script, 'nested'), { recursive: true });

  expect(await attempt('skills/tool/run.sh', NEW)).toEqual({
    status: 409,
    message: expect.stringContaining('changed on disk'),
  });
  expect({ script: await readdir(script), aside: await aside() }).toEqual({
    script: ['nested'],
    aside: [],
  });
});

test('removes a new companion the catalog never records, and says it is not cataloged yet', async () => {
  const { attempt, script } = await folder();

  expect(await attempt('skills/tool/run.sh', NEW)).toEqual({
    status: 503,
    message: expect.stringContaining('not in the brain catalog yet'),
  });
  await expect(readFile(script, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
});

test('writes nothing once the write is no longer authorized under the hold', async () => {
  const { attempt, script } = await folder();

  expect(await attempt('skills/tool/run.sh', NEW, () => false)).toEqual({
    status: 403,
    message: expect.stringContaining('no longer authorized'),
  });
  await expect(readFile(script, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
});
