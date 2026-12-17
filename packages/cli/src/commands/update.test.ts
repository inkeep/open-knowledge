import { expect, test } from 'vitest';
import { ossInstall } from '../brain/oss-install.test-helper.ts';
import { type CloudUpdateDeps, cloudUpdateCommand } from './update.ts';
import { updateWithAppClosed } from './update-next-step.ts';

async function run(
  installKind: NonNullable<CloudUpdateDeps['installKind']>,
  answer: Awaited<ReturnType<NonNullable<Parameters<typeof cloudUpdateCommand>[0]['request']>>> = {
    kind: 'update',
    report: { current: '1.0.0', available: null, action: 'up-to-date', channel: 'cloud' },
  },
  version = '1.2.3',
  args: string[] = [],
) {
  const out: string[] = [];
  const err: string[] = [];
  let requested = 0;
  const command = cloudUpdateCommand({
    home: '/nowhere',
    out: (text) => out.push(text),
    err: (text) => err.push(text),
    installKind,
    version,
    request: async () => {
      requested++;
      return answer;
    },
  });
  command.exitOverride();
  const exit = await command.parseAsync(args, { from: 'user' }).then(
    () => 0,
    (error: { exitCode?: number }) => error.exitCode ?? -1,
  );
  return { exit, out: out.join(''), err: err.join(''), requested };
}

test.each([
  ['latest', '1.2.3'],
  ['beta', '1.3.0-beta.4'],
])('npm update gives the @%s reinstall command for the standalone CLI', async (tag, version) => {
  const text = await run(async () => 'cli', undefined, version);
  const json = await run(async () => 'cli', undefined, version, ['--check', '--format', 'json']);

  expect(text).toMatchObject({ exit: 69, out: '', requested: 0 });
  expect(json).toMatchObject({ exit: 69, err: '', requested: 0 });
  expect(text.err).toContain(`\`npm install -g @inkeep/openknowledge@${tag}\``);
  const payload: unknown = JSON.parse(json.out);
  expect(payload).toHaveProperty('error.message', text.err.trimEnd());
  expect.soft(text.err).toMatch(/\bstandalone CLI\b/i);
  expect.soft(payload).toHaveProperty('error.code', 'cli-package-managed');
  expect(text.err).not.toMatch(/\bno [^.\n]*\bapp is installed\b/i);
});

test('with an app install, update goes to the host that answers for the app', async () => {
  const result = await run(async () => 'app');
  expect(result.exit).toBe(0);
  expect(result.requested).toBe(1);
  expect(result.out).toContain('is up to date');
});

test.each([
  [[], 'openknowledge update'],
  [['--check'], 'openknowledge update --check'],
])('with the app closed, update %j says to open the app and run it again', async (args, again) => {
  const err: string[] = [];
  const command = cloudUpdateCommand({
    home: '/nowhere',
    out: () => undefined,
    err: (text) => err.push(text),
    installKind: async () => 'app',
    request: async () => ({ kind: 'no-app' }),
  });
  command.exitOverride();
  await expect(command.parseAsync(args, { from: 'user' })).rejects.toMatchObject({
    exitCode: 69,
  });
  expect(err.join('')).toBe(
    `Open OpenKnowledge, then run \`${again}\` again, or download the latest version from https://openknowledge.ai/download.\n`,
  );
});

test.each([[[]], [['--check']]])(
  'a running background process that says no app is running gets the same answer as no process, for update %j',
  async (args) => {
    const check = args.includes('--check');
    const answers = {
      none: { kind: 'no-app' },
      marked: {
        kind: 'update',
        report: {
          current: 'unknown',
          available: null,
          action: 'failed',
          channel: 'cloud',
          message: updateWithAppClosed(check),
          appClosed: true,
        },
      },
    } as const;
    const outcome = async (answer: (typeof answers)[keyof typeof answers], ...flags: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const command = cloudUpdateCommand({
        home: '/nowhere',
        out: (text) => out.push(text),
        err: (text) => err.push(text),
        installKind: async () => 'app',
        request: async () => answer,
      });
      command.exitOverride();
      const exit = await command.parseAsync([...args, ...flags], { from: 'user' }).then(
        () => 0,
        (error: { exitCode?: number }) => error.exitCode ?? -1,
      );
      return { exit, out: out.join(''), err: err.join('') };
    };
    const json = await outcome(answers.marked, '--format', 'json');
    expect(json.exit).toBe(69);
    expect(JSON.parse(json.out).error.code).toBe('app-not-running');
    expect(json).toEqual(await outcome(answers.none, '--format', 'json'));
    expect(await outcome(answers.marked, '--json')).toEqual(json);
    expect(await outcome(answers.marked)).toEqual(await outcome(answers.none));
  },
);

test('an app that did not answer in time keeps its own JSON code and says it may still be updating', async () => {
  const text = await run(async () => 'app', { kind: 'timeout' });
  expect(text.exit).toBe(69);
  expect(text.err).toContain('may still be checking for or installing an update');
  expect(text.err).toContain('openknowledge update --check');
  const out: string[] = [];
  const json = cloudUpdateCommand({
    home: '/nowhere',
    out: (line) => out.push(line),
    err: () => undefined,
    installKind: async () => 'app',
    request: async () => ({ kind: 'timeout' }),
  });
  json.exitOverride();
  await expect(json.parseAsync(['--format', 'json'], { from: 'user' })).rejects.toMatchObject({
    exitCode: 69,
  });
  expect(JSON.parse(out.join(''))).toMatchObject({ error: { code: 'app-update-timeout' } });
});

test.each([
  ['blocked', 'local-connection-blocked', 'nothing ran'],
  ['permission-denied', 'cloud-token-permission-denied', 'safety check'],
] as const)(
  'a %s answer from the app is explained in text and JSON, without retry advice',
  async (kind, code, says) => {
    const result = await run(async () => 'app', { kind });
    expect(result.exit).toBe(69);
    expect(result.err).toContain(says);
    expect(result.err).not.toMatch(/did not answer|Check for Updates/);
    const out: string[] = [];
    const json = cloudUpdateCommand({
      home: '/nowhere',
      out: (text) => out.push(text),
      err: () => undefined,
      installKind: async () => 'app',
      request: async () => ({ kind }),
    });
    json.exitOverride();
    await expect(json.parseAsync(['--format', 'json'], { from: 'user' })).rejects.toMatchObject({
      exitCode: 69,
    });
    expect(JSON.parse(out.join(''))).toMatchObject({
      error: { code, message: expect.stringContaining(says) },
    });
  },
);

test('on Windows, a permission-denied answer warns that an earlier app may already have acted on the update request, which reached it before its proof was checked', async ({
  onTestFinished,
}) => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  if (platform === undefined) throw new Error('process.platform has no descriptor');
  onTestFinished(() => {
    Object.defineProperty(process, 'platform', platform);
  });
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });

  const result = await run(async () => 'app', { kind: 'permission-denied' });

  expect(result.exit).toBe(69);
  expect(result.err).toContain(
    'Its answer was not used, though an earlier version of the app may already have acted on the request.',
  );
  expect(result.err).not.toMatch(/nothing (ran|was sent)/);
});

async function runSequence(
  answers: Awaited<ReturnType<NonNullable<Parameters<typeof cloudUpdateCommand>[0]['request']>>>[],
) {
  const out: string[] = [];
  const err: string[] = [];
  let requested = 0;
  const command = cloudUpdateCommand({
    home: '/nowhere',
    out: (text) => out.push(text),
    err: (text) => err.push(text),
    installKind: async () => 'app',
    request: async () => answers[requested++] ?? { kind: 'unavailable' },
  });
  command.exitOverride();
  const exit = await command.parseAsync(['--format', 'json'], { from: 'user' }).then(
    () => 0,
    (error: { exitCode?: number }) => error.exitCode ?? -1,
  );
  return { exit, out: out.join(''), err: err.join(''), requested };
}

test('an update refused as ending is sent once more and answered', async () => {
  const result = await runSequence([
    { kind: 'ending' },
    {
      kind: 'update',
      report: { current: '1.0.0', available: null, action: 'up-to-date', channel: 'cloud' },
    },
  ]);
  expect(result.exit).toBe(0);
  expect(result.requested).toBe(2);
  expect(JSON.parse(result.out).action).toBe('up-to-date');
});

test('an update refused as ending on its second try reports that it did not run', async () => {
  const result = await runSequence([{ kind: 'ending' }, { kind: 'ending' }]);
  expect(result.exit).toBe(69);
  expect(result.requested).toBe(2);
  expect(JSON.parse(result.out)).toEqual({
    error: {
      code: 'host-stopping',
      message:
        'OpenKnowledge was ending, so it did not run the update. Run `openknowledge update` again in a moment.',
    },
  });
});

test('an update refused as ending whose second try finds the app closed says to open it', async () => {
  const result = await runSequence([{ kind: 'ending' }, { kind: 'no-app' }]);
  expect(result.exit).toBe(69);
  expect(result.requested).toBe(2);
  expect(JSON.parse(result.out).error.code).toBe('app-not-running');
});

test.each([
  ['device', undefined],
  ['configured', 'https://s.example'],
] as const)(
  'a %s self-managed install refuses updates without contacting a broker',
  async (_, origin) => {
    const helpFor = () =>
      cloudUpdateCommand({
        home: '/nowhere',
        out: () => {},
        err: () => {},
        version: '0.0.0-unknown',
      }).helpInformation();
    expect(helpFor()).toMatch(/download[\s\S]*--check/);
    ossInstall(origin);
    expect(helpFor()).not.toMatch(/--check|download/);
    for (const check of [false, true]) {
      const args = check ? ['--check'] : [];
      const report = await run(async () => 'app', undefined, '0.0.0-unknown', [
        ...args,
        '--format',
        'json',
      ]);
      expect(report).toMatchObject({ exit: 69, requested: 0, err: '' });
      const message = 'Rebuild from newer source and reopen the app.';
      expect(JSON.parse(report.out)).toEqual({
        error: { code: 'app-update-unsupported', message },
      });
      expect(report.out).not.toMatch(/download|npm install/);
      expect(updateWithAppClosed(check)).toBe(message);
      expect(await run(async () => 'app', undefined, '0.0.0-unknown', args)).toEqual({
        exit: 69,
        requested: 0,
        out: '',
        err: message + '\n',
      });
    }
  },
);

test.each([
  ['bad-request', 'app-update-unsupported'],
  ['invalid-response', 'app-update-invalid-response'],
] as const)('a vendor app answering %s gives manual update guidance', async (kind, code) => {
  const result = await run(async () => 'app', { kind }, '1.2.3', ['--format', 'json']);
  expect(result).toMatchObject({ exit: 69, requested: 1, err: '' });
  expect(JSON.parse(result.out).error).toMatchObject({
    code,
    message: expect.stringContaining('https://openknowledge.ai/download'),
  });
});
