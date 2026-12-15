import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { createEphemeralBrainDir } from '@inkeep/openknowledge-server';
import { APP_PACKAGE_ROOT } from './seed-key.ts';
import {
  type BoundViteEndpoint,
  beginViteStartup,
  checkCollabSync,
  closeServerLog,
  createViteStartupRequest,
  killGracefully,
  openServerLog,
  prepareViteCacheDir,
  tailServerLog,
  waitForBoundViteEndpoint,
  waitForHttpReady,
} from './server-process.ts';
import { removeAllDuringTeardown } from './teardown-fs.ts';

export interface SingleFileSessionSeed {
  readonly label: string;
  readonly note: string;
  readonly files: Readonly<Record<string, string>>;
}

export interface SingleFileSession extends BoundViteEndpoint {
  readonly folder: string;
  readonly notesDir: string;
  readonly filePath: string;
  readonly projectDir: string;
}

export async function withSingleFileSession(
  seed: SingleFileSessionSeed,
  use: (session: SingleFileSession) => Promise<void>,
): Promise<void> {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), `ok-${seed.label}-`)));
  for (const [relPath, content] of Object.entries(seed.files)) {
    const path = join(folder, relPath);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content, 'utf-8');
  }
  const filePath = join(folder, seed.note);
  const notesDir = dirname(filePath);
  const brainDir = createEphemeralBrainDir(notesDir);

  const viteCacheDir = prepareViteCacheDir(seed.label);
  const serverLog = openServerLog(seed.label);
  const request = createViteStartupRequest('::1');
  const proc = spawn('pnpm', ['run', 'dev', '--host', request.host], {
    cwd: APP_PACKAGE_ROOT,
    detached: true,
    env: {
      ...process.env,
      ...request.environment,
      OK_TEST_CONTENT_DIR: notesDir,
      OK_TEST_VITE_CACHE_DIR: viteCacheDir,
      OK_TEST_SKIP_I18N_COMPILE: '1',
      OK_TEST_SINGLE_DOC_REL_PATH: relative(notesDir, filePath),
      OK_TEST_BRAIN_DIR: brainDir,
      NO_COLOR: process.env.NO_COLOR ?? '1',
    },
    stdio: ['ignore', serverLog.fd, 'inherit'],
  });
  const pending = beginViteStartup(request, proc);

  let endpoint: BoundViteEndpoint;
  try {
    endpoint = await Promise.race([
      (async () => {
        const { port, baseURL } = await waitForBoundViteEndpoint(pending, 60_000);
        await waitForHttpReady(baseURL, 60_000, proc, pending.startedAt);
        await checkCollabSync(port, 10_000, '::1');
        return { port, baseURL };
      })(),
      new Promise<never>((_, reject) => {
        proc.once('error', (err) => reject(err));
        proc.once('exit', (code, signal) => {
          if (code !== null)
            reject(
              new Error(
                `dev server exited early: code=${code} signal=${signal}\n--- dev server log tail (${serverLog.path}) ---\n${tailServerLog(serverLog)}`,
              ),
            );
        });
      }),
    ]);
  } catch (err) {
    try {
      await killGracefully(proc);
    } finally {
      closeServerLog(serverLog);
      removeAllDuringTeardown(folder, brainDir, viteCacheDir, request.receiptDir);
    }
    throw err;
  }

  try {
    await use({ ...endpoint, folder, notesDir, filePath, projectDir: brainDir });
  } finally {
    try {
      await killGracefully(proc);
    } finally {
      closeServerLog(serverLog);
      removeAllDuringTeardown(serverLog.path, folder, brainDir, viteCacheDir, request.receiptDir);
    }
  }
}
