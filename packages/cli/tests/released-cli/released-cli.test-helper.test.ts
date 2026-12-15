import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, test } from 'vitest';
import { acquireReleasedCli, PINNED_ARTIFACTS } from './released-cli.test-helper.ts';

const originalCache = process.env.OK_RELEASED_CLI_CACHE;
const originalOffline = process.env.OK_RELEASED_CLI_OFFLINE;
const originalDeadline = process.env.OK_RELEASED_CLI_SETUP_DEADLINE_MS;
const originalLateControlLog = process.env.OK_LATE_CONTROL_LOG;
const originalPath = process.env.PATH;
let cache: string | undefined;

afterEach(async () => {
  if (cache !== undefined) await rm(cache, { recursive: true, force: true });
  cache = undefined;
  if (originalCache === undefined) delete process.env.OK_RELEASED_CLI_CACHE;
  else process.env.OK_RELEASED_CLI_CACHE = originalCache;
  if (originalOffline === undefined) delete process.env.OK_RELEASED_CLI_OFFLINE;
  else process.env.OK_RELEASED_CLI_OFFLINE = originalOffline;
  if (originalDeadline === undefined) delete process.env.OK_RELEASED_CLI_SETUP_DEADLINE_MS;
  else process.env.OK_RELEASED_CLI_SETUP_DEADLINE_MS = originalDeadline;
  if (originalLateControlLog === undefined) delete process.env.OK_LATE_CONTROL_LOG;
  else process.env.OK_LATE_CONTROL_LOG = originalLateControlLog;
  if (originalPath === undefined) delete process.env.PATH;
  else process.env.PATH = originalPath;
});

test('offline acquisition names a missing prepared release and does not contact npm', async () => {
  cache = await mkdtemp(join(tmpdir(), 'ok-released-cli-control-'));
  process.env.OK_RELEASED_CLI_CACHE = cache;
  process.env.OK_RELEASED_CLI_OFFLINE = '1';

  await expect(acquireReleasedCli(PINNED_ARTIFACTS[0])).rejects.toThrow(
    `released-cli-setup-missing version=${PINNED_ARTIFACTS[0].version}`,
  );
});

test('late released CLI setup names the next release and operation after a prepared release', async () => {
  cache = await mkdtemp(join(tmpdir(), 'ok-released-cli-late-control-'));
  const cacheRoot = join(cache, 'cache');
  const first = PINNED_ARTIFACTS[0];
  const digest = createHash('sha256').update(first.integrity).digest('hex').slice(0, 16);
  const firstDirectory = join(cacheRoot, `${first.version}-${digest}`);
  await mkdir(join(firstDirectory, 'package', 'dist'), { recursive: true });
  await writeFile(join(firstDirectory, 'verified-integrity'), first.integrity, {
    encoding: 'utf8',
  });
  await writeFile(join(firstDirectory, 'package', 'dist', 'cli.mjs'), 'prepared');
  const bin = join(cache, 'bin');
  const npmLog = join(cache, 'npm-args.jsonl');
  const npmShim = join(bin, 'npm');
  await mkdir(bin, { recursive: true });
  await writeFile(
    npmShim,
    '#!/usr/bin/env node\nconst fs = require("node:fs");\nfs.appendFileSync(process.env.OK_LATE_CONTROL_LOG, JSON.stringify(process.argv.slice(2)) + "\\n");\nsetTimeout(() => {}, 30_000);\n',
  );
  await chmod(npmShim, 0o755);

  const entrypoint = join(dirname(fileURLToPath(import.meta.url)), 'prepare-released-cli.ts');
  const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '../..');
  const result = await new Promise<{ readonly code: number | null; readonly stderr: string }>(
    (resolve) => {
      const child = spawn(process.execPath, ['--import', 'tsx', entrypoint], {
        cwd: packageRoot,
        env: {
          ...process.env,
          OK_RELEASED_CLI_CACHE: cacheRoot,
          OK_RELEASED_CLI_SETUP_DEADLINE_MS: '1000',
          OK_LATE_CONTROL_LOG: npmLog,
          PATH: `${bin}:${process.env.PATH ?? ''}`,
        },
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let stderr = '';
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        stderr += chunk;
      });
      child.on('close', (code) => resolve({ code, stderr }));
    },
  );

  expect(result.code).toBe(1);
  expect(result.stderr).toContain(
    `released-cli-setup-operation-failed version=${PINNED_ARTIFACTS[1].version} operation=npm pack`,
  );
  const npmCalls = (await readFile(npmLog, 'utf8'))
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as string[]);
  expect(npmCalls).toHaveLength(1);
  expect(npmCalls[0]?.join(' ')).toContain(PINNED_ARTIFACTS[1].version);
  expect(npmCalls[0]?.join(' ')).not.toContain(PINNED_ARTIFACTS[0].version);
});
