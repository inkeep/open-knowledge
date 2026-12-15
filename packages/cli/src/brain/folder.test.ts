import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OPENKNOWLEDGE_DIR } from '@inkeep/openknowledge-core/brain-discovery';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { startLocalFolderHost } from '@inkeep/openknowledge-node-sqlite-host/local-folder';
import { afterEach, expect, test, vi } from 'vitest';
import { testAuthorityRegistryPath } from '../../../../test-support/server-authority-registry.test-helper.ts';
import { runLocalCommand } from './folder.ts';
import { brainCliSubprocesses } from './subprocess.test-helper.ts';

const { runBrainCliProcess: run } = brainCliSubprocesses();

const homes: string[] = [];
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true });
  vi.unstubAllEnvs();
});
async function folder() {
  const home = await mkdtemp(join(tmpdir(), 'ok-f-'));
  homes.push(home);
  await mkdir(join(home, OPENKNOWLEDGE_DIR));
  await writeFile(join(home, OPENKNOWLEDGE_DIR, 'config.yml'), 'version: 1\n');
  return home;
}

test.each([
  { op: { kind: 'import', source: 'owner/repo', dest: 'skills/dest' } },
  { op: { kind: 'import', source: 'owner/repo' }, summary: 'Import' },
])('folder skills import refuses unsupported brain fields %j', async (args) => {
  const home = await folder();
  await expect(
    runLocalCommand(
      {
        tool: 'skills',
        operation: 'import',
        arguments: args,
        context: { cwd: home, stdin: false },
        json: false,
      },
      { home, startupCwd: home, env: {} },
      { out: () => {}, err: () => {} },
    ),
  ).rejects.toThrow(/--brain/);
});

test('recognized folder imports retain provenance, larger bundles, deduplication and a refused taken name', async () => {
  const home = await mkdtemp(join(tmpdir(), 'ok-f-si-'));
  homes.push(home);
  vi.stubEnv('HOME', home);
  const source = join(home, 'source');
  await mkdir(source);
  await writeFile(
    join(source, 'SKILL.md'),
    '---\nname: writer\ndescription: Reviewed fixture\n---\n\n# Writer café 🧭\r\n',
  );
  await writeFile(join(source, 'guide.md'), 'literal � and no final newline');
  const folder = join(home, 'folder');
  await mkdir(join(folder, '.claude'), { recursive: true });
  await writeFile(join(folder, '.mcp.json'), '{}');
  await mkdir(join(folder, OPENKNOWLEDGE_DIR));
  await writeFile(join(folder, OPENKNOWLEDGE_DIR, 'config.yml'), '');
  const server = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(home, 'state'),
    authorityRegistryPath: testAuthorityRegistryPath,
    skillsHome: home,
  });
  cleanups.push(() => server.close());
  const bytes = Buffer.alloc(2 * 1024 * 1024, 255);
  bytes[0] = 0;
  await writeFile(join(source, 'data.bin'), bytes);
  const retiredPin = await run(
    home,
    ['skills', 'import', source],
    { OK_PROJECT: 'projects/elsewhere' },
    folder,
  );
  expect(retiredPin.code, retiredPin.err).toBe(64);
  expect(retiredPin.err).toContain('Pin the brain with OK_BRAIN or OK_BRAIN_ID instead');
  expect(existsSync(join(folder, '.agents/skills/writer'))).toBe(false);
  const imported = await run(home, ['skills', 'import', source], {}, folder);
  expect(imported.code, imported.err).toBe(0);
  expect(imported.out).toContain('Imported writer');
  expect(await readFile(join(folder, '.agents/skills/writer/data.bin'))).toEqual(bytes);
  const imports = async () => ({ ...(await server.localBrain.storage.skillImports?.read()) });
  expect((await imports()).writer).toMatchObject({
    source,
    files: expect.arrayContaining(['data.bin', 'guide.md']),
  });
  const duplicate = await run(home, ['skills', 'import', source], {}, folder);
  expect(duplicate.code, duplicate.err).toBe(0);
  expect(duplicate.out).toContain('Already imported: writer');
  await writeFile(join(source, 'guide.md'), 'changed');
  const collision = await run(home, ['skills', 'import', source], {}, folder);
  expect(collision.code).toBe(1);
  expect(collision.err).toContain('A skill named writer already exists at .agents/skills/writer');
  expect(await readFile(join(folder, '.agents/skills/writer/guide.md'), 'utf8')).toBe(
    'literal � and no final newline',
  );
  expect(existsSync(join(folder, '.agents/skills/writer-imported'))).toBe(false);
  const invalid = await run(
    home,
    ['skills', 'import', source, '--brain', '../invalid'],
    {},
    folder,
  );
  expect(invalid.code).toBe(64);
  expect(invalid.err).toContain('invalid-brain');
  const unchanged = await imports();
  expect(Object.keys(unchanged)).toEqual(['writer']);
}, 60_000);
