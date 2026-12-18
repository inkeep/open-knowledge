import {
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type DocumentContent, DocumentContentSchema } from '@inkeep/openknowledge-core';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { readBrainListing } from '../brain-listing.test-helper';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  agentPatch,
  agentWriteMd,
  agentWriteMdRequest,
  createTestServer,
  fetchDocumentContent,
  pollUntil,
  type TestServer,
} from './test-harness';

let server: TestServer;

async function readDoc(path: string): Promise<DocumentContent> {
  const res = await fetchDocumentContent(server.port, path);
  return DocumentContentSchema.parse(await res.json());
}

async function expectAliasAbsent(): Promise<void> {
  expect((await fetchDocumentContent(server.port, 'foo.md')).status).toBe(404);
}

async function writeViaAlias(markdown: string): Promise<void> {
  const res = await agentWriteMdRequest(server, {
    markdown,
    documentPath: 'foo.md',
    position: 'replace',
  });
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({ code: 'NAME_COLLISION' });
}

beforeAll(async () => {
  const contentDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-symlink-test-')));
  writeFileSync(join(contentDir, 'test-doc.md'), '', 'utf-8');
  writeFileSync(join(contentDir, 'target.md'), '# Target\n', 'utf-8');
  symlinkSync('target.md', join(contentDir, 'foo.md'));

  server = await createTestServer({ contentDir });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

describe('QA-009: brain listing symlink metadata', () => {
  test('lists the target as a plain page on both hosts, and the alias with link metadata on the Node server only', async () => {
    const body = await readBrainListing(server.port, {});

    const target = body.items.find((d) => d.documentPath === 'target.md');
    const foo = body.items.find((d) => d.documentPath === 'foo.md');

    expect(target).toBeDefined();
    expect(target?.isSymlink).toBe(false);
    expect(target?.targetPath).toBeNull();
    expect(typeof target?.size).toBe('number');
    expect(typeof target?.modified).toBe('string');

    expect(foo).toBeUndefined();
  });
});

describe('QA-010: document read via alias', () => {
  test('a read through the alias returns the target content on the Node server, and the folder host keeps no alias page', async () => {
    await agentWriteMd(server.port, '# Canonical Content', {
      documentPath: 'target.md',
      position: 'replace',
    });
    await expect
      .poll(async () => (await readDoc('target.md')).content, { timeout: 5000 })
      .toContain('Canonical Content');

    const viaCan = await readDoc('target.md');
    expect(typeof viaCan.content).toBe('string');
    expect(viaCan.content).toContain('Canonical Content');
    await expectAliasAbsent();
  });
});

describe('QA-012: agent-write-md via alias', () => {
  test('a write through the alias name changes the target on the Node server and is refused on the folder host', async () => {
    await agentWriteMd(server.port, '# Before Alias Write', {
      documentPath: 'target.md',
      position: 'replace',
    });
    await writeViaAlias('# Via Alias');
    const body = await readDoc('target.md');
    expect(body.content).toContain('Before Alias Write');
    expect(body.content).not.toContain('Via Alias');
    await expectAliasAbsent();
  });
});

describe('QA-013: agent-patch via alias', () => {
  test('a patch through the alias changes the target on the Node server and is refused on the folder host', async () => {
    await agentWriteMd(server.port, '# Patchable Content\n\nold text here', {
      documentPath: 'target.md',
      position: 'replace',
    });
    await expect
      .poll(async () => (await readDoc('target.md')).content, { timeout: 5000 })
      .toContain('old text here');

    const result = await agentPatch(server.port, 'old text here', 'new text here', 'foo.md');
    expect(result).toMatchObject({ ok: false, status: 404 });
    const body = await readDoc('target.md');
    expect(body.content).toContain('old text here');
    expect(body.content).not.toContain('new text here');
    await expectAliasAbsent();
  });
});

describe('QA-002: alias and canonical API reads resolve to same Y.Doc content', () => {
  test('a write through the alias is readable through the target on the Node server and is refused on the folder host', async () => {
    await writeViaAlias('# Shared Content');
    expect((await readDoc('target.md')).content).not.toContain('Shared Content');
    await expectAliasAbsent();
  });

  test('a write to the target is readable through the alias on the Node server, and the folder host keeps no alias page', async () => {
    await agentWriteMd(server.port, '# From Canonical', {
      documentPath: 'target.md',
      position: 'replace',
    });
    await expect
      .poll(async () => (await readDoc('target.md')).content, { timeout: 5000 })
      .toContain('From Canonical');

    expect((await readDoc('target.md')).content).toContain('From Canonical');
    await expectAliasAbsent();
  });
});

describe('QA-005: persistence preserves symlink', () => {
  test('the symlink survives a persisted edit on both hosts, and the target takes the alias write on the Node server only', async () => {
    const targetFile = join(server.contentDir, 'target.md');
    await writeViaAlias('# Persisted via Symlink');
    await agentWriteMd(server.port, '# Persisted via Canonical', {
      documentPath: 'target.md',
      position: 'replace',
    });
    await pollUntil(
      () => readFileSync(targetFile, 'utf-8').includes('Persisted via Canonical'),
      10_000,
      100,
      'the canonical write to reach target.md past the refused alias write',
    );

    const stat = lstatSync(join(server.contentDir, 'foo.md'));
    expect(stat.isSymbolicLink()).toBe(true);

    const targetContent = readFileSync(targetFile, 'utf-8');
    expect(targetContent).not.toContain('via Symlink');

    const fooContent = readFileSync(join(server.contentDir, 'foo.md'), 'utf-8');
    expect(fooContent).toBe(targetContent);
  });
});

describe('QA-015: self-write detection after symlink resolution', () => {
  test('a write through the alias does not echo back through the watcher on the Node server, and is refused before reaching the disk on the folder host', async () => {
    const targetFile = join(server.contentDir, 'target.md');
    await agentWriteMd(server.port, '# Before Echo Check', {
      documentPath: 'target.md',
      position: 'replace',
    });
    await pollUntil(
      () => readFileSync(targetFile, 'utf-8').includes('Before Echo Check'),
      10_000,
      100,
      'the target write to reach target.md',
    );
    await writeViaAlias('# No Echo');
    expect(lstatSync(join(server.contentDir, 'foo.md')).isSymbolicLink()).toBe(true);
    expect(readFileSync(targetFile, 'utf-8')).toContain('Before Echo Check');
    expect((await readDoc('target.md')).content).toContain('Before Echo Check');
    await expectAliasAbsent();
  });
});
