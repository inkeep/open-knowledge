import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { signAsync } from '@electron/osx-sign';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import signSqlite from './sign-sqlite.mjs';

vi.mock(import('@electron/osx-sign'), () => ({ signAsync: vi.fn() }));

const MISSING_TIMESTAMP = 'A timestamp was expected but was not found';
const UNAVAILABLE_TIMESTAMP_SERVICE = 'The timestamp service is not available';

beforeEach(() => {
  vi.useFakeTimers({
    now: 0,
    toFake: ['Date', 'setTimeout', 'clearTimeout'],
    fakeNodeBuiltins: true,
  });
});

afterEach(() => {
  vi.useRealTimers();
  signAsync.mockReset();
});

function packagedApp(onTestFinished) {
  const root = mkdtempSync(join(tmpdir(), 'ok-sqlite-sign-retry-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const app = join(root, 'Fixture.app');
  const target = { platform: 'darwin', runtime: 'electron', arch: 'arm64', abi: '148' };
  const bindings = [
    ['cli/dist/sqlite-native', 'cli'],
    ['app.asar.unpacked/node_modules/@inkeep/openknowledge-sqlite-storage/native', 'storage'],
  ].map(([relative, name]) => {
    const directory = join(app, 'Contents/Resources', relative, 'darwin-arm64-electron-148');
    mkdirSync(directory, { recursive: true });
    const binary = join(directory, 'better_sqlite3.node');
    const manifest = join(directory, 'manifest.json');
    writeFileSync(binary, `unsigned ${name}`);
    writeFileSync(manifest, JSON.stringify({ ...target, sha256: 'unsigned' }));
    return { binary, manifest, name };
  });
  return { app, bindings };
}

function codesignError(target, stderr) {
  const cmd = `codesign --sign Fixture --force --timestamp ${target}`;
  return Object.assign(new Error(`Command failed: ${cmd}\n${stderr}\n`), { cmd });
}

async function signWithClock(signingOptions, sign) {
  const attemptTimes = [];
  signAsync.mockImplementation(async (options) => {
    attemptTimes.push(Date.now());
    return sign(options, attemptTimes.length);
  });
  const signing = signSqlite(signingOptions)
    .then(
      () => 'signed',
      (error) => error,
    )
    .then((outcome) => ({ outcome, settledAt: Date.now() }));
  await vi.dynamicImportSettled();
  await vi.runAllTimersAsync();
  return { ...(await signing), attemptTimes };
}

test.for([
  {
    scenario: 'a missing timestamp',
    diagnostics: [MISSING_TIMESTAMP],
    expectedStarts: [0, 30_000],
  },
  {
    scenario: 'an unavailable timestamp service on a nested locale pack',
    nestedResource: 'ta_MASCULINE.lproj/locale.pak',
    diagnostics: [UNAVAILABLE_TIMESTAMP_SERVICE],
    expectedStarts: [0, 30_000],
  },
  {
    scenario: 'two timestamp failures',
    diagnostics: [MISSING_TIMESTAMP, UNAVAILABLE_TIMESTAMP_SERVICE],
    expectedStarts: [0, 30_000, 90_000],
  },
])(
  'recovers from $scenario with current manifests and per-file entitlements',
  async ({ diagnostics, expectedStarts, nestedResource }, { onTestFinished }) => {
    const { app, bindings } = packagedApp(onTestFinished);
    writeFileSync(
      join(app, 'Contents/Info.plist'),
      '<plist version="1.0"><dict><key>CFBundleExecutable</key><string>Fixture</string></dict></plist>',
    );
    const mainExecutable = join(app, 'Contents/MacOS/Fixture');
    const ancillaryExecutable = join(app, 'Contents/MacOS/sidecar');
    const fileOptions = () => ({
      hardenedRuntime: true,
      entitlements: ['com.apple.security.cs.allow-jit'],
    });
    let seal;
    const { outcome, attemptTimes } = await signWithClock(
      { app, optionsForFile: fileOptions },
      (options, attempt) => {
        for (const { binary, name } of bindings) {
          options.optionsForFile(binary);
          writeFileSync(binary, `signed ${name} on pass ${attempt}`);
        }
        const main = options.optionsForFile(mainExecutable);
        const ancillary = options.optionsForFile(ancillaryExecutable);
        if (attempt <= diagnostics.length) {
          const target = nestedResource ? join(app, 'Contents/Resources', nestedResource) : app;
          options.optionsForFile(target);
          throw codesignError(target, `${target}: ${diagnostics[attempt - 1]}.`);
        }
        const outer = options.optionsForFile(options.app);
        seal = {
          main,
          ancillary,
          outer,
          hashes: bindings.map(({ manifest }) => JSON.parse(readFileSync(manifest, 'utf8')).sha256),
        };
      },
    );

    expect(outcome).toBe('signed');
    expect(attemptTimes).toEqual(expectedStarts);
    expect(seal).toEqual({
      main: fileOptions(),
      ancillary: { ...fileOptions(), entitlements: [] },
      outer: fileOptions(),
      hashes: bindings.map(({ name }) =>
        createHash('sha256')
          .update(`signed ${name} on pass ${expectedStarts.length}`)
          .digest('hex'),
      ),
    });
  },
);

test('rethrows the last timestamp error after three signing attempts', async () => {
  const app = '/Fixture.app';
  const errors = [];
  const { outcome, attemptTimes, settledAt } = await signWithClock({ app }, () => {
    const error = codesignError(app, `${app}: ${UNAVAILABLE_TIMESTAMP_SERVICE}.`);
    errors.push(error);
    throw error;
  });

  expect(attemptTimes).toEqual([0, 30_000, 90_000]);
  expect(outcome).toBe(errors[2]);
  expect(settledAt).toBe(90_000);
});

test('rethrows an unrelated signing error immediately even when the command includes --timestamp', async () => {
  const app = '/Fixture.app';
  const error = codesignError(app, `${app}: errSecInternalComponent`);
  const { outcome, attemptTimes, settledAt } = await signWithClock({ app }, () => {
    throw error;
  });

  expect(outcome).toBe(error);
  expect(attemptTimes).toEqual([0]);
  expect(settledAt).toBe(0);
});

test('rethrows a missing entitlements error when paths contain a timestamp diagnostic', async () => {
  const checkout = `/checkout/${UNAVAILABLE_TIMESTAMP_SERVICE}`;
  const app = `${checkout}/Fixture.app`;
  const target = `${app}/Contents/MacOS/Fixture: ${UNAVAILABLE_TIMESTAMP_SERVICE}`;
  const errors = [];
  const { outcome, attemptTimes, settledAt } = await signWithClock({ app }, () => {
    const error = codesignError(target, `${checkout}/absent.plist: cannot read entitlement data`);
    errors.push(error);
    throw error;
  });

  expect(attemptTimes).toEqual([0]);
  expect(outcome).toBe(errors[0]);
  expect(settledAt).toBe(0);
});

test('rethrows an unrelated second failure without a third signing attempt', async () => {
  const app = '/Fixture.app';
  const timestampError = codesignError(app, `${app}: ${MISSING_TIMESTAMP}.`);
  const unrelatedError = codesignError(app, `${app}: errSecInternalComponent`);
  const { outcome, attemptTimes, settledAt } = await signWithClock({ app }, (_, attempt) => {
    throw attempt === 1 ? timestampError : unrelatedError;
  });

  expect(outcome).toBe(unrelatedError);
  expect(attemptTimes).toEqual([0, 30_000]);
  expect(settledAt).toBe(30_000);
});

async function expectTerminalCodesignFailure(app, args, stderr) {
  const cmd = ['codesign', ...args].join(' ');
  const errors = [];
  const { outcome, attemptTimes, settledAt } = await signWithClock({ app }, () => {
    const error = Object.assign(new Error(`Command failed: ${cmd}\n${stderr}\n`), {
      cmd,
      code: 1,
      killed: false,
      signal: null,
    });
    errors.push(error);
    throw error;
  });

  expect.soft(outcome).toBe(errors[0]);
  expect(attemptTimes).toEqual([0]);
  expect(settledAt).toBe(0);
}

test('rethrows verification and display failures even with timestamp diagnostics in stderr', async () => {
  const app = '/Fixture.app';
  const file = `${app}/Contents/MacOS/Fixture: ${UNAVAILABLE_TIMESTAMP_SERVICE}`;
  const verify = ['--verify', '--deep', '--strict', '--verbose=2', app];
  const stderr = [
    `${app}: invalid signature (code or signature have been modified)`,
    `In subcomponent: ${file}`,
  ].join('\n');
  await expectTerminalCodesignFailure(app, verify, stderr);
  await expectTerminalCodesignFailure(app, verify, `${app}: ${UNAVAILABLE_TIMESTAMP_SERVICE}.`);
  await expectTerminalCodesignFailure(
    app,
    ['--display', '--entitlements', ':-', app],
    `${app}: ${MISSING_TIMESTAMP}.`,
  );
});

test('requires a complete timestamp diagnostic for the signing operand', async () => {
  const app = '/Fixture.app';
  const target = `${app}/Contents/MacOS/Fixture`;
  const otherPath = `${app}/Contents/Resources/Other.plist`;
  const sign = ['--sign', 'Fixture', '--force', '--timestamp', '--entitlements', otherPath, target];
  const stderr = [`${target}: errSecInternalComponent`, `${otherPath}: ${MISSING_TIMESTAMP}.`].join(
    '\n',
  );
  await expectTerminalCodesignFailure(app, sign, stderr);
  await expectTerminalCodesignFailure(
    app,
    sign,
    `${target}: ${MISSING_TIMESTAMP}. Additional details follow.`,
  );
});
