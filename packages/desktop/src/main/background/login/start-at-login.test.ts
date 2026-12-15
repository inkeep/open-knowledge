import { expect, test } from 'vitest';
import { checkWindowsLoginChanges } from './start-at-login.test-helper.ts';
import {
  answerStartAtLoginArgument,
  type LoginItemApi,
  startAtLoginArgument,
} from './start-at-login.ts';

const UNSET_APP_USER_MODEL_ID = 'electron.app.OpenKnowledge Cloud';

function lookupExecutable(path: string): string {
  return /^"(.*)"$/.exec(path)?.[1] ?? path;
}

function windowsRegistry(enabledMachineEntries: string[] = []) {
  const entries = new Map<string, { path: string; args: string[] }>();
  const disabledInTaskManager = new Set<string>();
  const readCommand = (name: string) => {
    const entry = entries.get(name);
    return entry === undefined ? null : [`"${entry.path}"`, ...entry.args].join(' ');
  };
  let identity = UNSET_APP_USER_MODEL_ID;
  const api: LoginItemApi = {
    setAppUserModelId(id: string) {
      identity = id;
    },
    getLoginItemSettings: ({ path, args }) => {
      const own = entries.get(identity);
      const launchItems = [
        ...[...entries]
          .filter(([, entry]) => entry.path.toLowerCase() === lookupExecutable(path).toLowerCase())
          .map(([name, entry]) => ({
            name,
            scope: 'user' as const,
            args: entry.args.filter((arg) => !arg.startsWith('-')),
            enabled: !disabledInTaskManager.has(name),
          })),
        ...enabledMachineEntries.map((name) => ({
          name,
          scope: 'machine' as const,
          args: [],
          enabled: true,
        })),
      ];
      return {
        openAtLogin: own?.path === path && JSON.stringify(own.args) === JSON.stringify(args),
        executableWillLaunchAtLogin: launchItems.some((item) => item.enabled),
        launchItems,
      };
    },
    setLoginItemSettings: ({ openAtLogin, path, args, name }) => {
      disabledInTaskManager.delete(name);
      if (openAtLogin) entries.set(name, { path: path.replace(/^"(.*)"$/, '$1'), args });
      else entries.delete(name);
    },
  };
  return { api, entries, disabledInTaskManager, readCommand };
}

test('on Windows the app run with --start-at-login changes the Run value for each value and answers with what it then holds, as the background process reads it', () => {
  const registry = windowsRegistry();
  const loginItem = {
    executable: 'C:\\Program Files\\OpenKnowledge Cloud\\OpenKnowledge Cloud.exe',
    productName: 'OpenKnowledge Cloud',
    loginItems: registry.api,
  };
  const answer = (argv: readonly string[]) => {
    const value = startAtLoginArgument(argv);
    if (value === null) throw new Error('no --start-at-login argument');
    const { exitCode, line } = answerStartAtLoginArgument(value, loginItem);
    return { exitCode, answer: JSON.parse(line) };
  };
  expect(startAtLoginArgument(['OpenKnowledge Cloud.exe'])).toBeNull();
  expect(answer(['--start-at-login=background'])).toEqual({
    exitCode: 0,
    answer: { system: 'registered' },
  });
  expect(registry.entries.get('OpenKnowledge Cloud')?.args).toEqual(['--background']);
  expect(answer(['--start-at-login=app'])).toEqual({
    exitCode: 0,
    answer: { system: 'registered' },
  });
  expect(registry.entries.get('OpenKnowledge Cloud')?.args).toEqual([]);
  registry.disabledInTaskManager.add('OpenKnowledge Cloud');
  expect(answer(['--start-at-login=status'])).toEqual({
    exitCode: 0,
    answer: { system: 'not_registered' },
  });
  expect(answer(['--start-at-login=app'])).toEqual({
    exitCode: 0,
    answer: { system: 'registered' },
  });
  expect(answer(['--start-at-login=off'])).toEqual({
    exitCode: 0,
    answer: { system: 'not_registered' },
  });
  expect(registry.entries.size).toBe(0);
  expect(answer(['--start-at-login=sometimes']).exitCode).toBe(2);

  const refusing = {
    ...loginItem,
    loginItems: {
      ...registry.api,
      setLoginItemSettings: () => {
        throw new Error('Access is denied.');
      },
    },
  };
  expect(answerStartAtLoginArgument('app', refusing)).toEqual({
    exitCode: 1,
    line: JSON.stringify({ system: 'not_registered', error: { description: 'Access is denied.' } }),
  });
});

test('on Windows an enabled Run value of another name for the same executable reads as registered with no choice, off beside it is not confirmed, and the app leaves it alone', () => {
  const registry = windowsRegistry();
  const executable = 'C:\\Program Files\\OpenKnowledge Cloud\\OpenKnowledge Cloud.exe';
  registry.entries.set(UNSET_APP_USER_MODEL_ID, { path: executable, args: ['--background'] });
  const loginItem = {
    executable,
    productName: 'OpenKnowledge Cloud',
    loginItems: registry.api,
  };
  expect.soft(answerStartAtLoginArgument('status', loginItem)).toEqual({
    exitCode: 0,
    line: JSON.stringify({ system: 'registered' }),
  });
  answerStartAtLoginArgument('app', loginItem);
  expect.soft(answerStartAtLoginArgument('off', loginItem)).toEqual({
    exitCode: 1,
    line: JSON.stringify({
      system: 'registered',
      error: { description: 'the system left it registered' },
    }),
  });
  expect(registry.entries.has('OpenKnowledge Cloud')).toBe(false);
  expect(registry.entries.has(UNSET_APP_USER_MODEL_ID)).toBe(true);
});

test('on Windows an enabled machine-wide entry for the executable reads as registered with no choice, alone or beside a switched-off user entry, and off beside it is not confirmed', () => {
  const productName = 'OpenKnowledge Cloud';
  const executable = 'C:\\Program Files\\OpenKnowledge Cloud\\OpenKnowledge Cloud.exe';
  const registry = windowsRegistry([productName]);
  const loginItem = {
    executable,
    productName,
    loginItems: registry.api,
  };
  const registered = { exitCode: 0, line: JSON.stringify({ system: 'registered' }) };

  expect.soft(answerStartAtLoginArgument('status', loginItem)).toEqual(registered);

  registry.entries.set(productName, { path: executable, args: ['--background'] });
  registry.disabledInTaskManager.add(productName);
  expect.soft(answerStartAtLoginArgument('status', loginItem)).toEqual(registered);

  expect.soft(answerStartAtLoginArgument('off', loginItem)).toEqual({
    exitCode: 1,
    line: JSON.stringify({
      system: 'registered',
      error: { description: 'the system left it registered' },
    }),
  });
  expect(registry.entries.has(productName)).toBe(false);
  expect(answerStartAtLoginArgument('status', loginItem)).toEqual(registered);
});

test("on Windows a switch between menu bar only and open the app that leaves the Run value with the other mode's arguments answers that the system did not change it", () => {
  const registry = windowsRegistry();
  const loginItem = {
    executable: 'C:\\Program Files\\OpenKnowledge Cloud\\OpenKnowledge Cloud.exe',
    productName: 'OpenKnowledge Cloud',
    loginItems: registry.api,
  };
  const unchanging = {
    ...loginItem,
    loginItems: { ...registry.api, setLoginItemSettings: () => {} },
  };
  const leftRegistered = {
    exitCode: 1,
    line: JSON.stringify({
      system: 'registered',
      error: { description: 'the system left it registered' },
    }),
  };

  expect(answerStartAtLoginArgument('background', loginItem).exitCode).toBe(0);
  expect(answerStartAtLoginArgument('app', unchanging)).toEqual(leftRegistered);
  expect(registry.readCommand('OpenKnowledge Cloud')).toBe(
    `"${loginItem.executable}" --background`,
  );

  expect(answerStartAtLoginArgument('app', loginItem).exitCode).toBe(0);
  expect(answerStartAtLoginArgument('background', unchanging)).toEqual(leftRegistered);
  expect(registry.readCommand('OpenKnowledge Cloud')).toBe(`"${loginItem.executable}"`);
});

test('on Windows each Start at login change and subsequent status reflect the command held by Electron', () => {
  const registry = windowsRegistry();
  const productName = 'OpenKnowledge Cloud';
  const executable = 'C:\\Program Files\\OpenKnowledge Cloud\\OpenKnowledge Cloud.exe';
  checkWindowsLoginChanges(
    executable,
    (value) =>
      answerStartAtLoginArgument(value, {
        executable,
        productName,
        loginItems: registry.api,
      }),
    () => registry.readCommand(productName),
  );
});

test('on Windows an enabled entry for the same executable that matches neither command has no confirmed mode', () => {
  const registry = windowsRegistry();
  const productName = 'OpenKnowledge Cloud';
  const executable = 'C:\\Program Files\\OpenKnowledge Cloud\\OpenKnowledge Cloud.exe';
  registry.entries.set(productName, { path: executable.toLowerCase(), args: [] });
  const loginItem = {
    executable,
    productName,
    loginItems: { ...registry.api, setLoginItemSettings: () => {} },
  };

  expect.soft(answerStartAtLoginArgument('status', loginItem)).toEqual({
    exitCode: 0,
    line: JSON.stringify({ system: 'registered' }),
  });
  expect(answerStartAtLoginArgument('app', loginItem)).toEqual({
    exitCode: 1,
    line: JSON.stringify({
      system: 'registered',
      error: { description: 'the system left it registered' },
    }),
  });
});
