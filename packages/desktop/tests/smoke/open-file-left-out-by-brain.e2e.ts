import { chmodSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { type AddressInfo, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { seedExistingBrain } from './_helpers/app-product';
import { desktopLaunchOptions, resolveDesktopTarget } from './_helpers/launch-desktop';
import { launchDesktopInHome } from './_helpers/launch-in-home';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { pickedFoldersEnv } from './_helpers/local-brains';
import { nativeDialogsShown, recordNativeDialogs } from './_helpers/os-handoff-recorders';
import { sumOfDeclaredBoundsMs } from './_helpers/parse-timeouts';
import {
  PLATFORM_SKIP_REASON,
  PLATFORM_SUPPORTED,
  SMOKE_ENABLED,
  userDataDirFor,
} from './_helpers/platform-gate';
import { seedFiles } from './_helpers/seed-files';
import { expect, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();
const WINDOWS = process.platform === 'win32';

const STALLED_GIT = `
const socket = require("node:net").connect(Number(process.argv[1]), "127.0.0.1", () =>
  socket.write(String(process.ppid) + "\\n"),
);
socket.on("close", () => process.exit(0));
socket.on("error", () => process.exit(0));
`;

function unimportedBrainFolder(prefix: string) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  const brain = join(home, 'brain');
  seedFiles(brain, {
    '.worktrees/.gitignore': '*\n',
    'notes/idea.md': '# Idea\n\nA note the brain serves.\n',
    '.worktrees/feature/docs/sequence.md': '# Sequence\n',
  });
  seedExistingBrain(brain, home);
  return {
    home,
    brain,
    served: join(brain, 'notes', 'idea.md'),
    leftOut: join(brain, '.worktrees', 'feature', 'docs', 'sequence.md'),
  };
}

async function stalledGitOnPath(home: string) {
  const server = createServer();
  const sockets = new Set<Socket>();
  const events: string[] = [];
  let parentPid: number | null = null;
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.setEncoding('utf8');
    let received = '';
    socket.on('data', (chunk: string) => {
      received += chunk;
      if (parentPid === null && received.includes('\n')) {
        parentPid = Number(received.trim());
        events.push('git-probe-started');
      }
    });
    socket.on('close', () => events.push('git-probe-ended'));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const shimDir = join(home, 'stalled-git-bin');
  mkdirSync(shimDir);
  const shim = join(shimDir, 'git');
  writeFileSync(
    shim,
    `#!/bin/sh\nexec env -u NODE_OPTIONS -u ELECTRON_RUN_AS_NODE ${JSON.stringify(process.execPath)} -e '${STALLED_GIT}' ${port}\n`,
  );
  chmodSync(shim, 0o755);
  return {
    shimDir,
    events,
    parentPid: () => parentPid,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test.describe('Open File on a file a brain folder leaves out', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);

  test('shows one Cannot open this file dialog naming the brain folder that leaves it out, and opens nothing', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const fixture = unimportedBrainFolder('ok-open-file-left-out-');
    const app = await launchDesktopInHome(
      fixture.home,
      desktopLaunchOptions({
        target: TARGET,
        args: [`--user-data-dir=${userDataDirFor(fixture.home)}`],
        env: { OK_DESKTOP_E2E_SMOKE: '1', ...pickedFoldersEnv(fixture.leftOut) },
      }),
    );
    captureStderrFor(app, { home: fixture.home, cleanupDirs: [fixture.home] });
    const main = await waitForWindowByMode(app, 'main');
    await recordNativeDialogs(app);
    await expect(main).toHaveURL(/\/this-device\/$/, { timeout: 30_000 });
    const mainAddress = main.url();
    const windowsBefore = app.windows();

    await main.evaluate(() => window.okDesktop?.project.openFile());

    await expect
      .poll(async () => (await nativeDialogsShown(app)).length, { timeout: 20_000 })
      .toBeGreaterThan(0);
    expect(await nativeDialogsShown(app)).toEqual([
      {
        kind: 'message-box',
        title: 'Cannot open this file',
        detail: expect.stringContaining(
          `The brain in ${fixture.brain} leaves this file out, so OpenKnowledge cannot open it.`,
        ),
      },
    ]);
    expect(app.windows()).toHaveLength(windowsBefore.length);
    expect(main.url()).toBe(mainAddress);
  });

  test('main answers while the file check waits on a stalled git probe', async ({
    captureStderrFor,
  }) => {
    test.skip(WINDOWS, 'The stalled git stand-in is a POSIX shell script.');
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const fixture = unimportedBrainFolder('ok-open-file-stalled-git-');
    const git = await stalledGitOnPath(fixture.home);
    try {
      const app = await launchDesktopInHome(
        fixture.home,
        desktopLaunchOptions({
          target: TARGET,
          args: [`--user-data-dir=${userDataDirFor(fixture.home)}`],
          env: { OK_DESKTOP_E2E_SMOKE: '1', ...pickedFoldersEnv(fixture.served) },
        }),
      );
      captureStderrFor(app, { home: fixture.home, cleanupDirs: [fixture.home] });
      const main = await waitForWindowByMode(app, 'main');
      const pathBefore = await app.evaluate((_electron, shimDir) => {
        const before = process.env.PATH ?? '';
        process.env.PATH = `${shimDir}:${before}`;
        return before;
      }, git.shimDir);

      await main.evaluate(() => window.okDesktop?.project.openFile());
      await expect
        .poll(() => git.events, { timeout: 20_000, intervals: [25] })
        .toContain('git-probe-started');
      const fileCheckPids = await app.evaluate(({ app: electronApp }, before) => {
        process.env.PATH = before;
        return electronApp
          .getAppMetrics()
          .filter((metric) => metric.name === 'OpenKnowledge File Check')
          .map((metric) => metric.pid);
      }, pathBefore);
      git.events.push('main-answered');
      await expect
        .poll(() => git.events, { timeout: 15_000, intervals: [25] })
        .toContain('git-probe-ended');

      expect(git.events).toEqual(['git-probe-started', 'main-answered', 'git-probe-ended']);
      expect(fileCheckPids).toContain(git.parentPid());
    } finally {
      await git.close();
    }
  });
});
