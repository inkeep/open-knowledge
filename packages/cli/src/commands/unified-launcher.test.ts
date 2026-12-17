import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, assert, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  buildManagedServerEntry,
  CHAIN_V2,
  CHAIN_V7,
  CHAIN_WIN_V6,
  isEntryUpToDate,
  isOwnManagedEntry,
} from './editors.ts';

const homes: string[] = [];

beforeEach(() => {
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function fakeApp(
  home: string,
  app: string,
  label: string,
  { executable = true, ready = true } = {},
): string {
  const bin = join(home, 'Applications', app, 'Contents', 'Resources', 'cli', 'bin');
  mkdirSync(bin, { recursive: true });
  const path = join(bin, 'ok.sh');
  writeFileSync(
    path,
    `#!/bin/sh\nif [ "$2" = "--ready-check" ]; then exit ${ready ? 0 : 1}; fi\necho "${label} $*"\n`,
  );
  chmodSync(path, executable ? 0o755 : 0o644);
  return path;
}

function runUnixLauncher(chain: string, home: string) {
  const isolatedChain = chain
    .replaceAll('"/Applications/', '"$HOME/system/Applications/')
    .replaceAll('"/opt/', '"$HOME/system/opt/');
  return spawnSync('/bin/sh', ['-c', isolatedChain], {
    cwd: home,
    env: { HOME: home, PATH: join(home, 'bin') },
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
  });
}

describe.skipIf(process.platform === 'win32')('the unified Unix launcher', () => {
  test('skips a non-executable Stable launcher and runs the next Stable launcher', () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-launcher-home-'));
    homes.push(home);
    const first = fakeApp(home, 'OpenKnowledge.app', 'user-stable', { executable: false });
    fakeApp(join(home, 'system'), 'OpenKnowledge.app', 'system-stable');
    const firstLauncher = statSync(first);
    expect(firstLauncher.isFile()).toBe(true);
    expect(firstLauncher.mode & 0o111).toBe(0);

    const run = runUnixLauncher(CHAIN_V7, home);
    expect(run.status).toBe(0);
    expect(run.stdout.trim()).toBe('system-stable mcp');
  });

  test('never runs the Cloud app, even when it is ready', () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-launcher-home-'));
    homes.push(home);
    fakeApp(home, 'OpenKnowledge Cloud.app', 'cloud');
    fakeApp(home, 'OpenKnowledge.app', 'standard');
    const run = runUnixLauncher(CHAIN_V7, home);
    expect(run.status).toBe(0);
    expect(run.stdout.trim()).toBe('standard mcp');
  });

  test('the Cloud chain runs the first installed Cloud app without a ready-check and has no npm fallback', () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    const { args } = buildManagedServerEntry({ platformName: 'darwin' });
    assert.isArray(args);
    const chain: unknown = args[2];
    assert.isString(chain);
    expect(chain.split('\n', 1)[0]).toBe('# ok-mcp-cloud-v7');
    expect(chain).not.toContain('npx');
    expect(chain).not.toContain('--ready-check');
    const home = mkdtempSync(join(tmpdir(), 'ok-launcher-home-'));
    homes.push(home);
    fakeApp(home, 'OpenKnowledge.app', 'standard');
    const without = runUnixLauncher(chain, home);
    expect({ stdout: without.stdout.trim(), status: without.status }).toEqual({
      stdout: '',
      status: 127,
    });
    fakeApp(home, 'OpenKnowledge Cloud.app', 'cloud', { ready: false });
    const withCloud = runUnixLauncher(chain, home);
    expect(withCloud.status).toBe(0);
    expect(withCloud.stdout.trim()).toBe('cloud mcp');
  });
});

describe('launcher selection', () => {
  test('writes the Stable v7 launcher on Unix', () => {
    expect(buildManagedServerEntry({ mode: 'published', platformName: 'darwin' })).toEqual({
      command: '/bin/sh',
      args: ['-l', '-c', CHAIN_V7],
    });
    expect(CHAIN_V7.split('\n', 1)[0]).toBe('# ok-mcp-v7');
  });

  test('writes the Stable win-v6 launcher on Windows', () => {
    expect(buildManagedServerEntry({ mode: 'published', platformName: 'win32' })).toEqual({
      command: 'powershell',
      args: ['-NoProfile', '-NonInteractive', '-Command', CHAIN_WIN_V6],
    });
    expect(CHAIN_WIN_V6.split('\n', 1)[0]).toBe('# ok-mcp-win-v6');
  });

  test('uses the host platform when no launcher platform is specified', () => {
    expect(buildManagedServerEntry()).toEqual(
      buildManagedServerEntry({ platformName: process.platform }),
    );
  });

  test('on Cloud the repair path treats the ready-check launchers as stale and the new one as current', () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    const unix = buildManagedServerEntry({ platformName: 'darwin' });
    const win = buildManagedServerEntry({ platformName: 'win32' });
    expect(isEntryUpToDate(unix)).toBe(true);
    expect(isEntryUpToDate(win)).toBe(true);
    const older = (entry: typeof unix, index: number, from: string, to: string) => ({
      ...entry,
      args: (entry.args as string[]).map((arg, i) => (i === index ? arg.replace(from, to) : arg)),
    });
    expect(isEntryUpToDate(older(unix, 2, '# ok-mcp-cloud-v7', '# ok-mcp-cloud-v5'))).toBe(false);
    expect(isEntryUpToDate(older(win, 3, '# ok-mcp-cloud-win-v6', '# ok-mcp-cloud-win-v4'))).toBe(
      false,
    );
  });

  test('only the current launcher counts as current; v2 is upgraded', () => {
    const current = buildManagedServerEntry({ mode: 'published', platformName: 'darwin' });
    expect(isEntryUpToDate(current)).toBe(true);
    expect(isOwnManagedEntry(current)).toBe(true);
    expect(isEntryUpToDate({ command: '/bin/sh', args: ['-l', '-c', CHAIN_V2] })).toBe(false);
  });

  test('the Windows launchers keep the PATHEXT guard and no longer check readiness', () => {
    expect(CHAIN_WIN_V6).toContain("$env:PATHEXT -notmatch 'CMD'");
    expect(CHAIN_WIN_V6).not.toContain('--ready-check');
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    const { args } = buildManagedServerEntry({ platformName: 'win32' });
    assert.isArray(args);
    const cloud: unknown = args[3];
    assert.isString(cloud);
    expect(cloud.split('\n', 1)[0]).toBe('# ok-mcp-cloud-win-v6');
    expect(cloud).not.toContain('--ready-check');
    expect(cloud).toContain("$env:PATHEXT -notmatch 'CMD'");
    expect(cloud).toContain('openknowledge-cloud.cmd');
  });
});
