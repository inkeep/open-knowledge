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

test('a folder server launch failure names the start command for the running CLI', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-folder-server-url-')));
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });
  for (const [channel, command] of [
    ['stable', 'openknowledge'],
    ['beta', 'openknowledge-beta'],
    ['cloud', 'openknowledge-cloud'],
  ] as const) {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', channel);
    await expect(
      resolveFolderServerUrl(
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
      ),
    ).rejects.toThrow(
      `launch failed\nRun \`${command} start\` in the target brain, then retry this tool.`,
    );
  }
});
