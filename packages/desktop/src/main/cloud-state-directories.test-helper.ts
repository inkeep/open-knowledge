import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';

export interface CloudStateProducer {
  readonly name: string;
  readonly source: string;
  readonly initialize: string;
  readonly directories: readonly string[];
}

const sharedFolderProducers = new Set([
  'project state folder record',
  'Cloud external project initialization',
  'principal cache',
  'process diagnostics',
  'bundle diagnostics',
  'skill placement ledger',
  'retained skill move ledger',
  'plugin skill baselines',
  'project skills lock',
  'project skill staging wrapper',
  'removed-document journal',
]);

const tokenModule = new URL('../../../core/src/background-host/gateway/token.ts', import.meta.url)
  .href;

export function defineCloudStateDirectoryTests(producers: readonly CloudStateProducer[]): void {
  let compileCache = '';
  beforeAll(() => {
    compileCache = mkdtempSync(join(tmpdir(), 'ok-cloud-state-compile-cache-'));
  });
  afterAll(() => {
    rmSync(compileCache, { recursive: true, force: true });
  });
  test.skipIf(process.platform === 'win32').for(producers)(
    '$name permits Cloud startup under umask 0002',
    async ({ name, source, initialize, directories }, { signal, onTestFinished }) => {
      const shared = sharedFolderProducers.has(name);
      const checkedDirectories = shared ? ['folders'] : directories;
      const home = mkdtempSync(join(tmpdir(), 'ok-cloud-state-mode-'));
      const lifetime = new AbortController();
      let joined: Promise<unknown> = Promise.resolve();
      onTestFinished(async () => {
        lifetime.abort();
        await joined;
        rmSync(home, { recursive: true, force: true });
      });
      const program = `
      process.stdin.on('end', () => process.exit(1));
      process.stdin.resume();
      process.umask(0o002);
      const { lstatSync } = await import('node:fs');
      const { join } = await import('node:path');
      const home = process.env.HOME;
      const root = join(home, ${JSON.stringify(shared ? '.openknowledge' : '.openknowledge-cloud')});
      const producer = await import(${JSON.stringify(source)});
      ${initialize};
      const createdRoot = lstatSync(root, { throwIfNoEntry: false });
      const createdRootMode = createdRoot === undefined ? null : createdRoot.mode & 0o777;
      const createdModes = ${JSON.stringify(checkedDirectories)}.map(
        (directory) => lstatSync(join(root, directory)).mode & 0o777,
      );
      const { ensurePrivateRunDir } = await import(${JSON.stringify(tokenModule)});
      let runMode = null;
      let endpointError = null;
      try {
        ensurePrivateRunDir({ home, runDir: join(root, 'run') });
        runMode = lstatSync(join(root, 'run')).mode & 0o777;
      } catch (error) {
        endpointError = { name: error.name, code: error.code, message: error.message };
      }
      process.stdout.write(
        JSON.stringify({ umask: process.umask(), createdRootMode, createdModes, runMode, endpointError }),
        () => process.exit(0),
      );
    `;
      const child = spawn(
        process.execPath,
        ['--conditions=development', '--input-type=module', '-e', program],
        {
          cwd: home,
          env: {
            HOME: home,
            USERPROFILE: home,
            NODE_ENV: 'production',
            OPENKNOWLEDGE_CHANNEL: 'cloud',
            OPENKNOWLEDGE_LOG_LEVEL: 'error',
            NODE_COMPILE_CACHE: compileCache,
          },
          stdio: ['pipe', 'pipe', 'pipe'],
          signal: AbortSignal.any([signal, lifetime.signal]),
          killSignal: 'SIGKILL',
        },
      );
      let stdout = '';
      let stderr = '';
      let spawnError: Error | null = null;
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        stderr += chunk;
      });
      child.on('error', (error) => {
        spawnError = error;
      });
      joined = new Promise((resolve) => {
        child.once('close', (code, terminationSignal) => {
          resolve({ code, terminationSignal, spawnError });
        });
      });
      expect(await joined, stderr).toEqual({
        code: 0,
        terminationSignal: null,
        spawnError: null,
      });
      const observation: unknown = JSON.parse(stdout);
      expect(observation).toEqual({
        umask: 0o002,
        createdRootMode: 0o700,
        createdModes: checkedDirectories.map(() => 0o700),
        runMode: 0o700,
        endpointError: null,
      });
    },
  );
}
