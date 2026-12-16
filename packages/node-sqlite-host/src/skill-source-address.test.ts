import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { afterEach, expect, test, vi } from 'vitest';
import { startSkillGitFixture } from '../../cli/src/brain/skill-git.test-helper.ts';
import { startLocalFolderHost } from './local-folder.ts';

const cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const skillMd = (heading: string) => `---\nname: writer\ndescription: Writes.\n---\n# ${heading}\n`;

async function bootWithRepository() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-skill-source-address-')));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const source = join(root, 'source');
  await mkdir(source);
  await writeFile(join(source, 'SKILL.md'), skillMd('Writer'));
  const git = await startSkillGitFixture(root, source);
  cleanups.push(git.close);
  for (const key of Object.keys(process.env))
    if (key.startsWith('GIT_')) vi.stubEnv(key, undefined);
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    skillsHome: join(root, 'home'),
    agentThreads: { globalDir: join(root, 'home', '.openknowledge') },
  });
  cleanups.push(() => host.close());
  await host.settleProjection(10_000);
  const fixtureGit = (cwd: string, args: readonly string[]) =>
    execFileSync('git', ['-C', cwd, ...args], {
      env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1' },
      stdio: 'pipe',
    });
  const publish = async (heading: string) => {
    await writeFile(join(source, 'SKILL.md'), skillMd(heading));
    fixtureGit(source, [
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '-qam',
      heading,
    ]);
    fixtureGit(join(root, 'repositories', 'skills.git'), [
      'fetch',
      '-q',
      source,
      '+refs/heads/*:refs/heads/*',
    ]);
  };
  const v1 = async (method: string, path: string, body?: object) => {
    const response = await fetch(`${host.url}/v1/brains/local${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, text, body: JSON.parse(text) as Record<string, unknown> };
  };
  return { git, publish, v1 };
}

test('a brain skill imported from a private git repository is listed, checked and updated under the repository address alone, and its update still reaches the repository', async () => {
  const { git, publish, v1 } = await bootWithRepository();
  const address = new URL(git.privateUrl);
  address.username = 'fixture';
  address.password = git.secret;

  const imported = await v1('POST', '/skills/import', { source: address.href, skill: 'writer' });
  expect(imported.status, imported.text).toBe(201);
  const signedIn = git.authorized;
  expect(signedIn).toBeGreaterThan(0);
  const { path } = imported.body.skill as { path: string };

  const answers: string[] = [];
  const read = async (method: string, route: string, body?: object) => {
    const answer = await v1(method, route, body);
    answers.push(answer.text);
    return answer;
  };
  const listed = await read('GET', '/skills');
  expect.soft(listed.body.items).toEqual([
    expect.objectContaining({
      name: 'writer',
      origin: expect.objectContaining({ source: git.privateUrl }),
    }),
  ]);
  expect.soft((await read('GET', '/skills/writer')).body).toMatchObject({
    origin: { source: git.privateUrl },
  });

  await publish('Writer, revised');
  const checked = await read('GET', '/skills/writer/upstream');
  expect(checked.status, checked.text).toBe(200);
  expect.soft(checked.body).toMatchObject({ updateAvailable: true, source: git.privateUrl });

  const updated = await read('POST', '/skills/writer/reimport', {});
  expect(updated.status, updated.text).toBe(200);
  expect.soft(updated.body).toMatchObject({ updated: true, source: git.privateUrl });
  expect(git.authorized).toBeGreaterThan(signedIn);

  const content = await read('GET', `/documents/content?${new URLSearchParams({ path })}`);
  expect(content.text).toContain('# Writer, revised');
  const { document } = content.body as { document: { id: string } };
  const updateSummaries = async () => {
    const versions = await read('GET', `/documents/${document.id}/versions`);
    return (versions.body.items as { summaries: string[] }[])
      .flatMap((item) => item.summaries)
      .filter((summary) => summary.startsWith('skill-reimport:'));
  };
  await expect.poll(updateSummaries, { timeout: 10_000 }).toHaveLength(1);
  expect.soft(await updateSummaries()).toEqual([expect.stringContaining(git.privateUrl)]);

  expect(answers.filter((answer) => answer.includes(git.secret))).toEqual([]);
});
