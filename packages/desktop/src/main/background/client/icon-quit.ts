import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import {
  ICON_QUIT_ARGUMENT,
  ICON_QUIT_STAYED_SUFFIX,
  type QuitWindowsAnswer,
} from '@inkeep/openknowledge-core/server';
import { type AppHostLaunch, trayQuitSpawnArgs } from './app-host.ts';

export function iconAskedToQuit(argv: readonly string[]): boolean {
  return argv.includes(ICON_QUIT_ARGUMENT);
}

export function iconQuitClick(argv: readonly string[]): number {
  const click = argv.slice(argv.indexOf(ICON_QUIT_ARGUMENT) + 1).find((arg) => /^\d+$/.test(arg));
  return click === undefined ? 0 : Number(click);
}

export interface IconQuitDeps {
  readonly launch: AppHostLaunch;
  readonly spawnTray: (spec: ReturnType<typeof trayQuitSpawnArgs>) => void;
  readonly postNotification: (name: string) => void;
}

export function tellIconTheQuitAnswer(
  deps: IconQuitDeps,
  answer: QuitWindowsAnswer,
  latestClick: number,
): void {
  if (deps.launch.platform === 'darwin') {
    if (answer === 'stayed')
      deps.postNotification(
        `${DESKTOP_PRODUCTS[deps.launch.channel].appId}${ICON_QUIT_STAYED_SUFFIX}.${latestClick}`,
      );
    return;
  }
  if (answer === 'agreed' && deps.launch.isPackaged) deps.spawnTray(trayQuitSpawnArgs(deps.launch));
}

export interface IconQuitGuard {
  askForQuit(): Promise<QuitWindowsAnswer>;
  quitAsAgreed(): void;
}

export function receiveIconQuits(
  deps: IconQuitDeps & {
    readonly onSecondInstance: (listener: (argv: readonly string[]) => void) => void;
    readonly guard: Promise<IconQuitGuard>;
  },
): void {
  let answering: { latestClick: number } | undefined;
  deps.onSecondInstance((argv) => {
    if (!iconAskedToQuit(argv)) return;
    const click = iconQuitClick(argv);
    if (answering) {
      answering.latestClick = Math.max(answering.latestClick, click);
      return;
    }
    const ask = { latestClick: click };
    answering = ask;
    void deps.guard
      .then(async (guard) => {
        const answer = await guard.askForQuit();
        tellIconTheQuitAnswer(deps, answer, ask.latestClick);
        if (answer === 'agreed') guard.quitAsAgreed();
      })
      .finally(() => {
        answering = undefined;
      });
  });
}
