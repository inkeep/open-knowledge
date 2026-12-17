import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { writeDocumentAt } from '../write-document.test-helper.ts';
import {
  cliFetch,
  createTestClient,
  createTestServer,
  getServerState,
  pollUntil,
  type TestClient,
  type TestServer,
} from './test-harness.ts';

const SKILL_REFERENCE = '# Notes\n\n leading and trailing spaces   \n\nplain\n';
const SKILL_REFERENCE_OUTSIDE = `${SKILL_REFERENCE}\nappended outside\n`;
const SKILL_REFERENCE_FIRST = `${SKILL_REFERENCE_OUTSIDE}\nfirst skill editor append\n`;
const SKILL_REFERENCE_SECOND = `${SKILL_REFERENCE_FIRST}\nsecond skill editor append\n`;
const SKILL_REFERENCE_EDITED = `${SKILL_REFERENCE}\nappended by the skill editor\n`;

let server: TestServer | undefined;

const clients: TestClient[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.cleanup()));
  await server?.cleanup();
  server = undefined;
});

function liveText(s: TestServer, documentPath: string): string | undefined {
  return getServerState(s, documentPath)?.ytext.toString();
}

async function settledOnDisk(
  s: TestServer,
  documentPath: string,
  file: string,
  landed: (disk: string) => boolean,
): Promise<string> {
  let disk = '';
  await pollUntil(
    () => {
      disk = readFileSync(file, 'utf-8');
      return landed(disk) && liveText(s, documentPath) === disk;
    },
    10_000,
    25,
    'the written page to settle on disk and live',
  );
  return disk;
}

async function openPage(s: TestServer, documentPath: string, content: string): Promise<TestClient> {
  const client = await createTestClient(s.port, documentPath, { createOnStoreBacked: false });
  clients.push(client);
  await pollUntil(() => client.ytext.toString() === content, 10_000, 25, 'the open page to load');
  return client;
}

async function putSkillFile(
  s: TestServer,
  documentPath: string,
  content: string,
): Promise<Response> {
  return writeDocumentAt(`${s.baseUrl}/v1/brains/local`, documentPath, {
    content,
    mode: 'replace',
  });
}

async function createSkillReference(
  s: TestServer,
): Promise<{ readonly documentPath: string; readonly file: string }> {
  const created = await cliFetch(`${s.baseUrl}/v1/brains/local/skills/bytes-skill`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      body: '# Bytes\n',
      frontmatter: { name: 'bytes-skill', description: 'keeps bytes' },
    }),
  });
  expect(created.status, await created.clone().text()).toBe(201);
  const skillDir = ((await created.json()) as { path: string }).path.replace(/\/SKILL\.md$/, '');
  const documentPath = `${skillDir}/references/notes.md`;
  const seeded = await putSkillFile(s, documentPath, SKILL_REFERENCE);
  expect(seeded.status, await seeded.clone().text()).toBe(200);
  return { documentPath, file: join(s.contentDir, skillDir, 'references', 'notes.md') };
}

async function putReference(
  s: TestServer,
  page: { readonly documentPath: string; readonly file: string },
  content: string,
  marker: string,
): Promise<string> {
  const res = await putSkillFile(s, page.documentPath, content);
  expect(res.status, await res.clone().text()).toBe(200);
  return settledOnDisk(s, page.documentPath, page.file, (text) => text.includes(marker));
}

describe('a skill editor write keeps the bytes it wrote', () => {
  test('an open reference page keeps an untouched paragraph with leading and trailing spaces', async () => {
    server = await createTestServer();
    const s = server;
    const page = await createSkillReference(s);
    const client = await openPage(s, page.documentPath, SKILL_REFERENCE);

    const disk = await putReference(
      s,
      page,
      SKILL_REFERENCE_EDITED,
      'appended by the skill editor',
    );

    expect(disk).toBe(SKILL_REFERENCE_EDITED);
    expect(liveText(s, page.documentPath)).toBe(SKILL_REFERENCE_EDITED);
    await pollUntil(
      () => client.ytext.toString() === SKILL_REFERENCE_EDITED,
      10_000,
      25,
      'the open client to hold the written bytes',
    );
  }, 60_000);

  test('a second skill editor write after an outside write keeps leading and trailing spaces', async () => {
    server = await createTestServer();
    const s = server;
    const page = await createSkillReference(s);
    await openPage(s, page.documentPath, SKILL_REFERENCE);
    writeFileSync(page.file, SKILL_REFERENCE_OUTSIDE, 'utf-8');
    await settledOnDisk(
      s,
      page.documentPath,
      page.file,
      (text) => text === SKILL_REFERENCE_OUTSIDE,
    );

    const first = await putReference(s, page, SKILL_REFERENCE_FIRST, 'first skill editor append');
    expect(first).toBe(SKILL_REFERENCE_FIRST);
    expect(liveText(s, page.documentPath)).toBe(SKILL_REFERENCE_FIRST);

    const second = await putReference(
      s,
      page,
      SKILL_REFERENCE_SECOND,
      'second skill editor append',
    );
    expect(second).toBe(SKILL_REFERENCE_SECOND);
    expect(liveText(s, page.documentPath)).toBe(SKILL_REFERENCE_SECOND);
  }, 60_000);
});
