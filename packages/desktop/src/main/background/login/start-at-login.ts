import {
  START_AT_LOGIN_CHOICES,
  type StartAtLoginChoice,
  type StartAtLoginSystem,
} from '@inkeep/openknowledge-core/local-api';
import {
  DESKTOP_BACKGROUND_ARGUMENT,
  startAtLoginDiagnosticLabel,
} from '@inkeep/openknowledge-core/server';

export const BACKGROUND_ARG = DESKTOP_BACKGROUND_ARGUMENT;

export const START_AT_LOGIN_ARGUMENT = '--start-at-login';

interface LoginItemLaunchEntry {
  readonly name: string;
  readonly scope: 'user' | 'machine';
  readonly enabled: boolean;
}

export interface LoginItemApi {
  setAppUserModelId(id: string): void;
  getLoginItemSettings(options: { path: string; args: string[] }): {
    openAtLogin: boolean;
    executableWillLaunchAtLogin: boolean;
    launchItems: readonly LoginItemLaunchEntry[];
  };
  setLoginItemSettings(settings: {
    openAtLogin: boolean;
    path: string;
    args: string[];
    name: string;
  }): void;
}

export interface WindowsLoginItem {
  readonly executable: string;
  readonly productName: string;
  readonly loginItems: LoginItemApi;
}

function runArgs(chosen: StartAtLoginChoice): string[] {
  return chosen === 'background' ? [BACKGROUND_ARG] : [];
}

function readWindowsLoginItem(
  { loginItems, executable, productName }: WindowsLoginItem,
  mode: Exclude<StartAtLoginChoice, 'off'>,
) {
  const { openAtLogin, executableWillLaunchAtLogin, launchItems } = loginItems.getLoginItemSettings(
    {
      path: executable,
      args: runArgs(mode),
    },
  );
  const ownEntryEnabled = launchItems.some(
    (item) => item.scope === 'user' && item.name === productName && item.enabled,
  );
  const system: StartAtLoginSystem = executableWillLaunchAtLogin ? 'registered' : 'not_registered';
  return { system, starts: ownEntryEnabled && openAtLogin ? mode : undefined };
}

export function setWindowsLoginItem(options: WindowsLoginItem, chosen: StartAtLoginChoice): void {
  options.loginItems.setLoginItemSettings({
    openAtLogin: chosen !== 'off',
    path: options.executable,
    args: runArgs(chosen),
    name: options.productName,
  });
}

export function startAtLoginArgument(argv: readonly string[]): string | null {
  const prefix = `${START_AT_LOGIN_ARGUMENT}=`;
  return argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length) ?? null;
}

export interface StartAtLoginArgumentAnswer {
  readonly exitCode: 0 | 1 | 2;
  readonly line: string;
}

function isChoice(value: string): value is StartAtLoginChoice {
  return START_AT_LOGIN_CHOICES.some((choice) => choice === value);
}

export function answerStartAtLoginArgument(
  value: string,
  loginItem: WindowsLoginItem,
): StartAtLoginArgumentAnswer {
  if (value !== 'status' && !isChoice(value))
    return {
      exitCode: 2,
      line: JSON.stringify({ error: { description: `unknown value ${value}` } }),
    };
  loginItem.loginItems.setAppUserModelId(loginItem.productName);
  if (value === 'status') {
    const app = readWindowsLoginItem(loginItem, 'app');
    const status =
      app.system === 'registered' && app.starts === undefined
        ? readWindowsLoginItem(loginItem, 'background')
        : app;
    return { exitCode: 0, line: JSON.stringify(status) };
  }

  let failure: string | undefined;
  try {
    setWindowsLoginItem(loginItem, value);
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  }
  const { system, starts } = readWindowsLoginItem(loginItem, value === 'off' ? 'app' : value);
  const satisfied = value === 'off' ? system === 'not_registered' : starts === value;
  return {
    exitCode: satisfied ? 0 : 1,
    line: JSON.stringify({
      system,
      ...(satisfied
        ? {}
        : {
            error: {
              description: failure ?? `the system left it ${startAtLoginDiagnosticLabel(system)}`,
            },
          }),
    }),
  };
}
