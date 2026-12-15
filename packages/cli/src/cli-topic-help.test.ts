import { spawnSync } from 'node:child_process';
import { mkdirSync, realpathSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createTempDirFactory } from '../../../test-support/temp-dir.test-helper.ts';
import { testHomeEnvironment } from '../../../test-support/test-home-environment.test-helper.ts';
import { createCliSourceLayout } from '../tests/support/cli-source-layout.test-helper.ts';

const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
const makeTempDir = createTempDirFactory(afterAll);
const topics = [
  { topic: 'preview', usage: /^Usage: openknowledge preview\b/m },
  { topic: 'mcp', usage: /^Usage: openknowledge mcp\b/m },
];
const rootUsage = /^Usage: openknowledge \[options\]/m;

let sandbox: string;

beforeAll(() => {
  sandbox = realpathSync(makeTempDir('ok-cli-topic-help-'));
  createCliSourceLayout(sandbox);
  mkdirSync(join(sandbox, 'work'));
  mkdirSync(join(sandbox, 'home'));
});

function runLauncher(
  args: readonly string[],
  brainEntryPresent: boolean,
  channel: 'stable' | 'beta' | 'cloud' = 'stable',
) {
  const source = join(sandbox, 'cli', 'src');
  const launcher = join(source, 'dist', 'cli.mjs');
  const brainEntry = join(source, 'project', 'openknowledge.mjs');
  const home = join(sandbox, 'home');
  if (brainEntryPresent) {
    mkdirSync(dirname(brainEntry), { recursive: true });
    symlinkSync(join(source, 'brain-cli.ts'), brainEntry, 'file');
  }
  try {
    expect(statSync(brainEntry, { throwIfNoEntry: false }) !== undefined).toBe(brainEntryPresent);
    const result = spawnSync(process.execPath, [launcher, ...args], {
      cwd: join(sandbox, 'work'),
      encoding: 'utf8',
      env: testHomeEnvironment({
        home,
        launchingHome: home,
        environment: {
          SystemRoot: process.env.SystemRoot,
          CODEX_HOME: home,
          TMPDIR: sandbox,
          TEMP: sandbox,
          TMP: sandbox,
          DO_NOT_TRACK: '1',
          GIT_CEILING_DIRECTORIES: sandbox,
          NODE_DISABLE_COMPILE_CACHE: '1',
          NODE_OPTIONS: `--conditions=@inkeep/source --import=${tsx}`,
          NO_COLOR: '1',
          OK_FORCE_BROWSER: '1',
          OK_NO_BACKGROUND_HOST: '1',
          OK_SINGLE_FILE_NO_OPEN: '1',
          OPENKNOWLEDGE_CHANNEL: channel,
          OPENKNOWLEDGE_RECLAIM_DISABLE: '1',
        },
      }),
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 25_000,
    });
    expect(result.error, result.stderr).toBeUndefined();
    expect(result.signal, result.stderr).toBeNull();
    expect(result.status, result.stderr).toBeTypeOf('number');
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  } finally {
    if (brainEntryPresent) unlinkSync(brainEntry);
  }
}

for (const entry of ['missing', 'present']) {
  describe(`CLI help with the brain entry ${entry}`, () => {
    const brainEntryPresent = entry === 'present';

    test.for(topics)('shows command help for help $topic', ({ topic, usage }) => {
      const { status, stdout, stderr } = runLauncher(['help', topic], brainEntryPresent);
      expect(status, stderr).toBe(0);
      expect(stdout).toMatch(usage);
    });

    test.for(topics)('shows command help for $topic --help', ({ topic, usage }) => {
      const { status, stdout, stderr } = runLauncher([topic, '--help'], brainEntryPresent);
      expect(status, stderr).toBe(0);
      expect(stdout).toMatch(usage);
    });

    test('keeps the brain topic help with the brain CLI', () => {
      const { status, stdout, stderr } = runLauncher(['help', 'exec'], brainEntryPresent);
      if (brainEntryPresent) {
        expect(status, stderr).toBe(0);
        expect(stdout).toMatch(/^Usage: openknowledge exec\b/m);
      } else {
        expect(status, stderr).toBe(69);
        expect(stderr).toMatch(/project[\\/]openknowledge\.mjs\b/);
        expect(stderr).toMatch(/\breinstall\b/i);
      }
    });

    test('shows root help for bare help', () => {
      const { status, stdout, stderr } = runLauncher(['help'], brainEntryPresent);
      expect(status, stderr).toBe(0);
      expect(stdout).toMatch(rootUsage);
      expect(stdout).toMatch(/^\s+preview\s{2,}/m);
    });

    test('reports a usage error for help --bogus', () => {
      const { status, stderr } = runLauncher(['help', '--bogus'], brainEntryPresent);
      expect(status, stderr).toBe(brainEntryPresent ? 64 : 1);
      expect(stderr).toMatch(brainEntryPresent ? rootUsage : /^error: unknown option .*--bogus/m);
    });
  });
}

test.for(['help', '--help', '-h'])(
  'shows launch and Markdown-file examples in root help for %s',
  (option) => {
    const { status, stdout, stderr } = runLauncher([option], true);
    expect(status, stderr).toBe(0);
    expect(stdout).toMatch(rootUsage);
    expect(stdout).toMatch(/^ {2}exec /m);
    const examples = stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith('openknowledge '));
    expect(examples).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^openknowledge\s+Launch the desktop app\b/),
        expect.stringMatching(/^openknowledge\s+notes\.md(?:\s|$)/),
        expect.stringMatching(/^openknowledge\s+\.\/specs\/foo\/SPEC\.md(?:\s|$)/),
      ]),
    );
  },
);

test.for([
  { channel: 'beta', command: 'openknowledge-beta' },
  { channel: 'cloud', command: 'openknowledge-cloud' },
] as const)('names the $channel command in npm root help examples', ({ channel, command }) => {
  const { status, stdout, stderr } = runLauncher(['--help'], true, channel);
  expect(status, stderr).toBe(0);
  expect(stdout).toMatch(/^ {2}exec /m);
  expect(stdout).toMatch(new RegExp(`^Usage: ${command} \\[options\\]`, 'm'));
  expect(stdout).toMatch(new RegExp(`^ {2}${command}\\s+notes\\.md(?:\\s|$)`, 'm'));
  expect(stdout).not.toMatch(/^ {2}openknowledge /m);
});

test('shows preview topic help with root options around help', () => {
  const { status, stdout, stderr } = runLauncher(
    ['--no-color', 'help', '--log-level', 'debug', 'preview'],
    true,
  );
  expect(status, stderr).toBe(0);
  expect(stdout).toMatch(/^Usage: openknowledge preview\b/m);
});

test.for(['extra', '--bogus'])('rejects a trailing %s after help preview', (token) => {
  const { status, stderr } = runLauncher(['help', 'preview', token], false);
  expect(status).not.toBe(0);
  expect(stderr).toMatch(/^error: /m);
});

test('shows preview topic help beside a file named help', () => {
  const cwd = makeTempDir('ok-cli-help-file-');
  writeFileSync(join(cwd, 'help'), '');
  const { status, stdout, stderr } = runLauncher(['--cwd', cwd, 'help', 'preview'], false);
  expect(status, stderr).toBe(0);
  expect(stdout).toMatch(/^Usage: openknowledge preview\b/m);
});

test('omits npm launch examples from desktop root help', ({ onTestFinished }) => {
  const appArchive = join(sandbox, 'app.asar');
  writeFileSync(appArchive, '', { flag: 'wx' });
  onTestFinished(() => unlinkSync(appArchive));

  const { status, stdout, stderr } = runLauncher(['--help'], true);
  expect(status, stderr).toBe(0);
  expect(stdout).toMatch(rootUsage);
  expect(stdout).toContain('get_device');
  expect(stdout).not.toMatch(/^ {2}openknowledge notes\.md\b/m);
});

test('omits npm launch examples from brain topic help', () => {
  const { status, stdout, stderr } = runLauncher(['exec', '--help'], true);
  expect(status, stderr).toBe(0);
  expect(stdout).toMatch(/^Usage: openknowledge exec\b/m);
  expect(stdout).not.toMatch(/^ {2}openknowledge notes\.md\b/m);
});

test('omits npm launch examples from root usage errors', () => {
  const { status, stderr } = runLauncher(['help', '--bogus'], true);
  expect(status).toBe(64);
  expect(stderr).toMatch(rootUsage);
  expect(stderr).not.toMatch(/^ {2}openknowledge notes\.md\b/m);
});
