import { type ElectronApplication, _electron as electron } from '@playwright/test';
import { desktopLaunchOptionsInHome } from './launch-desktop';
import { launchDesktopApp } from './launch-readiness';

type ElectronLaunchOptions = NonNullable<Parameters<typeof electron.launch>[0]>;

export function launchDesktopInHome(
  home: string,
  launchOptions: ElectronLaunchOptions,
): Promise<ElectronApplication> {
  return launchDesktopApp(electron, desktopLaunchOptionsInHome(home, launchOptions), { home });
}
