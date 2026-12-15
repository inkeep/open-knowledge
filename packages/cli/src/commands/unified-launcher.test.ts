import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  buildManagedServerEntry,
  CHAIN_V2,
  CHAIN_V7,
  CHAIN_WIN_V6,
  isEntryUpToDate,
  isOwnManagedEntry,
} from './editors.ts';

const homes: string[] = [];
const isolatedChain = CHAIN_V7.replaceAll(
  '"/Applications/',
  '"$HOME/no-system-apps/Applications/',
).replaceAll('"/opt/', '"$HOME/no-system-apps/opt/');

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function fakeApp(home: string, app: string, ready: boolean, label: string): void {
  const bin = join(home, 'Applications', app, 'Contents', 'Resources', 'cli', 'bin');
  mkdirSync(bin, { recursive: true });
  const path = join(bin, 'ok.sh');
  writeFileSync(
    path,
    `#!/bin/sh\nif [ "$2" = "--ready-check" ]; then exit ${ready ? 0 : 1}; fi\necho "${label} $*"\n`,
  );
  chmodSync(path, 0o755);
}

describe.skipIf(process.platform === 'win32')('the unified Unix launcher', () => {
  test('skips an installed app that cannot serve the brain tools and runs the next one', () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-launcher-home-'));
    homes.push(home);
    fakeApp(home, 'OpenKnowledge Cloud.app', false, 'old-cloud');
    fakeApp(home, 'OpenKnowledge.app', true, 'current');
    const run = spawnSync('/bin/sh', ['-c', isolatedChain], {
      env: { HOME: home, PATH: '/usr/bin:/bin' },
      encoding: 'utf8',
    });
    expect(run.stdout.trim()).toBe('current mcp');
    expect(run.status).toBe(0);
  });

  test('never runs the Cloud app, even when it is ready', () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-launcher-home-'));
    homes.push(home);
    fakeApp(home, 'OpenKnowledge Cloud.app', true, 'cloud');
    fakeApp(home, 'OpenKnowledge.app', true, 'standard');
    const run = spawnSync('/bin/sh', ['-c', isolatedChain], {
      env: { HOME: home, PATH: '/usr/bin:/bin' },
      encoding: 'utf8',
    });
    expect(run.stdout.trim()).toBe('standard mcp');
  });

  test('the Cloud chain runs the first installed Cloud app without a ready-check and has no npm fallback', () => {
    const previous = process.env.OPENKNOWLEDGE_CHANNEL;
    process.env.OPENKNOWLEDGE_CHANNEL = 'cloud';
    let chain: string;
    try {
      chain = (buildManagedServerEntry({ platformName: 'darwin' }).args as string[])[2] ?? '';
    } finally {
      if (previous === undefined) delete process.env.OPENKNOWLEDGE_CHANNEL;
      else process.env.OPENKNOWLEDGE_CHANNEL = previous;
    }
    expect(chain.split('\n', 1)[0]).toBe('# ok-mcp-cloud-v7');
    expect(chain).not.toContain('npx');
    expect(chain).not.toContain('--ready-check');
    const home = mkdtempSync(join(tmpdir(), 'ok-launcher-home-'));
    homes.push(home);
    chain = chain
      .replaceAll('"/Applications/', `"${home}/system/Applications/`)
      .replaceAll('"/opt/', `"${home}/system/opt/`);
    fakeApp(home, 'OpenKnowledge.app', true, 'standard');
    const without = spawnSync('/bin/sh', ['-c', chain], {
      env: { HOME: home, PATH: '/usr/bin:/bin' },
      encoding: 'utf8',
    });
    expect({ stdout: without.stdout.trim(), status: without.status }).toEqual({
      stdout: '',
      status: 127,
    });
    fakeApp(home, 'OpenKnowledge Cloud.app', false, 'cloud');
    const withCloud = spawnSync('/bin/sh', ['-c', chain], {
      env: { HOME: home, PATH: '/usr/bin:/bin' },
      encoding: 'utf8',
    });
    expect(withCloud.stdout.trim()).toBe('cloud mcp');
  });
});

describe('launcher selection', () => {
  test('OpenKnowledge writes the v5 / win-v4 launchers on every platform', () => {
    expect(buildManagedServerEntry({ mode: 'published', platformName: 'darwin' })).toEqual({
      command: '/bin/sh',
      args: ['-l', '-c', CHAIN_V7],
    });
    expect(buildManagedServerEntry({ launcher: 'cloud' })).toEqual({
      command: '/bin/sh',
      args: ['-l', '-c', CHAIN_V7],
    });
    expect(buildManagedServerEntry({ mode: 'published', platformName: 'win32' })).toEqual({
      command: 'powershell',
      args: ['-NoProfile', '-NonInteractive', '-Command', CHAIN_WIN_V6],
    });
  });

  test('on Cloud the repair path treats the ready-check launchers as stale and the new one as current', () => {
    const previous = process.env.OPENKNOWLEDGE_CHANNEL;
    process.env.OPENKNOWLEDGE_CHANNEL = 'cloud';
    try {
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
    } finally {
      if (previous === undefined) delete process.env.OPENKNOWLEDGE_CHANNEL;
      else process.env.OPENKNOWLEDGE_CHANNEL = previous;
    }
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
    const previous = process.env.OPENKNOWLEDGE_CHANNEL;
    process.env.OPENKNOWLEDGE_CHANNEL = 'cloud';
    try {
      const cloud = (buildManagedServerEntry({ platformName: 'win32' }).args as string[])[3];
      expect(cloud?.split('\n', 1)[0]).toBe('# ok-mcp-cloud-win-v6');
      expect(cloud).not.toContain('--ready-check');
      expect(cloud).toContain("$env:PATHEXT -notmatch 'CMD'");
      expect(cloud).toContain('openknowledge-cloud.cmd');
    } finally {
      if (previous === undefined) delete process.env.OPENKNOWLEDGE_CHANNEL;
      else process.env.OPENKNOWLEDGE_CHANNEL = previous;
    }
  });
});
