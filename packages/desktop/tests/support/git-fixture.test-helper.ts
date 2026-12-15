import assert from 'node:assert/strict';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { inspectGitRepository } from '@inkeep/openknowledge-core/git-repository';
import { EPHEMERAL_BRAIN_DIR_PREFIX } from '@inkeep/openknowledge-server';
import type { Page } from '@playwright/test';
import { configureTestGitRepository } from '../../../../test-support/configure-git-fixture.test-helper.ts';

async function waitForServerReady(brainDir: string, apiOrigin: string): Promise<void> {
  const response = await fetch(new URL('/v1/brains/local/server', apiOrigin), {
    headers: { 'openknowledge-connection-type': 'desktop' },
  });
  await response.arrayBuffer();
  if (!response.ok) {
    throw new Error(`Server readiness failed for ${brainDir}: HTTP ${response.status}`);
  }
}

function configureRepositories(brainDir: string): void {
  const main = inspectGitRepository(brainDir);
  if (main.kind === 'repository') {
    if (
      main.repository.kind === 'linked' ||
      existsSync(join(main.repository.gitDir, 'HEAD')) ||
      existsSync(join(main.repository.gitDir, 'config'))
    ) {
      configureTestGitRepository(brainDir);
    }
  } else if (main.kind !== 'absent') {
    throw new Error(`Cannot inspect fixture repository at ${brainDir}: ${main.kind}`);
  }
}

export async function configureBrainGitRepositories(
  brainDir: string,
  apiOrigin: string,
): Promise<void> {
  await waitForServerReady(brainDir, apiOrigin);
  configureRepositories(brainDir);
}

export async function configureDesktopGitRepositories(page: Page, brainDir: string): Promise<void> {
  const apiOrigin = await page.evaluate(() => window.okDesktop?.config.apiOrigin);
  if (!apiOrigin) throw new Error(`Desktop fixture has no server origin for ${brainDir}`);
  await configureBrainGitRepositories(brainDir, apiOrigin);
}

export function readTestServerRepository(
  lockDir: string,
  stateDirOf: (brainDir: string) => string = (brainDir) => brainDir,
): {
  projectDir: string;
  apiOrigin: string;
  port: number;
} {
  const lockPath = join(lockDir, 'server.lock');
  for (const path of [dirname(dirname(lockDir)), dirname(lockDir), lockDir, lockPath]) {
    if (lstatSync(path).isSymbolicLink()) {
      throw new Error(`Fixture server path is a symlink: ${path}`);
    }
  }
  const lock: unknown = JSON.parse(readFileSync(lockPath, 'utf8'));
  assert(lock !== null && typeof lock === 'object', `Invalid fixture metadata at ${lockPath}`);
  assert(
    'worktreeRoot' in lock &&
      typeof lock.worktreeRoot === 'string' &&
      isAbsolute(lock.worktreeRoot),
    `Invalid fixture root at ${lockPath}`,
  );
  assert('url' in lock && typeof lock.url === 'string', `Missing fixture URL at ${lockPath}`);
  assert(
    'port' in lock && typeof lock.port === 'number' && lock.port > 0,
    `Invalid fixture port at ${lockPath}`,
  );
  const brainDir = realpathSync(lock.worktreeRoot);
  if (realpathSync(lockDir) !== join(stateDirOf(brainDir), '.openknowledge', 'local')) {
    throw new Error(`Fixture server root does not own ${lockPath}`);
  }
  const url = new URL(lock.url);
  if (Number(url.port) !== lock.port) {
    throw new Error(`Fixture server URL does not match port at ${lockPath}`);
  }
  return { projectDir: brainDir, apiOrigin: url.origin, port: lock.port };
}

export function findEphemeralTestBrain(ownedTempDir: string, apiOrigin: string): string {
  const tempDir = realpathSync(ownedTempDir);
  const origin = new URL(apiOrigin).origin;
  const matches: string[] = [];
  for (const entry of readdirSync(tempDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(EPHEMERAL_BRAIN_DIR_PREFIX)) continue;
    const brainDir = join(tempDir, entry.name);
    const lockDir = join(brainDir, '.openknowledge', 'local');
    if (!existsSync(join(lockDir, 'server.lock'))) continue;
    const server = readTestServerRepository(lockDir);
    if (server.projectDir !== brainDir) {
      throw new Error(`Ephemeral fixture root does not match ${brainDir}`);
    }
    if (server.apiOrigin === origin) matches.push(brainDir);
  }
  const brainDir = matches[0];
  if (matches.length !== 1 || brainDir === undefined) {
    throw new Error(`Expected one ephemeral fixture for ${origin}; found ${matches.length}`);
  }
  return brainDir;
}

export async function configureEphemeralGitRepositories(
  brainDir: string,
  apiOrigin: string,
): Promise<void> {
  await waitForServerReady(brainDir, apiOrigin);
  const root = realpathSync(brainDir);
  if (!basename(root).startsWith(EPHEMERAL_BRAIN_DIR_PREFIX)) {
    throw new Error(`Unexpected ephemeral fixture root ${root}`);
  }
  configureRepositories(root);
}
