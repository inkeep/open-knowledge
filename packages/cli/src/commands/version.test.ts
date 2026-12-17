import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeFederatedMcpPointer } from '@inkeep/openknowledge-core/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { ossInstall } from '../brain/oss-install.test-helper.ts';
import { cloudVersionCommand, reportCloudVersion } from './version.ts';

const homes: string[] = [];
beforeEach(() => {
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

test('an app on an older major is told to update, and only agents outside the app to use the Cloud MCP', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ok-cloud-version-'));
  homes.push(home);
  writeFederatedMcpPointer(home, {
    resource: 'https://cloud.example/mcp',
    issuer: 'https://issuer.example/auth',
    keyringService: 'desktop',
  });
  const out: string[] = [];
  await cloudVersionCommand({
    home,
    version: '1.4.0',
    releaseVersion: '1.4.0-cloud.300',
    out: (text) => out.push(text),
    fetch: async () => Response.json({ buildSha: 'abc', minAppVersion: null, appMajor: 2 }),
  }).parseAsync([], { from: 'user' });
  const printed = out.join('');
  expect(printed).toContain('Verdict: tools-diverged\n');
  expect(printed).toContain(
    'OpenKnowledge Cloud may start refusing tool calls from older app versions at any time, so update now.',
  );
  expect(printed).toContain(
    'Until you update, agents in this app also get the OpenKnowledge Cloud MCP. Update the app (run `openknowledge-cloud update`, or download it from https://openknowledge.ai/download/cloud); agents outside this app can connect to the OpenKnowledge Cloud MCP at https://cloud.example/mcp.\n',
  );
});

async function status(
  release: { minAppVersion: string | null; appMajor: number | null },
  args: string[] = [],
) {
  const home = mkdtempSync(join(tmpdir(), 'ok-cloud-version-'));
  homes.push(home);
  writeFederatedMcpPointer(home, {
    resource: 'https://cloud.example/mcp',
    issuer: 'https://issuer.example/auth',
    keyringService: 'desktop',
  });
  const out: string[] = [];
  await cloudVersionCommand({
    home,
    version: '0.89.7',
    releaseVersion: '0.89.7-cloud.14310',
    out: (text) => out.push(text),
    fetch: async () => Response.json({ buildSha: 'abc', ...release }),
  }).parseAsync(args, { from: 'user' });
  return out.join('');
}

test('version prints text by default and the same JSON with --json or --format json', async () => {
  const release = { minAppVersion: '0.89.0', appMajor: 0 };
  expect(await status(release)).toContain('Verdict: compatible\n');
  const json = await status(release, ['--json']);
  expect(JSON.parse(json)).toMatchObject({
    app: { version: '0.89.7-cloud.14310' },
    verdict: 'compatible',
  });
  expect(await status(release, ['--format', 'json'])).toBe(json);
});

test('a Cloud that sets no minimum app version gets no compatible verdict: status says the version could not be checked', async () => {
  const printed = await status({ minAppVersion: null, appMajor: 0 });

  expect(printed).toContain('Verdict: unchecked\n');
  expect(printed).toContain(
    "OpenKnowledge Cloud sets no minimum app version, so this app's version could not be checked. If a Cloud command fails, run `openknowledge-cloud update`.\n",
  );
  expect(printed).not.toContain('compatible');
});

test('an app at or above the minimum is compatible, and status names the app version and the minimum it compared', async () => {
  const printed = await status({ minAppVersion: '0.89.0', appMajor: 0 });

  expect(printed).toContain('Verdict: compatible\n');
  expect(printed).toContain(
    'This app (0.89.7-cloud.14310) meets the minimum app version OpenKnowledge Cloud accepts (0.89.0).\n',
  );
});

test('a released Stable build shows its version, and status says Cloud does not check it yet instead of comparing it with the Cloud minimum', async () => {
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
  const home = mkdtempSync(join(tmpdir(), 'ok-cloud-version-'));
  homes.push(home);
  writeFederatedMcpPointer(home, {
    resource: 'https://cloud.example/mcp',
    issuer: 'https://issuer.example/auth',
    keyringService: 'desktop',
  });
  const out: string[] = [];
  await cloudVersionCommand({
    home,
    version: '0.89.20',
    releaseVersion: '0.89.20',
    out: (text) => out.push(text),
    fetch: async () =>
      Response.json({ buildSha: 'abc', minAppVersion: '0.89.20-cloud.21707', appMajor: 0 }),
  }).parseAsync([], { from: 'user' });
  const printed = out.join('');

  expect(printed).toContain('App: 0.89.20\n');
  expect(printed).toContain('Verdict: unchecked\n');
  expect(printed).toContain(
    "OpenKnowledge Cloud does not check this app's version (0.89.20) yet, so it was not compared.\n",
  );
});

async function reported(releaseVersion: string, productHome: string) {
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', productHome);
  const home = mkdtempSync(join(tmpdir(), 'ok-cloud-version-'));
  homes.push(home);
  writeFederatedMcpPointer(home, {
    resource: 'https://cloud.example/mcp',
    issuer: 'https://issuer.example/auth',
    keyringService: 'desktop',
  });
  const out: string[] = [];
  const { exit } = await reportCloudVersion(
    {
      home,
      version: releaseVersion,
      releaseVersion,
      out: (text) => out.push(text),
      fetch: async () =>
        Response.json({ buildSha: 'abc', minAppVersion: '0.89.22-cloud.22990', appMajor: 0 }),
    },
    'json',
  );
  return { exit, report: JSON.parse(out.join('')) };
}

test('a released public 0.x build gets the same report in the Stable and the Cloud home: its own version, unchecked, exit 0', async () => {
  const stable = await reported('0.89.21', 'stable');
  const cloud = await reported('0.89.21', 'cloud');

  expect(cloud).toEqual(stable);
  expect(stable.report.app.version).toBe('0.89.21');
  expect(stable.report.verdict).toBe('unchecked');
  expect(stable.exit).toBe(0);
});

test.each(['stable', 'beta', 'cloud'])(
  'a released 1.0.0 build is compared with the Cloud minimum in the %s home',
  async (productHome) => {
    const { exit, report } = await reported('1.0.0', productHome);

    expect(report.verdict).toBe('compatible');
    expect(exit).toBe(0);
  },
);

test('a Cloud release below the Cloud minimum is told to update and exits 78', async () => {
  const { exit, report } = await reported('0.89.20-cloud.5', 'cloud');

  expect(report.verdict).toBe('update-desktop');
  expect(exit).toBe(78);
});

test('later help gives self-managed guidance for a recorded outdated refusal', async () => {
  const home = ossInstall('https://s.example');
  const { recordOutdatedRefusal, cloudCompatibilityHelpWarning } = await import('./version.ts');
  await recordOutdatedRefusal(home, '0.9.0', {
    structuredContent: { error: { code: 'client-outdated' } },
  });
  const message = cloudCompatibilityHelpWarning(home, '0.9.0');
  expect(message).toMatch(/Rebuild from newer source/);
  expect(message).not.toMatch(/download|openknowledge-oss update/i);
});

test('a device-mode self-managed install reports its version without a Cloud line', async () => {
  const home = ossInstall();
  const out: string[] = [];
  await reportCloudVersion(
    { home, version: '0.0.0-unknown', out: (text) => out.push(text) },
    'text',
  );
  expect(out.join('')).toBe(
    'App: development build (0.0.0-unknown)\nVerdict: unknown\nThis installation works with local brains only. Set OK_CLOUD_ORIGIN, then quit OpenKnowledge-OSS completely, including the menu bar or tray icon, and reopen it to connect Cloud.\n',
  );
});
