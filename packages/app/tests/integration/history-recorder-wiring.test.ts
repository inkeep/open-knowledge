import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
const clients: TestClient[] = [];
const ownedDirs: string[] = [];

afterEach(async () => {
  for (const c of clients.splice(0)) await c.cleanup();
  await server?.cleanup();
  server = undefined;
  unregisterExternalSkill('wiring-demo');
  for (const dir of ownedDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function edit(c: TestClient, find: string, replace: string): void {
  c.doc.transact(() => {
    const at = c.ytext.toString().indexOf(find);
    c.ytext.delete(at, find.length);
    c.ytext.insert(at, replace);
  });
}

async function flushPendingStore(s: TestServer, documentPath: string): Promise<void> {
  const id = `onStoreDocument-${documentPath}`;
  if (s.hocuspocus.debouncer.isDebounced(id)) {
    await s.hocuspocus.debouncer.executeNow(id);
  }
}

describe('the server hands its notice recorder to the stores that merge outside changes', () => {
  test('external-skill changes reach the host notices', async () => {
    const skillDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-wiring-skill-')));
    ownedDirs.push(skillDir);
    const skillPath = join(skillDir, 'SKILL.md');
    const skillSaved = '---\nname: demo\ndescription: d\n---\n\n# Demo\n\nFirst.\n';
    writeFileSync(skillPath, skillSaved, 'utf-8');
    registerExternalSkill('wiring-demo', skillDir);
    const s = await createTestServer({
      debounce: 300_000,
      maxDebounce: 600_000,
    });
    server = s;
    const live = (documentPath: string): string =>
      s.hocuspocus.documents.get(documentPath)?.getText('source').toString() ?? '';

    const skillDoc = '__extskill__/wiring-demo';
    const skill = await createTestClient(s.port, skillDoc, {
      skipInvariantWatcher: true,
      createOnStoreBacked: false,
    });
    clients.push(skill);
    await pollUntil(() => skill.ytext.toString() === skillSaved, 10_000, 25, 'the skill');
    edit(skill, 'First.', 'First, here.');
    await pollUntil(
      () => live(skillDoc).includes('First, here.'),
      10_000,
      25,
      'the skill edit to reach the host',
    );
    writeFileSync(skillPath, skillSaved.replace('First.', 'First, outside.'), 'utf-8');
    await flushPendingStore(s, skillDoc);

    const notices = async () =>
      (
        (await (await fetch(`${s.baseUrl}/v1/local/doc-notices`)).json()) as {
          items: Array<{ path: string; file: string; kind: string }>;
        }
      ).items
        .filter(({ path }) => path === skillDoc)
        .map(({ path, file, kind }) => ({ path, file, kind }));
    await pollUntil(
      async () => (await notices()).length >= 1,
      10_000,
      50,
      'the external skill notice',
    );
    expect(await notices()).toEqual([{ path: skillDoc, file: skillPath, kind: 'both_kept' }]);
  });
});
