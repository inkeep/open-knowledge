import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DocumentSchema } from '@inkeep/openknowledge-core';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { z } from 'zod';
import { HARNESS_BOOT_TIMEOUT_MS } from '../harness-boot-timeout';
import { createPageRequest, createTestServer, type TestServer } from '../test-harness';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

async function postCreate(body: Record<string, unknown>): Promise<Response> {
  return createPageRequest(server.port, body);
}

describe('documents create envelope (/v1)', () => {
  test('happy path emits a document receipt with application/json', async () => {
    const path = `create-page-${crypto.randomUUID().slice(0, 8)}.md`;
    const res = await postCreate({ path });
    expect(res.status).toBe(201);
    expect(res.headers.get('content-type')).toBe('application/json');

    const body = await res.json();
    const parsed = z.object({ document: DocumentSchema }).safeParse(body);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.document.path).toBe(path);
    }
    expect((body as Record<string, unknown>).ok).toBeUndefined();
  });

  test('missing path emits urn:openknowledge:error:invalid-request', async () => {
    const res = await postCreate({});
    expect(res.status).toBe(400);
    expect(res.headers.get('content-type')).toBe('application/json');

    const body = await res.json();
    const parsed = z.object({ code: z.string(), message: z.string() }).safeParse(body);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.code).toBe('BAD_REQUEST');
      expect(body).not.toHaveProperty('instance');
    }
  });

  test('a text-file extension creates a document', async () => {
    const res = await postCreate({ path: 'no-ext.txt' });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ document: { path: 'no-ext.txt' } });
  });

  test('reserved docname emits urn:openknowledge:error:reserved-doc-name', async () => {
    const res = await postCreate({ path: '__system__' });
    expect(res.status).toBe(400);
    const body = await res.json();
    const parsed = z.object({ code: z.string(), message: z.string() }).safeParse(body);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.code).toBe('RESERVED_DOC_NAME');
    }
  });

  test('rejects a .openknowledge/skills/** target and writes nothing', async () => {
    const relPath = 'skills/phantom-from-create-page/SKILL.md';
    const res = await postCreate({ path: `.openknowledge/${relPath}` });
    expect(res.status).toBe(400);
    const body = await res.json();
    const parsed = z.object({ code: z.string(), message: z.string() }).safeParse(body);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.code).toBe('RESERVED_DOC_NAME');
    }
    expect(existsSync(join(server.contentDir, '.openknowledge', relPath))).toBe(false);
  });

  test('rejects a bare .openknowledge/-rooted target and writes nothing', async () => {
    const res = await postCreate({ path: '.openknowledge/local/sneaky.md' });
    expect(res.status).toBe(400);
    const body = await res.json();
    const parsed = z.object({ code: z.string(), message: z.string() }).safeParse(body);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.code).toBe('RESERVED_DOC_NAME');
    }
    expect(existsSync(join(server.contentDir, '.openknowledge', 'local', 'sneaky.md'))).toBe(false);
  });

  test('path traversal emits urn:openknowledge:error:path-escape', async () => {
    const res = await postCreate({ path: '../escape.md' });
    expect(res.status).toBe(400);
    const body = await res.json();
    const parsed = z.object({ code: z.string(), message: z.string() }).safeParse(body);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.code).toBe('BAD_REQUEST');
    }
  });

  test('duplicate path emits urn:openknowledge:error:doc-already-exists', async () => {
    const path = `dup-${crypto.randomUUID().slice(0, 8)}.md`;
    const first = await postCreate({ path });
    expect(first.status).toBe(201);

    const second = await postCreate({ path });
    expect(second.status).toBe(409);
    expect(second.headers.get('content-type')).toBe('application/json');

    const body = await second.json();
    const parsed = z.object({ code: z.string(), message: z.string() }).safeParse(body);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.code).toBe('DOC_ALREADY_EXISTS');
    }
  });
});
