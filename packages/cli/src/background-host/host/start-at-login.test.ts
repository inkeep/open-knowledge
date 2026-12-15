import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { linuxAutostartPath } from '@inkeep/openknowledge-core/server';
import { expect, onTestFinished, test } from 'vitest';
import {
  createStartAtLoginOperation,
  linuxAutostartForTests,
  windowsAppExecutableForTests,
} from './start-at-login.ts';

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'on Linux a login entry that cannot be removed refuses Off, keeps the earlier choice and still reads as registered',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'ok-start-at-login-linux-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const target = {
      executable: '/opt/OpenKnowledge Cloud/openknowledge-cloud',
      productName: 'OpenKnowledge Cloud',
      linuxExecutableName: 'openknowledge-cloud',
      env: { XDG_CONFIG_HOME: join(root, 'config') },
    };
    const operation = createStartAtLoginOperation({
      paths: { dataDir: join(root, 'background') },
      registration: linuxAutostartForTests(target),
      iconOn: async () => true,
      changed: () => {},
      record: () => {},
    });

    expect(await operation.change('app')).toEqual({
      kind: 'changed',
      answer: { chosen: 'app', system: 'registered' },
    });

    const autostart = dirname(linuxAutostartPath(target));
    chmodSync(autostart, 0o555);
    onTestFinished(() => chmodSync(autostart, 0o755));

    expect(await operation.change('off')).toMatchObject({
      kind: 'refused',
      reason: 'system_refused',
    });
    expect(await operation.read()).toEqual({ chosen: 'app', system: 'registered' });
  },
);

type WindowsProgramPlan = Record<string, { readonly line?: string; readonly exit: number }>;

function windowsAppStandIn(plan: WindowsProgramPlan) {
  const root = mkdtempSync(join(tmpdir(), 'ok-start-at-login-windows-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const planFile = join(root, 'plan.json');
  const asked = join(root, 'asked.log');
  const program = join(root, 'app-stand-in.mjs');
  writeFileSync(planFile, JSON.stringify(plan));
  writeFileSync(asked, '');
  writeFileSync(
    program,
    `import { appendFileSync, readFileSync } from 'node:fs';
const value = process.argv[2];
appendFileSync(${JSON.stringify(asked)}, value + '\\n');
const step = JSON.parse(readFileSync(${JSON.stringify(planFile)}, 'utf8'))[value];
if (step.line !== undefined) process.stdout.write(step.line + '\\n');
process.exitCode = step.exit;
`,
  );
  const operation = createStartAtLoginOperation({
    paths: { dataDir: join(root, 'background') },
    registration: windowsAppExecutableForTests({
      file: process.execPath,
      args: [program],
      env: { PATH: process.env.PATH },
    }),
    iconOn: async () => true,
    changed: () => {},
    record: () => {},
  });
  return {
    operation,
    plan: (next: WindowsProgramPlan) => writeFileSync(planFile, JSON.stringify(next)),
    asked: () =>
      readFileSync(asked, 'utf8')
        .split('\n')
        .filter((line) => line !== ''),
  };
}

const registered = (starts?: 'background' | 'app') => ({
  line: JSON.stringify({ system: 'registered', ...(starts === undefined ? {} : { starts }) }),
  exit: 0,
});

test('on Windows a switch between on modes that goes unanswered is decided by the mode the Run value then starts', async () => {
  const standIn = windowsAppStandIn({
    '--start-at-login=background': registered(),
    '--start-at-login=app': { exit: 0 },
    '--start-at-login=status': registered('background'),
  });

  expect(await standIn.operation.change('background')).toEqual({
    kind: 'changed',
    answer: { chosen: 'background', system: 'registered' },
  });
  expect(await standIn.operation.change('app')).toMatchObject({
    kind: 'refused',
    reason: 'system_refused',
  });
  expect(await standIn.operation.read()).toEqual({ chosen: 'background', system: 'registered' });

  standIn.plan({
    '--start-at-login=app': { exit: 0 },
    '--start-at-login=status': registered('app'),
  });
  expect(await standIn.operation.change('app')).toEqual({
    kind: 'changed',
    answer: { chosen: 'app', system: 'registered' },
  });
  expect(standIn.asked()).toEqual([
    '--start-at-login=background',
    '--start-at-login=app',
    '--start-at-login=status',
    '--start-at-login=status',
    '--start-at-login=app',
    '--start-at-login=status',
  ]);
});

test('on Windows an unanswered change keeps the earlier choice when the registered command matches neither mode', async () => {
  const standIn = windowsAppStandIn({
    '--start-at-login=app': { exit: 0 },
    '--start-at-login=status': registered(),
  });

  expect(await standIn.operation.change('app')).toEqual({
    kind: 'unconfirmed',
    message:
      'It is not known whether Start at login changed: the program that changes it answered in a form that could not be read. Read it again to see what the system has.',
  });
  expect(await standIn.operation.read()).toEqual({ chosen: 'off', system: 'registered' });
  expect(standIn.asked()).toEqual([
    '--start-at-login=app',
    '--start-at-login=status',
    '--start-at-login=status',
  ]);
});
