import { ICON_QUIT_ARGUMENT, type QuitWindowsAnswer } from '@inkeep/openknowledge-core/server';
import { expect, test } from 'vitest';
import type { AppHostLaunch } from './app-host.ts';
import { type IconQuitGuard, receiveIconQuits } from './icon-quit.ts';

const launch: AppHostLaunch = {
  platform: 'darwin',
  isPackaged: true,
  channel: 'stable',
  execPath: '/Applications/OpenKnowledge.app/Contents/MacOS/OpenKnowledge',
  cliMjsPath: '/Applications/OpenKnowledge.app/Contents/Resources/cli.mjs',
  env: {},
};

const settled = () => new Promise<void>((resolve) => setImmediate(resolve));

function receiver(launched: AppHostLaunch = launch) {
  let secondLaunch: ((argv: readonly string[]) => void) | undefined;
  const guard = Promise.withResolvers<IconQuitGuard>();
  const asks: PromiseWithResolvers<QuitWindowsAnswer>[] = [];
  const events: string[] = [];
  receiveIconQuits({
    launch: launched,
    spawnTray: (spec) => events.push(`tray ${[spec.file, ...spec.args].join(' ')}`),
    postNotification: (name) => events.push(`posted ${name}`),
    onSecondInstance: (listener) => {
      secondLaunch = listener;
    },
    guard: guard.promise,
  });
  const installGuard = () =>
    guard.resolve({
      askForQuit: () => {
        const ask = Promise.withResolvers<QuitWindowsAnswer>();
        asks.push(ask);
        return ask.promise;
      },
      quitAsAgreed: () => events.push('quit'),
    });
  const relaunch = (argv: readonly string[]) => secondLaunch?.(argv);
  const iconQuit = (click = 1) => relaunch(['/app', ICON_QUIT_ARGUMENT, String(click)]);
  return { asks, events, installGuard, iconQuit, relaunch };
}

test('an icon Quit that arrives before the close guard exists is asked once the guard is installed', async () => {
  const { asks, events, installGuard, iconQuit } = receiver();

  iconQuit();
  installGuard();
  await settled();
  expect(asks).toHaveLength(1);
  asks[0]?.resolve('agreed');
  await settled();

  expect(events).toEqual(['quit']);
});

test('an icon Quit sent again while one is being answered asks no second question', async () => {
  const { asks, events, installGuard, iconQuit } = receiver();
  installGuard();

  iconQuit(1);
  await settled();
  iconQuit(2);
  await settled();
  expect(asks).toHaveLength(1);
  asks[0]?.resolve('stayed');
  await settled();
  expect(events).toEqual(['posted com.inkeep.open-knowledge.quit-from-icon.stayed.2']);

  iconQuit(3);
  await settled();
  expect(asks).toHaveLength(2);
});

test('a Stay names only the clicks its question took in, so a click that arrives after it is asked again', async () => {
  const { asks, events, installGuard, iconQuit } = receiver();
  installGuard();

  iconQuit(1);
  await settled();
  asks[0]?.resolve('stayed');
  await settled();
  iconQuit(2);
  await settled();
  expect(asks).toHaveLength(2);
  asks[1]?.resolve('stayed');
  await settled();

  expect(events).toEqual([
    'posted com.inkeep.open-knowledge.quit-from-icon.stayed.1',
    'posted com.inkeep.open-knowledge.quit-from-icon.stayed.2',
  ]);
});

test('a Stay names the click even when the second launch carries switches Chromium added beside it', async () => {
  const { asks, events, installGuard, relaunch } = receiver();
  installGuard();

  relaunch([
    '/app',
    ICON_QUIT_ARGUMENT,
    '--allow-file-access-from-files',
    '--original-process-start-time=13213718723637733',
    '4',
  ]);
  await settled();
  asks[0]?.resolve('stayed');
  await settled();

  expect(events).toEqual(['posted com.inkeep.open-knowledge.quit-from-icon.stayed.4']);
});

test.each([
  {
    launched: 'an installed app',
    told: 'tells its tray to quit too',
    isPackaged: true,
    execPath: '/opt/OpenKnowledge Cloud/openknowledge-cloud',
    events: [
      `tray /opt/OpenKnowledge Cloud/openknowledge-cloud --background ${ICON_QUIT_ARGUMENT}`,
      'quit',
    ],
  },
  {
    launched: 'a development launch',
    told: 'starts nothing, since it runs no tray',
    isPackaged: false,
    execPath: '/repo/node_modules/electron/dist/electron',
    events: ['quit'],
  },
])(
  'on Windows and Linux, once the windows agree to the icon’s Quit, $launched quits and $told',
  async ({ isPackaged, execPath, events: expected }) => {
    const { asks, events, installGuard, iconQuit } = receiver({
      platform: 'linux',
      isPackaged,
      channel: 'cloud',
      execPath,
      cliMjsPath: '/opt/OpenKnowledge Cloud/resources/cli.mjs',
      env: {},
    });
    installGuard();

    iconQuit();
    await settled();
    asks[0]?.resolve('agreed');
    await settled();

    expect(events).toEqual(expected);
  },
);
