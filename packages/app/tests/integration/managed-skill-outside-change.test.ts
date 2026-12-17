import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { externalSkillLivePath } from '@inkeep/openknowledge-core';
import { afterEach, describe, expect, test } from 'vitest';
import {
  registerExternalSkill,
  unregisterExternalSkill,
} from '../../../server/src/external-skill-registry';
import {
  createTestClient,
  createTestServer,
  pollUntil,
  type TestClient,
  type TestServer,
} from './test-harness';

let server: TestServer | undefined;
let client: TestClient | undefined;
const ownedDirs: string[] = [];

afterEach(async () => {
  await client?.cleanup();
  client = undefined;
  await server?.cleanup();
  server = undefined;
  unregisterExternalSkill('ext-demo');
  unregisterExternalSkill('demo');
  for (const dir of ownedDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const SAVED =
  '---\nname: demo\ndescription: synthetic skill\n---\n\n# Demo\n\nFirst paragraph.\n\nSecond paragraph.\n';
const HERE = SAVED.replace('First paragraph.', 'First paragraph, edited here.');
const OUTSIDE = SAVED.replace('First paragraph.', 'First paragraph, edited outside.');
const BOTH_KEPT = SAVED.replace(
  'First paragraph.',
  'First paragraph, edited here.\n\nFirst paragraph, edited outside.',
);
function ownedDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  ownedDirs.push(dir);
  return dir;
}

function liveText(s: TestServer, documentPath: string): string | null {
  return s.hocuspocus.documents.get(documentPath)?.getText('source').toString() ?? null;
}

async function startWithGlobalSkill(): Promise<{ s: TestServer; path: string; doc: string }> {
  const home = ownedDir('ok-skill-home-');
  const path = join(home, '.claude', 'skills', 'demo', 'SKILL.md');
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, SAVED, 'utf-8');
  const s = await createTestServer({
    configHomedirOverride: home,

    debounce: 300_000,
    maxDebounce: 600_000,
  });
  server = s;
  const opened = await fetch(`${s.baseUrl}/v1/local/skills/open-external`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'demo', path: dirname(path) }),
  });
  expect(opened.status).toBe(200);
  expect(await opened.json()).toEqual({ path, id: null });
  return { s, path, doc: externalSkillLivePath('demo') };
}

async function openAndEdit(
  s: TestServer,
  documentPath: string,
  edit: boolean,
): Promise<TestClient> {
  const c = await createTestClient(s.port, documentPath, {
    skipInvariantWatcher: true,
    createOnStoreBacked: false,
  });
  client = c;
  await pollUntil(() => c.ytext.toString() === SAVED, 10_000, 25, `${documentPath} to load`);
  if (edit) {
    c.doc.transact(() => {
      const at = c.ytext.toString().indexOf('First paragraph.');
      c.ytext.delete(at, 'First paragraph.'.length);
      c.ytext.insert(at, 'First paragraph, edited here.');
    });
    await pollUntil(
      () => liveText(s, documentPath) === HERE,
      10_000,
      25,
      'the edit to reach the server',
    );
  }
  return c;
}

async function flushPendingStore(s: TestServer, documentPath: string): Promise<void> {
  const id = `onStoreDocument-${documentPath}`;
  if (s.hocuspocus.debouncer.isDebounced(id)) {
    await s.hocuspocus.debouncer.executeNow(id);
  }
}

async function noticesFor(
  s: TestServer,
  documentPath: string,
): Promise<Array<Record<string, unknown>>> {
  const res = await fetch(`${s.baseUrl}/v1/local/doc-notices`);
  const body = (await res.json()) as { items?: Array<Record<string, unknown>> };
  return (body.items ?? []).filter((notice) => notice.path === documentPath);
}

describe('an outside change to a global skill', () => {
  test('a same-block collision at the save keeps both versions live and on disk, with a notice', async () => {
    const { s, path, doc } = await startWithGlobalSkill();
    await openAndEdit(s, doc, true);
    writeFileSync(path, OUTSIDE, 'utf-8');

    await flushPendingStore(s, doc);

    await pollUntil(
      () => readFileSync(path, 'utf-8') === BOTH_KEPT,
      10_000,
      25,
      'both kept on disk',
    );
    expect(liveText(s, doc)).toBe(BOTH_KEPT);
    expect(await noticesFor(s, doc)).toEqual([
      expect.objectContaining({ kind: 'both_kept', file: '~/.claude/skills/demo/SKILL.md' }),
    ]);
  });

  test('a same-block collision at the polled intake keeps both versions live and on disk', async () => {
    const { s, path, doc } = await startWithGlobalSkill();
    await openAndEdit(s, doc, true);
    writeFileSync(path, OUTSIDE, 'utf-8');

    await pollUntil(() => liveText(s, doc) === BOTH_KEPT, 10_000, 25, 'the intake to keep both');
    await pollUntil(
      () => readFileSync(path, 'utf-8') === BOTH_KEPT,
      10_000,
      25,
      'both kept on disk',
    );
  });

  test('a refresh of a skill nobody edited applies with no notice', async () => {
    const { s, path, doc } = await startWithGlobalSkill();
    await openAndEdit(s, doc, false);
    const refreshed = SAVED.replace('Second paragraph.', 'Second paragraph, refreshed.');
    writeFileSync(path, refreshed, 'utf-8');

    await pollUntil(() => liveText(s, doc) === refreshed, 10_000, 25, 'the refresh to apply');
    expect(readFileSync(path, 'utf-8')).toBe(refreshed);
    expect(await noticesFor(s, doc)).toEqual([]);
  });
});

describe('an outside change to an external skill', () => {
  test('a same-block collision at the save keeps both versions', async () => {
    const skillDir = ownedDir('ok-ext-skill-');
    const path = join(skillDir, 'SKILL.md');
    writeFileSync(path, SAVED, 'utf-8');
    registerExternalSkill('ext-demo', skillDir);
    const s = await createTestServer({
      configHomedirOverride: ownedDir('ok-ext-home-'),

      debounce: 300_000,
      maxDebounce: 600_000,
    });
    server = s;
    const documentPath = '__extskill__/ext-demo';
    await openAndEdit(s, documentPath, true);
    writeFileSync(path, OUTSIDE, 'utf-8');

    await flushPendingStore(s, documentPath);

    await pollUntil(
      () => readFileSync(path, 'utf-8') === BOTH_KEPT,
      10_000,
      25,
      'both kept on disk',
    );
    expect(liveText(s, documentPath)).toBe(BOTH_KEPT);
  });
});
