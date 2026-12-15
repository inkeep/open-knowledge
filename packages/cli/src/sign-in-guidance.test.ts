import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadFederatedMcpFetch } from '@inkeep/openknowledge-server/brain-mcp';
import { connectFetchMcpClient } from '@inkeep/openknowledge-server/testing';
import { expect, onTestFinished, test, vi } from 'vitest';
import { signInAvailable, terminalSignInAdvice } from './brain/sign-in-advice.ts';
import { runBrainCli } from './brain-cli.ts';
import { lookupFolderSyncName } from './commands/folder-sync-name.ts';
import { runCloudUpload } from './commands/upload.ts';
import { createSqliteBrains } from './mcp/brain/sqlite-bridge/brains.ts';
import { createCloudBrains } from './mcp/brain/sqlite-bridge/cloud.ts';

function signedOutHome(channel: 'beta' | undefined) {
  const home = mkdtempSync(join(tmpdir(), 'ok-sign-in-guidance-'));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', channel);
  vi.stubEnv('OK_LOCAL_DEV_PROFILE', undefined);
  return home;
}

async function signedOutBrainList(home: string) {
  const brains = createSqliteBrains({
    startupCwd: home,
    brainsRoot: join(home, 'brains'),
    cloud: createCloudBrains({ home, openSignIn: async () => false }),
  });
  onTestFinished(() => brains.close());
  const serve = await loadFederatedMcpFetch('0.0.0');
  const client = await connectFetchMcpClient(
    'https://bridge.invalid/mcp',
    async (url, init) => {
      const request = new Request(url, init);
      return serve(request, await request.clone().json(), brains);
    },
    { era: 'modern' },
  );
  onTestFinished(() => client.close());
  const result = await client.callTool({ name: 'brains', arguments: { op: { kind: 'list' } } });
  expect(result.isError).not.toBe(true);
  expect(result.structuredContent).toMatchObject({ brains: [] });
  const notices = result.structuredContent?.notices;
  expect(notices).toContainEqual(expect.stringContaining('not signed in to OpenKnowledge Cloud'));
  const cloudNotices = (notices as string[]).filter((notice) =>
    notice.includes('not signed in to OpenKnowledge Cloud'),
  );
  expect(cloudNotices).toHaveLength(1);
  return cloudNotices[0];
}

const npmLogin = /\bopenknowledge\s+login\b/;
const betaDesktopLogin = /\bopenknowledge-beta\s+login\b/;
const betaSelection = /\bOPENKNOWLEDGE_CHANNEL\b[`"']?\s*(?:=\s*|(?:set\s+)?to\s+)[`"']?beta\b/i;
const releaseVersion = '1.2.3-beta.1';

async function runBetaCli(home: string, argv: string[]) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const exit = await runBrainCli(argv, {
    home,
    cwd: home,
    env: { OPENKNOWLEDGE_CHANNEL: 'beta', OK_RELEASE_VERSION: releaseVersion },
    io: { out: (text) => stdout.push(text), err: (text) => stderr.push(text) },
  });
  expect(exit, stderr.join('')).toBe(0);
  return stdout.join('');
}

async function betaLoginHelp() {
  const home = signedOutHome('beta');
  for (const [editionHome, verdict] of [
    ['.openknowledge', 'update-desktop'],
    ['.openknowledge-beta', 'tools-diverged'],
  ]) {
    const state = join(home, editionHome, 'cloud-cli');
    mkdirSync(state, { recursive: true });
    writeFileSync(
      join(state, 'compatibility.json'),
      JSON.stringify({ origin: null, appVersion: releaseVersion, verdict }),
    );
  }
  const help = await runBetaCli(home, ['login', '--help']);
  expect(help).toContain('OpenKnowledge Cloud runs a newer major');
  expect(help).toContain('Sign this CLI in to OpenKnowledge Cloud');
  return help;
}

test('offers npm terminal login when a signed-out brain list cannot open the app', async () => {
  const notice = await signedOutBrainList(signedOutHome(undefined));
  expect(notice).toMatch(npmLogin);
});

test('explains how to keep Beta selected when following the brain list sign-in advice', async () => {
  const notice = await signedOutBrainList(signedOutHome('beta'));
  expect.soft(notice).toMatch(npmLogin);
  expect.soft(notice).toMatch(betaSelection);
  expect(notice).not.toMatch(betaDesktopLogin);
});

test('offers the installed npm login and Beta selection in signed-out version recovery', async () => {
  const stdout = await runBetaCli(signedOutHome('beta'), ['version', '--format', 'json']);
  const report: unknown = JSON.parse(stdout);
  expect(report).toMatchObject({
    app: { version: releaseVersion },
    cloud: { origin: null },
    message: expect.stringContaining('Sign in to OpenKnowledge Cloud'),
  });
  expect.soft(report).toMatchObject({ message: expect.stringMatching(npmLogin) });
  expect.soft(report).toMatchObject({ message: expect.stringMatching(betaSelection) });
  expect(report).not.toMatchObject({ message: expect.stringMatching(betaDesktopLogin) });
});

test('shows the installed npm command in Beta login help usage', async () => {
  expect(await betaLoginHelp()).toMatch(/^Usage:\s+openknowledge\s+login\b/m);
});

test('offers the installed npm status command with Beta selection in Beta login help', async () => {
  const help = await betaLoginHelp();
  expect.soft(help).toMatch(/\bopenknowledge\s+status\b/);
  expect.soft(help).toMatch(betaSelection);
  expect(help).not.toMatch(/\bopenknowledge-beta\s+status\b/);
});

test('offers an installed update command in the Beta npm login help warning', async () => {
  const help = await betaLoginHelp();
  expect(help).toMatch(/\bopenknowledge\s+update\b/);
  expect(help).not.toMatch(/\bopenknowledge-beta\s+update\b/);
});

test('gives a person the Beta npm login command when folder sync has no sign-in', async () => {
  const home = signedOutHome('beta');
  const result = await lookupFolderSyncName('demo/notes', { home, env: process.env });
  expect(result).toMatchObject({ kind: 'failed', code: 'cloud-sign-in-required', exit: 69 });
  expect(result).toMatchObject({ message: expect.stringMatching(npmLogin) });
  expect(result).toMatchObject({ message: expect.stringMatching(betaSelection) });
  expect(result).toMatchObject({ message: expect.stringContaining('ask the user') });
});

test('keeps the server argument in the Beta npm login hint for a signed-out upload', async () => {
  const home = signedOutHome('beta');
  vi.stubEnv('OK_AGENT_NAME', 'sign-in-guidance-test');
  vi.stubEnv('OK_CONNECTION_ID', 'sign-in-guidance-test-connection');
  writeFileSync(join(home, 'sample.md'), 'A note');
  const errors: string[] = [];
  const code = await runCloudUpload(['sample.md', '--brain', 'demo/notes'], {
    home,
    cwd: home,
    auth: { pointer: () => undefined, token: vi.fn() },
    fetch: vi.fn(),
    io: { out: vi.fn(), err: (message) => errors.push(message) },
  });
  expect(code).toBe(69);
  expect(errors).toEqual([expect.stringContaining('openknowledge login --server <cloud-url>')]);
  expect(errors).toEqual([expect.stringMatching(betaSelection)]);
  expect(errors).toEqual([expect.stringContaining('ask the user')]);
});

const fixtureRoot = join('/', 'ok-sign-in-fixture');

test('gives an npx-started CLI a terminal login for its own release without a global install', () => {
  const npxEntry = join(
    fixtureRoot,
    '.npm',
    '_npx',
    '0123456789abcdef',
    'node_modules',
    '@inkeep',
    'openknowledge',
    'dist',
    'cli.mjs',
  );
  const advice = signInAvailable(terminalSignInAdvice('beta', 'cli', npxEntry, '1.4.0-beta.7'));
  expect.soft(advice).toContain('`npx -y @inkeep/openknowledge@1.4.0-beta.7 login`');
  expect(advice).toMatch(betaSelection);
});

test('keeps the bare npm login for a globally installed CLI', () => {
  const globalEntry = join(
    fixtureRoot,
    'lib',
    'node_modules',
    '@inkeep',
    'openknowledge',
    'dist',
    'cli.mjs',
  );
  const advice = signInAvailable(terminalSignInAdvice('stable', 'cli', globalEntry));
  expect(advice).toContain('`openknowledge login`');
  expect(advice).not.toContain('npx');
});
