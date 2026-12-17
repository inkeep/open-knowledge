import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createLocalApiClient } from '@inkeep/openknowledge-core/local-api';
import { getMetrics } from '@inkeep/openknowledge-server';
import { afterEach, describe, expect, test } from 'vitest';
import { configureTestGitRepository } from '../../../../test-support/configure-git-fixture.test-helper.ts';
import {
  agentWriteMd,
  createTestClient,
  createTestServer,
  pollUntil,
  recheckLocalFiles,
  type TestClient,
  type TestServer,
} from './test-harness';

const FIRST = '# Plan\n\nFirst draft.\n';
const SECOND = '# Plan\n\nSecond draft.\n';

let server: TestServer | undefined;
let client: TestClient | undefined;

afterEach(async () => {
  await client?.cleanup();
  client = undefined;
  await server?.cleanup();
  server = undefined;
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args],
    {
      cwd,
      encoding: 'utf8',
      stdio: 'pipe',
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
        ),
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
      },
    },
  );
}

async function writtenTwice(
  name: string,
  between?: (s: TestServer, file: string) => void,
): Promise<{ s: TestServer; c: TestClient; documentPath: string; file: string }> {
  const s = await createTestServer({ debounce: 50, maxDebounce: 200 });
  server = s;
  const documentPath = `${name}-${crypto.randomUUID()}.md`;
  const file = join(s.contentDir, documentPath);
  await agentWriteMd(s.port, FIRST, { documentPath, position: 'replace' });
  await pollUntil(
    () => existsSync(file) && readFileSync(file, 'utf-8') === FIRST,
    10_000,
    25,
    'the first draft on disk',
  );
  between?.(s, file);
  await agentWriteMd(s.port, SECOND, { documentPath, position: 'replace' });
  await pollUntil(() => readFileSync(file, 'utf-8') === SECOND, 10_000, 25, 'the second draft');
  const c = await createTestClient(s.port, documentPath);
  client = c;
  await pollUntil(() => c.ytext.toString() === SECOND);
  return { s, c, documentPath, file };
}

async function noticesFor(s: TestServer, documentPath: string) {
  const api = createLocalApiClient({ validation: 'except-outputs', origin: s.baseUrl });
  const { items: notices } = await api.docNotices.list({});
  return notices.filter((notice) => notice.kind !== 'unknown' && notice.path === documentPath);
}

describe('an exact older copy of text OpenKnowledge replaced on disk in the last 30 minutes', () => {
  test('keeps the newer text live and on disk, with no notice', async () => {
    const { s, c, documentPath, file } = await writtenTwice('older-copy');
    const olderCopiesBefore = getMetrics().staleExternalWriteRefused;
    writeFileSync(file, FIRST, 'utf-8');

    await recheckLocalFiles(s);
    await pollUntil(() => readFileSync(file, 'utf-8') === SECOND, 5_000, 25, 'newer text on disk');
    expect(c.ytext.toString()).toBe(SECOND);
    await pollUntil(
      () => getMetrics().staleExternalWriteRefused > olderCopiesBefore,
      5_000,
      25,
      'the older copy to be kept out',
    );
    expect(await noticesFor(s, documentPath)).toEqual([]);
  });

  test('a branch switched away and back brings back the committed text with no notice', async () => {
    const { s, c, documentPath, file } = await writtenTwice('older-copy-branch', (s, written) => {
      git(s.contentDir, 'init', '-q', '-b', 'main');
      configureTestGitRepository(s.contentDir);
      git(s.contentDir, 'add', written);
      git(s.contentDir, 'commit', '-q', '-m', 'first draft');
      git(s.contentDir, 'branch', 'other');
    });
    await recheckLocalFiles(s);
    git(s.contentDir, 'checkout', '-qf', 'other');
    git(s.contentDir, 'checkout', '-q', 'main');
    expect(readFileSync(file, 'utf-8')).toBe(FIRST);

    await recheckLocalFiles(s);
    await pollUntil(() => c.ytext.toString() === FIRST, 5_000, 25, 'the committed text live');
    expect(readFileSync(file, 'utf-8')).toBe(FIRST);
    expect(await noticesFor(s, documentPath)).toEqual([]);
  });
});
