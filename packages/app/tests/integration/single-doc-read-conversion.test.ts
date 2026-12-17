import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DocumentContent, DocumentItem } from '@inkeep/openknowledge-core';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { readListedDocumentNames } from '../brain-listing.test-helper';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  agentWriteMdRequest,
  createTestClient,
  createTestServer,
  fetchDocumentContent,
  fetchDocumentHeadingsAtPath,
  fetchDocumentLookup,
  type PublicApiErrorBody,
  pollUntil,
  type TestServer,
} from './test-harness';

const TARGET_MARKDOWN = '# Aliased Title\n\n## Sub Section\n\nbody\n';

interface PageHeadingsBody {
  document: DocumentItem;
  items: Array<{ level: number; text: string; slug: string }>;
}

async function getDocument(port: number, path: string) {
  const res = await fetchDocumentContent(port, path);
  return { status: res.status, body: (await res.json()) as DocumentContent };
}

async function getHeadings(port: number, path: string) {
  const res = await fetchDocumentHeadingsAtPath(port, path);
  return { status: res.status, body: (await res.json()) as PageHeadingsBody };
}

describe('single-doc read conversion — local-profile deltas', () => {
  let server: TestServer;

  beforeAll(async () => {
    const contentDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-single-doc-read-')));
    writeFileSync(join(contentDir, 'test-doc.md'), '', 'utf-8');
    writeFileSync(join(contentDir, 'target.md'), TARGET_MARKDOWN, 'utf-8');
    symlinkSync('target.md', join(contentDir, 'foo.md'));
    writeFileSync(join(contentDir, '.gitignore'), 'secret.md\n', 'utf-8');
    writeFileSync(join(contentDir, 'secret.md'), '# Hidden\n\n## Secret Section\n', 'utf-8');
    writeFileSync(join(contentDir, 'visible.md'), '# Visible\n\n## Visible Section\n', 'utf-8');
    writeFileSync(join(contentDir, 'toctou.md'), '# Toctou\n\n## Doomed\n', 'utf-8');
    writeFileSync(join(contentDir, 'liveedit.md'), 'seed body, no headings\n', 'utf-8');
    server = await createTestServer({ contentDir });
  }, HARNESS_BOOT_TIMEOUT_MS);

  afterAll(async () => {
    await server.cleanup();
  });

  test('a symlink-aliased documentPath answers like its target on the Node server, and on the folder host reads 404 while a write through it is refused', async () => {
    const [docFoo, docTarget] = await Promise.all([
      getDocument(server.port, 'foo.md'),
      getDocument(server.port, 'target.md'),
    ]);
    const [headFoo, headTarget] = await Promise.all([
      getHeadings(server.port, 'foo.md'),
      getHeadings(server.port, 'target.md'),
    ]);
    expect(docTarget.status).toBe(200);
    expect(headTarget.status).toBe(200);
    expect(headTarget.body.items.length).toBeGreaterThanOrEqual(2);

    expect(docFoo.status).toBe(404);
    expect(headFoo.status).toBe(404);
    const write = await agentWriteMdRequest(server, {
      markdown: '# Via Alias\n',
      documentPath: 'foo.md',
      position: 'replace',
    });
    expect(write.status).toBe(409);
    const refusal = (await write.json()) as PublicApiErrorBody;
    expect(refusal.code).toBe('NAME_COLLISION');
    expect(lstatSync(join(server.contentDir, 'foo.md')).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(server.contentDir, 'target.md'), 'utf-8')).toBe(TARGET_MARKDOWN);
    expect((await getDocument(server.port, 'target.md')).body.content).toBe(docTarget.body.content);
    expect(await readListedDocumentNames(server.port)).not.toContain('foo.md');
  });

  test('a .gitignore-excluded on-disk doc 404s where existsSync served it before', async () => {
    const listed = await readListedDocumentNames(server.port);
    expect(listed).toContain('visible.md');
    expect(listed).not.toContain('secret.md');

    const doc = await getDocument(server.port, 'secret.md');
    expect(doc.status).toBe(404);
    const head = await getHeadings(server.port, 'secret.md');
    expect(head.status).toBe(404);

    const visible = await getDocument(server.port, 'visible.md');
    expect(visible.status).toBe(200);
    expect(visible.body.content).toContain('Visible');
  });

  test('write side of the excluded-file asymmetry: a write loads the doc, making it readable', async () => {
    const writeRes = await agentWriteMdRequest(server.port, {
      markdown: '# Written\n\n## Now Loaded\n',
      position: 'replace',
      documentPath: 'secret.md',
    });
    expect(writeRes.ok).toBe(true);
    await pollUntil(() => server.hocuspocus.documents.has('secret.md'), 5_000, 25);

    const doc = await getDocument(server.port, 'secret.md');
    expect(doc.status).toBe(200);
    expect(doc.body.content).toContain('Written');
  });

  test('a deleted document reads 404, never a clean-but-wrong empty 200', async () => {
    const before = await getDocument(server.port, 'toctou.md');
    expect(before.status).toBe(200);

    rmSync(join(server.contentDir, 'toctou.md'));
    await pollUntil(
      async () => !(await readListedDocumentNames(server.port)).includes('toctou.md'),
      15_000,
      50,
    );

    const after = await getDocument(server.port, 'toctou.md');
    expect(after.status).toBe(404);
  });

  test('a reserved path yields no document ID to list headings for: its lookup is refused with BAD_REQUEST', async () => {
    const res = await fetchDocumentLookup(server.port, '__system__');
    expect(res.status).toBe(400);
    const body = (await res.json()) as PublicApiErrorBody;
    expect(body.code).toBe('RESERVED_DOCUMENT_NAME');
  });

  test('listDocumentHeadings reflects a loaded document live edit before it persists', async () => {
    const client = await createTestClient(server.port, 'liveedit.md', {
      skipInvariantWatcher: true,
    });
    const empty = await getHeadings(server.port, 'liveedit.md');
    expect(empty.status).toBe(200);
    expect(empty.body.items).toEqual([]);

    client.ytext.insert(0, '# Live Title\n\n## Live Section\n\n');
    await pollUntil(() => client.provider.unsyncedChanges === 0, 10_000, 50);
    await pollUntil(
      async () => {
        const h = await getHeadings(server.port, 'liveedit.md');
        return h.body.items.some((x) => x.text === 'Live Title');
      },
      10_000,
      50,
    );
    const outline = await getHeadings(server.port, 'liveedit.md');
    expect(outline.status).toBe(200);
    expect(outline.body.items.map((h) => h.text)).toEqual(['Live Title', 'Live Section']);
    await client.cleanup();
  });
});

describe('single-doc read conversion — managed-artifact carve-out (Δ2)', () => {
  let server: TestServer;
  let tmpHome: string;

  beforeAll(async () => {
    tmpHome = mkdtempSync(join(tmpdir(), 'ok-carveout-home-'));
    mkdirSync(join(tmpHome, '.agents', 'skills'), { recursive: true });
    server = await createTestServer({ configHomedirOverride: tmpHome });
  }, HARNESS_BOOT_TIMEOUT_MS);

  afterAll(async () => {
    await server.cleanup();
    rmSync(tmpHome, { recursive: true, force: true });
  });

  test('a managed-artifact skill path yields no document ID to list headings for: its lookup is refused instead of reading it from disk', async () => {
    const skillDir = join(tmpHome, '.agents', 'skills', 'carveout-skill');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: carveout-skill\ndescription: A skill for the carve-out test.\n---\n\n## Overview\n\nWhat this skill does.\n',
      'utf-8',
    );

    const res = await fetchDocumentLookup(server.port, '__skill__/global/carveout-skill.md');
    expect(res.status).toBe(400);
    expect(((await res.json()) as PublicApiErrorBody).code).toBe('RESERVED_DOCUMENT_NAME');
  });
});
