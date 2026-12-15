import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { resolveFolderServerUrl } from './folder-server-url.ts';

function isInside(folder: string, path: string) {
  const fromFolder = relative(folder, path);
  return fromFolder === '' || (!fromFolder.startsWith('..') && !isAbsolute(fromFolder));
}

test("on Windows an agent's cold start launches the folder's server outside the folder and names the folder it serves", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-folder-server-url-')));
  const brain = join(root, 'notes');
  const platform = process.platform;
  const restorePlatform = () =>
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  onTestFinished(async () => {
    restorePlatform();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });
  vi.stubEnv('HOME', root);
  vi.stubEnv('USERPROFILE', root);
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  const launches: { args: readonly string[]; cwd: string }[] = [];

  await expect(
    resolveFolderServerUrl(
      {
        projectDir: brain,
        lockDir: join(brain, '.openknowledge/local'),
        readLock: () => null,
        openErrorLog: () => 0,
        closeFd: () => undefined,
        readErrorLog: () => '',
        sleep: async () => undefined,
      },
      (_command, args, options) => {
        restorePlatform();
        launches.push({ args: [...args], cwd: String(options.cwd) });
        throw new Error('launch captured');
      },
    ),
  ).rejects.toThrow(/launch captured/);

  expect(launches).toHaveLength(1);
  for (const launch of launches) {
    expect(launch.args).toContain(`--served-folder=${brain}`);
    expect(isInside(brain, launch.cwd), launch.cwd).toBe(false);
  }
});

test('a folder server that cannot start sends a Cloud agent to the app, and other agents to start', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-folder-server-url-')));
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });
  const failure = async (channel: string) => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', channel);
    const error: unknown = await resolveFolderServerUrl(
      {
        projectDir: root,
        lockDir: join(root, '.openknowledge/local'),
        readLock: () => null,
        openErrorLog: () => 0,
        closeFd: () => undefined,
        readErrorLog: () => '',
        sleep: async () => undefined,
      },
      () => {
        throw new Error('launch failed');
      },
    ).catch((caught: unknown) => caught);
    return (error as Error).message;
  };
  expect(await failure('beta')).toContain('Run `openknowledge-beta start` in the target brain');
  const cloud = await failure('cloud');
  expect(cloud).toContain('launch failed');
  expect(cloud).toContain('Open OpenKnowledge Cloud, then retry this tool. Do not fall back');
  expect(cloud).not.toContain('openknowledge-cloud start');
});
