import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MACHINE_ID_FILENAME, OPENKNOWLEDGE_DIR } from '@inkeep/openknowledge-core/brain-discovery';
import { SKILLS_LOCK_REL } from '@inkeep/openknowledge-core/skills-catalog';
import { afterEach, expect, test } from 'vitest';
import { startSkillGitFixture } from './skill-git.test-helper.ts';
import { brainCliSubprocesses } from './subprocess.test-helper.ts';

const { runBrainCliProcess: run } = brainCliSubprocesses();

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), 'ok-gsi-cli-'));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  const source = join(home, 'source');
  await mkdir(source);
  await writeFile(
    join(source, 'SKILL.md'),
    '---\nname: writer\ndescription: Reviewed fixture\n---\n\n# Writer café 🧭\r\n',
  );
  await writeFile(join(source, 'guide.md'), 'literal � and no final newline');
  await mkdir(join(home, OPENKNOWLEDGE_DIR), { recursive: true });
  await writeFile(join(home, OPENKNOWLEDGE_DIR, MACHINE_ID_FILENAME), 'us016-fixture-machine\n');
  return { home, source };
}

test('explicit global imports land only in ~/.agents/skills, dedupe, and refuse a taken name without a host or brain', async () => {
  const { home, source } = await fixture();
  await mkdir(join(home, '.agents'));
  await mkdir(join(home, '.claude'));
  await writeFile(join(home, '.mcp.json'), '{}');
  await writeFile(join(home, 'foreign.txt'), 'keep');
  const first = await run(home, ['skills', 'import', source, '--scope', 'global', '--json']);
  expect(first.code, first.err).toBe(0);
  expect(JSON.parse(first.out)).toMatchObject({
    name: 'writer',
    alreadyImported: false,
    provenance: { source },
  });
  expect(await readFile(join(home, '.agents/skills/writer/guide.md'), 'utf8')).toBe(
    'literal � and no final newline',
  );
  const duplicate = await run(home, ['skills', 'import', source, '--scope', 'global']);
  expect(duplicate.code, duplicate.err).toBe(0);
  expect(duplicate.out).toContain('alreadyImported: true\n');
  expect(existsSync(join(home, '.claude/skills/writer'))).toBe(false);
  const lock = JSON.parse(await readFile(join(home, ...SKILLS_LOCK_REL), 'utf8'));
  expect(JSON.stringify(lock)).toContain('writer');
  await writeFile(join(source, 'guide.md'), 'changed');
  const collision = await run(home, ['skills', 'import', source, '--scope', 'global']);
  expect(collision.code).not.toBe(0);
  expect(collision.out + collision.err).toContain('A different skill named writer already exists');
  expect(existsSync(join(home, '.agents/skills/writer-imported'))).toBe(false);
  expect(await readFile(join(home, '.agents/skills/writer/guide.md'), 'utf8')).toBe(
    'literal � and no final newline',
  );
  expect(await readFile(join(home, 'foreign.txt'), 'utf8')).toBe('keep');
});

test('explicit global preserves larger binary bundles and foreign projection directories without a host', async () => {
  const { home, source } = await fixture();
  await mkdir(join(home, '.agents'));
  await mkdir(join(home, '.claude/skills/notes'), { recursive: true });
  await writeFile(join(home, '.claude/skills/notes/SKILL.md'), 'foreign');
  const bytes = Buffer.alloc(2 * 1024 * 1024, 255);
  bytes[0] = 0;
  await writeFile(join(source, 'data.bin'), bytes);
  const result = await run(home, ['skills', 'import', source, '--scope', 'global', '--json']);
  expect(result.code, result.err).toBe(0);
  expect(JSON.parse(result.out)).toMatchObject({ name: 'writer' });
  expect(await readFile(join(home, '.agents/skills/writer/data.bin'))).toEqual(bytes);
  expect(await readFile(join(home, '.claude/skills/notes/SKILL.md'), 'utf8')).toBe('foreign');
  expect(existsSync(join(home, '.claude/skills/writer'))).toBe(false);
});

test('explicit global imports a skill folder and its references without a brain or host', async () => {
  const { home } = await fixture();
  await mkdir(join(home, '.agents'));
  await mkdir(join(home, '.claude'));
  await writeFile(join(home, '.mcp.json'), '{}');
  const source = join(home, 'source/writer');
  await mkdir(join(source, 'references'), { recursive: true });
  await writeFile(
    join(source, 'SKILL.md'),
    '---\nname: writer\ndescription: Writes things.\n---\nWrite.\n',
  );
  await writeFile(join(source, 'references/cli.md'), 'cli reference\n');
  await writeFile(join(source, 'references/capture.md'), 'capture reference\n');
  const result = await run(home, ['skills', 'import', source, '--scope', 'global', '--json']);
  expect(result.code, result.err).toBe(0);
  expect(JSON.parse(result.out)).toMatchObject({
    name: 'writer',
    alreadyImported: false,
  });
  const canonical = join(home, '.agents/skills/writer');
  for (const file of ['references/cli.md', 'references/capture.md']) {
    expect(await readFile(join(canonical, file), 'utf8')).toBe(
      await readFile(join(source, file), 'utf8'),
    );
  }
  expect(existsSync(join(home, '.claude/skills/writer'))).toBe(false);
  const installed = await run(home, ['skills', 'installed']);
  expect(installed.code, installed.err).toBe(0);
  expect(installed.out).toContain('installed skill(s):');
  expect(installed.out).toMatch(/^ {2}\S*writer\b/m);
});

test('global git provenance and diagnostics omit source URL credentials', async () => {
  const { home, source } = await fixture();
  await mkdir(join(home, '.agents'));
  const git = await startSkillGitFixture(home, source);
  cleanups.push(git.close);
  const url = new URL(git.privateUrl);
  url.username = 'fixture';
  url.password = git.secret;
  const imported = await run(home, ['skills', 'import', url.href, '--scope', 'global', '--json'], {
    GIT_CONFIG_NOSYSTEM: '1',
  });
  expect(imported.code, imported.err).toBe(0);
  expect(JSON.parse(imported.out)).toMatchObject({ provenance: { source: git.privateUrl } });
  expect(imported.out + imported.err).not.toContain(git.secret);
  expect(await readFile(join(home, ...SKILLS_LOCK_REL), 'utf8')).not.toContain(git.secret);
  expect(git.authorized).toBeGreaterThan(0);
  await writeFile(join(home, '.gitconfig'), '[credential]\n\thelper =\n');
  url.password = 'rejected-synthetic-credential';
  const denied = await run(home, ['skills', 'import', url.href, '--scope', 'global'], {
    GIT_CONFIG_NOSYSTEM: '1',
  });
  expect(denied.code).toBe(1);
  expect(denied.err).toContain('import-acquisition-failed');
  expect(denied.out + denied.err).not.toContain(url.password);
});

test('Git HTTP fixture returns when the child closes stdin before the body drains', async () => {
  const { home, source } = await fixture();
  const git = await startSkillGitFixture(home, source);
  cleanups.push(git.close);
  const response = await fetch(git.publicUrl, {
    method: 'DELETE',
    body: Buffer.alloc(1024 * 1024, 65),
  });
  expect(response.status).toBe(404);
  await response.arrayBuffer();
});
