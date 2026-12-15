import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { type BootedStartServer, bootStartServer, runStartCommand, startCommand } from './start.ts';

const hostCalls = vi.hoisted(
  () => [] as Array<{ readonly agentThreads?: { readonly terminalAuthAvailable?: boolean } }>,
);

vi.mock('@inkeep/openknowledge-node-sqlite-host/local-folder', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@inkeep/openknowledge-node-sqlite-host/local-folder')>();
  return {
    ...actual,
    startLocalFolderHost: (opts: Parameters<typeof actual.startLocalFolderHost>[0]) => {
      hostCalls.push(opts);
      return actual.startLocalFolderHost(opts);
    },
  };
});

describe('--terminal-auth reaches the folder host', () => {
  let tmpDir: string;
  let homeDir: string;
  let booting: Promise<BootedStartServer> | undefined;
  const originalHome = process.env.HOME;

  beforeEach(async () => {
    tmpDir = await mkdtemp(resolve(tmpdir(), 'ok-start-terminal-auth-'));
    homeDir = await mkdtemp(resolve(tmpdir(), 'ok-start-terminal-auth-home-'));
    const okDir = resolve(tmpDir, '.openknowledge');
    mkdirSync(okDir, { recursive: true });
    writeFileSync(resolve(okDir, 'config.yml'), '', 'utf-8');
    writeFileSync(resolve(okDir, '.gitignore'), '', 'utf-8');
    process.env.HOME = homeDir;
    hostCalls.length = 0;
    await import('@inkeep/openknowledge-node-sqlite-host/local-folder');
  });

  afterEach(async () => {
    const pending = booting;
    const dir = tmpDir;
    const fakeHome = homeDir;
    const home = originalHome;
    booting = undefined;
    if (pending) {
      try {
        await (await pending).destroy();
      } catch {}
    }
    if (process.env.HOME === fakeHome) {
      if (home === undefined) delete process.env.HOME;
      else process.env.HOME = home;
    }
    await rm(dir, { recursive: true, force: true });
    await rm(fakeHome, { recursive: true, force: true });
  });

  test.each([
    { mode: 'enabled', options: { terminalAuthAvailable: true }, expected: true },
    { mode: 'omitted', options: {}, expected: false },
  ])('bootStartServer forwards terminal auth when $mode', async ({ options, expected }) => {
    booting = bootStartServer({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      cwd: tmpDir,
      host: '127.0.0.1',
      skipAutoInit: true,
      ...options,
    });
    await booting;
    expect(hostCalls).toHaveLength(1);
    expect(hostCalls[0]?.agentThreads?.terminalAuthAvailable).toBe(expected);
  });

  test('the start command forwards --terminal-auth to the folder host, and off without it', async () => {
    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(tmpDir);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const exits: number[] = [];
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      exits.push(code ?? 0);
      return undefined as never;
    }) as never);
    const stopServer = async (expected: number) => {
      process.emit('SIGTERM', 'SIGTERM');
      await vi.waitFor(() => expect(exits).toHaveLength(expected), { timeout: 20_000 });
    };
    try {
      await runStartCommand({
        terminalAuth: true,
        only: 'server',
        openBrowser: false,
      });
      expect(hostCalls).toHaveLength(1);
      expect(hostCalls[0]?.agentThreads?.terminalAuthAvailable).toBe(true);
      await stopServer(1);

      await runStartCommand({ only: 'server', openBrowser: false });
      expect(hostCalls).toHaveLength(2);
      expect(hostCalls[1]?.agentThreads?.terminalAuthAvailable).toBe(false);
      await stopServer(2);
    } finally {
      cwdSpy.mockRestore();
      logSpy.mockRestore();
      exitSpy.mockRestore();
    }
  }, 60_000);
});

test('the start command parses the hidden flag into its options', async () => {
  const cmd = startCommand();
  cmd.exitOverride();
  cmd.configureOutput({ writeOut: () => {}, writeErr: () => {} });
  let captured: Record<string, unknown> = {};
  cmd.action((opts: Record<string, unknown>) => {
    captured = opts;
  });
  await cmd.parseAsync(['--terminal-auth', '--no-open-browser'], { from: 'user' });
  expect(captured.terminalAuth).toBe(true);
  expect(cmd.helpInformation()).not.toContain('--terminal-auth');
});
