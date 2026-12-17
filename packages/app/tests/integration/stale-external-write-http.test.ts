import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLocalApiClient } from '@inkeep/openknowledge-core/local-api';
import { getMetrics } from '@inkeep/openknowledge-server';
import { afterEach, describe, expect, test } from 'vitest';
import {
  agentWriteMd,
  agentWriteMdRequest,
  createTestServer,
  getServerState,
  recheckLocalFiles,
  type TestServer,
} from './test-harness';

const APPLIED_MARKER = 'applied-before-final-disk-read';
let server: TestServer | undefined;
let brainDir: string | undefined;

afterEach(async () => {
  await server?.cleanup();
  server = undefined;
  if (brainDir) rmSync(brainDir, { recursive: true, force: true });
  brainDir = undefined;
});

async function prepareRace(extension: '.md' | '.mdx') {
  brainDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-stale-http-')));
  const contentDir = join(brainDir, 'notes');
  mkdirSync(contentDir);
  const documentPath = `race-${randomUUID()}${extension}`;
  const file = documentPath;
  const path = join(contentDir, file);
  writeFileSync(path, '# Original\n\noriginal-body\n');
  const target = await createTestServer({
    contentDir,
    projectDir: brainDir,
    debounce: 50,
    maxDebounce: 200,
  });
  server = target;
  const stale = readFileSync(path, 'utf-8');
  await agentWriteMd(target.port, 'acknowledged-body\n', {
    documentPath: file,
    position: 'append',
  });
  const source = getServerState(target, documentPath)?.ytext;
  if (!source) throw new Error('Expected a loaded document after the acknowledged write');
  const restoreAfterEdit = () => {
    if (!source.toString().includes(APPLIED_MARKER)) return;
    source.unobserve(restoreAfterEdit);
    writeFileSync(path, stale);
  };
  source.observe(restoreAfterEdit);
  return { target, documentPath, file, path, source };
}

describe('stale external write discovered by the final HTTP disk flush', () => {
  test.each(['.md', '.mdx'] as const)(
    'single write keeps the edit and reports the stale copy for %s',
    async (extension) => {
      const race = await prepareRace(extension);
      const olderCopiesBefore = getMetrics().staleExternalWriteRefused;
      const response = await agentWriteMdRequest(race.target.baseUrl, {
        documentPath: race.file,
        markdown: `${APPLIED_MARKER}\n`,
        position: 'append',
      });

      expect(response.status, await response.text()).toBe(200);
      await recheckLocalFiles(race.target);
      expect(race.source.toString()).toContain(APPLIED_MARKER);
      expect(race.source.toString()).toContain('acknowledged-body');
      expect(readFileSync(race.path, 'utf-8')).toBe(race.source.toString());
      expect(getMetrics().staleExternalWriteRefused).toBe(olderCopiesBefore + 1);
      const api = createLocalApiClient({
        validation: 'except-outputs',
        origin: race.target.baseUrl,
      });
      const { items: notices } = await api.docNotices.list({});
      expect(
        notices.filter((notice) => notice.kind === 'unknown' || notice.path === race.documentPath),
      ).toEqual([]);
    },
  );
});
