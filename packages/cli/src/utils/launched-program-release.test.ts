import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { type AddressInfo, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { shellSingleQuote } from '@inkeep/openknowledge-core';
import {
  exportReleaseVersion,
  readReleaseVersion,
} from '@inkeep/openknowledge-core/brain-discovery';
import { afterAll, beforeAll, describe, expect, type TestContext, test, vi } from 'vitest';
import { openCloudAppSignIn } from '../brain/app-sign-in.ts';
import { launchCloudLoginUrl } from '../commands/browser.ts';
import { launchDesktop } from '../commands/desktop-dispatch.ts';
import { cloudOpenCommand } from '../commands/open-in-app.ts';
import { spawnDetachedScrubbed, spawnDetachedScrubbedAndWait } from './detached-spawn.ts';

const cliVersion = '0.89.21-cloud.100';
const desktopVersion = '0.89.21-cloud.105';

interface LaunchedReport {
  token: string | null;
  argv: string[];
  env: Record<string, string>;
}

let root: string;
let server: Server;
let standInBin: string;
let standInDesktop: string;
let cliEntry: string;
let desktopResources: string;
const arrived: LaunchedReport[] = [];
const awaiting = new Map<string, (report: LaunchedReport) => void>();

function reportFor(token: string): Promise<LaunchedReport> {
  const index = arrived.findIndex((report) => report.token === token);
  if (index >= 0) return Promise.resolve(arrived.splice(index, 1)[0] as LaunchedReport);
  return new Promise((resolve) => awaiting.set(token, resolve));
}

function writeExecutable(path: string, body: string): void {
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

function stampedCli({ onTestFinished }: Pick<TestContext, 'onTestFinished'>): string {
  onTestFinished(() => vi.unstubAllEnvs());
  vi.stubEnv('OK_RELEASE_VERSION', undefined);
  vi.stubEnv('OK_LOCAL_DEV_PROFILE', undefined);
  const token = randomUUID();
  vi.stubEnv('OK_TEST_LAUNCH_TOKEN', token);
  exportReleaseVersion(process.env, cliEntry);
  expect(process.env.OK_RELEASE_VERSION).toBe(cliVersion);
  return token;
}

function asLinux({ onTestFinished }: Pick<TestContext, 'onTestFinished'>): void {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  if (platform === undefined) throw new Error('process.platform has no descriptor');
  onTestFinished(() => {
    Object.defineProperty(process, 'platform', platform);
  });
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
}

function desktopRelease(launched: LaunchedReport): string | undefined {
  return readReleaseVersion(launched.env, undefined, desktopResources);
}

describe.skipIf(process.platform === 'win32')(
  'a desktop app an Open Knowledge CLI of another install starts reads its own release',
  () => {
    beforeAll(async () => {
      root = mkdtempSync(join(tmpdir(), 'ok-launched-release-'));
      server = createServer((socket) => {
        let text = '';
        socket.setEncoding('utf8');
        socket.on('data', (chunk: string) => {
          text += chunk;
        });
        socket.on('end', () => {
          const report = JSON.parse(text) as LaunchedReport;
          const waiter = report.token === null ? undefined : awaiting.get(report.token);
          if (waiter === undefined) arrived.push(report);
          else {
            awaiting.delete(report.token as string);
            waiter(report);
          }
        });
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as AddressInfo;

      const reporter = join(root, 'report.mjs');
      writeFileSync(
        reporter,
        `import { connect } from 'node:net';\nconst report = { token: process.env.OK_TEST_LAUNCH_TOKEN ?? process.argv[2] ?? null, argv: process.argv.slice(2), env: process.env };\nconst socket = connect(${port}, '127.0.0.1', () => socket.end(JSON.stringify(report), () => process.exit(0)));\n`,
      );
      const launcher = `#!/bin/sh\nexec ${shellSingleQuote(process.execPath)} ${shellSingleQuote(reporter)} "$@"\n`;
      standInBin = join(root, 'bin');
      mkdirSync(standInBin);
      writeExecutable(join(standInBin, 'xdg-open'), launcher);
      writeExecutable(
        join(standInBin, 'xdg-mime'),
        '#!/bin/sh\nIFS=/\nset -- $3\necho "$2.desktop"\n',
      );
      standInDesktop = join(root, 'desktop', 'open-knowledge-cloud');
      mkdirSync(join(root, 'desktop'));
      writeExecutable(standInDesktop, launcher);

      const cliInstall = join(root, 'cli-other-install');
      mkdirSync(join(cliInstall, 'dist'), { recursive: true });
      writeFileSync(join(cliInstall, 'release.json'), JSON.stringify({ version: cliVersion }));
      cliEntry = join(cliInstall, 'dist', 'brain-cli.js');
      desktopResources = join(root, 'desktop-resources');
      mkdirSync(join(desktopResources, 'cli'), { recursive: true });
      writeFileSync(
        join(desktopResources, 'cli', 'release.json'),
        JSON.stringify({ version: desktopVersion }),
      );

      const warmEnv = { ...process.env };
      delete warmEnv.OK_TEST_LAUNCH_TOKEN;
      const warm = spawn(standInDesktop, ['--warm'], { stdio: 'ignore', env: warmEnv });
      const warmClosed = new Promise((resolve, reject) => {
        warm.once('error', reject);
        warm.once('close', resolve);
      });
      const [warmed] = await Promise.all([reportFor('--warm'), warmClosed]);
      expect(warmed.argv).toEqual(['--warm']);
    });

    afterAll(async () => {
      await new Promise((resolve) => server?.close(resolve));
      if (root !== undefined) rmSync(root, { recursive: true, force: true });
    });

    test('when the CLI starts it with spawnDetachedScrubbed', async (ctx) => {
      const token = stampedCli(ctx);

      spawnDetachedScrubbed(standInDesktop, []);
      const launched = await reportFor(token);

      expect(launched.env.OK_TEST_LAUNCH_TOKEN).toBe(token);
      expect(desktopRelease(launched)).toBe(desktopVersion);
    });

    test('when the CLI starts it with spawnDetachedScrubbedAndWait', async (ctx) => {
      const token = stampedCli(ctx);

      const outcome = await spawnDetachedScrubbedAndWait(
        standInDesktop,
        ['openknowledge-cloud://open'],
        {
          timeoutMs: 30_000,
        },
      );
      expect(outcome).toEqual({ ok: true });
      const launched = await reportFor(token);

      expect(launched.env.OK_TEST_LAUNCH_TOKEN).toBe(token);
      expect(desktopRelease(launched)).toBe(desktopVersion);
    });

    test('when a bare CLI cold-starts the desktop app on Linux', async (ctx) => {
      const token = stampedCli(ctx);

      launchDesktop(
        { spawn, platform: 'linux', log: () => undefined },
        {
          available: true,
          reason: 'available',
          bundlePath: standInDesktop,
          product: 'cloud',
          cliProduct: 'cloud',
        },
      );
      const launched = await reportFor(token);

      expect(launched.env.OK_TEST_LAUNCH_TOKEN).toBe(token);
      expect(desktopRelease(launched)).toBe(desktopVersion);
    });

    test('when the open verb hands a page link to the URL handler', async (ctx) => {
      const token = stampedCli(ctx);
      vi.stubEnv('PATH', standInBin);
      asLinux(ctx);
      const out: string[] = [];
      const command = cloudOpenCommand({
        cwd: root,
        home: root,
        env: { ...process.env },
        launchEnv: {
          PATH: standInBin,
          OK_TEST_LAUNCH_TOKEN: token,
          OK_RELEASE_VERSION: process.env.OK_RELEASE_VERSION,
          ELECTRON_RUN_AS_NODE: '1',
        },
        out: (text) => out.push(text),
        err: (text) => out.push(text),
        resolve: async () => ({
          ok: true as const,
          brain: { id: 'cloud:acme/notes', scope: 'acme', name: 'notes' },
          target: 'acme/notes',
        }),
      }).exitOverride();

      await command.parseAsync(['intro.md', '--json'], { from: 'user' });
      expect(JSON.parse(out.join(''))).toMatchObject({ opened: true });
      const launched = await reportFor(token);

      expect(launched.argv[0]).toMatch(/^openknowledge(-[a-z]+)?:\/\/open\?/);
      expect(launched.env.OK_TEST_LAUNCH_TOKEN).toBe(token);
      expect(desktopRelease(launched)).toBe(desktopVersion);
      expect(launched.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    });

    test("when the page handler keeps the caller's logging settings despite a foreground override", async (ctx) => {
      const token = stampedCli(ctx);
      asLinux(ctx);
      vi.stubEnv('PATH', standInBin);
      vi.stubEnv('LOG_LEVEL', 'silent');
      vi.stubEnv('OK_CONSOLE_LEVEL', 'silent');
      const command = cloudOpenCommand({
        cwd: root,
        home: root,
        env: { ...process.env },
        launchEnv: {
          PATH: standInBin,
          OK_TEST_LAUNCH_TOKEN: token,
          OK_RELEASE_VERSION: cliVersion,
          ELECTRON_RUN_AS_NODE: '1',
          LOG_LEVEL: 'debug',
          OK_CONSOLE_LEVEL: 'warn',
        },
        out: () => undefined,
        err: () => undefined,
        resolve: async () => ({
          ok: true as const,
          brain: { id: 'notes', scope: 'this-device', name: 'notes', folder: root },
          target: root,
        }),
      }).exitOverride();

      await command.parseAsync(['intro.md', '--json'], { from: 'user' });
      const launched = await reportFor(token);

      expect(desktopRelease(launched)).toBe(desktopVersion);
      expect(launched.env.LOG_LEVEL).toBe('debug');
      expect(launched.env.OK_CONSOLE_LEVEL).toBe('warn');
    });

    function openLocalPage(
      ctx: TestContext,
      launcher: string,
      registeredScheme: string,
      handler = `${registeredScheme}.desktop`,
    ) {
      asLinux(ctx);
      const bin = mkdtempSync(join(root, 'opener-'));
      vi.stubEnv('PATH', bin);
      vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
      ctx.onTestFinished(() => {
        vi.unstubAllEnvs();
      });
      writeExecutable(
        join(bin, 'xdg-mime'),
        `#!/bin/sh\nif [ "$*" = "query default x-scheme-handler/${registeredScheme}" ]; then echo ${handler}; fi\n`,
      );
      writeExecutable(join(bin, 'xdg-open'), `#!/bin/sh\n${launcher}\n`);
      const out: string[] = [];
      const command = cloudOpenCommand({
        cwd: root,
        home: root,
        env: {},
        launchEnv: { PATH: bin, ELECTRON_RUN_AS_NODE: '1' },
        out: (line) => out.push(line),
        err: (line) => out.push(line),
        resolve: async () => ({
          ok: true as const,
          brain: { id: 'notes', scope: 'this-device', name: 'notes', folder: root },
          target: root,
        }),
      }).exitOverride();
      const pending = command.parseAsync(['intro.md', '--json'], { from: 'user' });
      return { out, result: Promise.allSettled([pending]) };
    }

    async function openWithForegroundLauncher(ctx: TestContext, registeredScheme: string) {
      const listener = createServer();
      ctx.onTestFinished(() => listener[Symbol.asyncDispose]());
      listener.listen(0, '127.0.0.1');
      await once(listener, 'listening', { signal: ctx.signal });
      const address = listener.address();
      if (!address || typeof address === 'string') throw new Error('Expected a TCP listener');
      const connected = new Promise<Socket>((resolve) => listener.once('connection', resolve));
      const receiver = `
        const socket = require('node:net').connect(${address.port}, '127.0.0.1');
        socket.once('data', () => socket.end('released'));
        socket.write(new URL(process.argv[1]).searchParams.get('path') === 'intro.md' ? 'Y' : 'N');
      `;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      ctx.onTestFinished(() => {
        vi.useRealTimers();
      });
      const { out, result } = openLocalPage(
        ctx,
        `exec ${shellSingleQuote(process.execPath)} -e ${shellSingleQuote(receiver)} "$@"`,
        registeredScheme,
      );
      const socket = await Promise.race([connected, result.then(() => undefined)]);
      if (socket === undefined) return { out, result, socket };
      ctx.onTestFinished(() => {
        socket.destroy();
      });
      const [received] = await once(socket, 'data', { signal: ctx.signal });
      expect(received.toString()).toBe('Y');
      await vi.advanceTimersByTimeAsync(10_000);
      return { out, result, socket };
    }

    test('when the Linux page launcher stays open after receiving the link', async (ctx) => {
      const { out, result, socket } = await openWithForegroundLauncher(ctx, 'openknowledge-beta');
      const [settled] = await result;
      if (socket === undefined)
        throw new Error(
          `open settled as ${settled.status} before the receiver connected: ${out.join('')}`,
        );
      expect(settled.status, out.join('')).toBe('fulfilled');
      expect(JSON.parse(out.join(''))).toMatchObject({ opened: true, path: 'intro.md' });
      const reply = text(socket);
      socket.write('release');
      expect(await reply).toBe('released');
    });

    test('rejects a Linux page link with no matching handler when the browser stays open', async (ctx) => {
      const { out, result } = await openWithForegroundLauncher(ctx, 'openknowledge');
      const [settled] = await result;
      expect(settled).toMatchObject({ status: 'rejected', reason: { exitCode: 69 } });
      expect(JSON.parse(out.join(''))).toMatchObject({ error: { code: 'open-failed' } });
    });

    test('rejects a Linux page link with no matching handler when the browser exits successfully', async (ctx) => {
      const { out, result } = openLocalPage(ctx, 'exit 0', 'openknowledge');
      const [settled] = await result;
      expect(settled).toMatchObject({ status: 'rejected', reason: { exitCode: 69 } });
      expect(JSON.parse(out.join(''))).toMatchObject({ error: { code: 'open-failed' } });
    });

    test('rejects a Linux page link another app handles even when its launcher stays open', async (ctx) => {
      const { out, result } = openLocalPage(
        ctx,
        'exec sleep 20',
        'openknowledge-beta',
        'browser.desktop',
      );
      const [settled] = await result;
      expect(settled).toMatchObject({ status: 'rejected', reason: { exitCode: 69 } });
      expect(JSON.parse(out.join(''))).toMatchObject({
        error: {
          code: 'open-failed',
          message: expect.stringContaining(
            'xdg-mime default openknowledge-beta.desktop x-scheme-handler/openknowledge-beta',
          ),
        },
      });
    });

    test('when the Linux page launcher refuses the link', async (ctx) => {
      const receipt = join(root, 'refused-url');
      const launchedIn = join(root, 'refused-cwd');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      ctx.onTestFinished(() => {
        vi.useRealTimers();
      });
      const { out, result } = openLocalPage(
        ctx,
        `pwd -P > ${shellSingleQuote(launchedIn)}\nprintf %s "$1" > ${shellSingleQuote(receipt)}\nexit 4`,
        'openknowledge-beta',
      );
      const [settled] = await result;
      expect(new URL(readFileSync(receipt, 'utf8')).searchParams.get('path')).toBe('intro.md');
      expect(readFileSync(launchedIn, 'utf8').trim()).toBe('/usr');
      expect(settled).toMatchObject({ status: 'rejected', reason: { exitCode: 69 } });
      expect(JSON.parse(out.join(''))).toMatchObject({ error: { code: 'open-failed' } });
    });

    test('when the CLI opens the app sign-in link', async (ctx) => {
      const token = stampedCli(ctx);
      vi.stubEnv('PATH', standInBin);
      asLinux(ctx);

      const opened = await openCloudAppSignIn();
      expect(opened).toBe(true);
      const launched = await reportFor(token);

      expect(launched.argv[0]).toMatch(/^openknowledge(-[a-z]+)?:\/\//);
      expect(launched.env.OK_TEST_LAUNCH_TOKEN).toBe(token);
      expect(desktopRelease(launched)).toBe(desktopVersion);
    });

    test('when the CLI opens a browser for Cloud sign-in', async (ctx) => {
      const token = stampedCli(ctx);
      vi.stubEnv('PATH', standInBin);
      asLinux(ctx);

      const opened = await new Promise<Error | null>((resolve) => {
        launchCloudLoginUrl('https://app.openknowledge.example/cli-login', resolve);
      });
      expect(opened).toBeNull();
      const launched = await reportFor(token);

      expect(launched.argv).toEqual(['https://app.openknowledge.example/cli-login']);
      expect(launched.env.OK_TEST_LAUNCH_TOKEN).toBe(token);
      expect(desktopRelease(launched)).toBe(desktopVersion);
    });

    test('the launching CLI keeps its own release after it starts the desktop app', async (ctx) => {
      const token = stampedCli(ctx);

      spawnDetachedScrubbed(standInDesktop, []);
      const launched = await reportFor(token);

      expect(launched.env.OK_TEST_LAUNCH_TOKEN).toBe(token);
      expect(process.env.OK_RELEASE_VERSION).toBe(cliVersion);
      expect(readReleaseVersion(process.env, cliEntry)).toBe(cliVersion);
    });
  },
);
