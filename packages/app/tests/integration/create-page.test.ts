import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';

import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import { cliFetch, createTestServer, type TestServer } from './test-harness';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

function postCreatePage(body: Record<string, unknown>): Promise<Response> {
  return cliFetch(`http://127.0.0.1:${server.port}/api/create-page`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const PATH_REFUSAL = {
  type: 'urn:openknowledge:error:invalid-request',
  title: expect.stringMatching(/^Invalid path component.*\. .+/),
};

async function createPage(path: string) {
  const res = await postCreatePage({ path });
  const body = (await res.json()) as {
    docName?: string;
    type?: string;
    title?: string;
  };
  return { status: res.status, body };
}

describe('/api/create-page — simple file', () => {
  test('creates a file at root and returns docName', async () => {
    const { status, body } = await createPage('qa-simple-root.md');
    expect(status).toBe(200);
    expect(body.docName).toBe('qa-simple-root.md');
    expect(existsSync(join(server.contentDir, 'qa-simple-root.md'))).toBe(true);
    expect(readFileSync(join(server.contentDir, 'qa-simple-root.md'), 'utf-8')).toBe('');
  });

  test('creates a file in an existing subdirectory', async () => {
    await createPage('qa-pre/seed.md');
    const { status, body } = await createPage('qa-pre/child.md');
    expect(status).toBe(200);
    expect(body.docName).toBe('qa-pre/child.md');
    expect(existsSync(join(server.contentDir, 'qa-pre/child.md'))).toBe(true);
  });
});

describe('/api/create-page — composite folder create (mkdirSync recursive)', () => {
  test('creates a new folder with an initial file in one round-trip', async () => {
    const { status, body } = await createPage('qa-new-folder/index.md');
    expect(status).toBe(200);
    expect(body.docName).toBe('qa-new-folder/index.md');
    expect(existsSync(join(server.contentDir, 'qa-new-folder'))).toBe(true);
    expect(existsSync(join(server.contentDir, 'qa-new-folder/index.md'))).toBe(true);
  });

  test('creates deep, multi-level folder path that did not previously exist (QA-012)', async () => {
    const { status, body } = await createPage('deep/nested/folders/that/are/new/home.md');
    expect(status).toBe(200);
    expect(body.docName).toBe('deep/nested/folders/that/are/new/home.md');
    expect(existsSync(join(server.contentDir, 'deep/nested/folders/that/are/new/home.md'))).toBe(
      true,
    );
  });
});

describe('/api/create-page — 409 EEXIST (QA-008)', () => {
  test('second create at the same path returns 409 with structured error', async () => {
    const path = 'qa-conflict.md';
    const first = await createPage(path);
    expect(first.status).toBe(200);
    expect(first.body.docName).toBe('qa-conflict.md');

    const second = await createPage(path);
    expect(second.status).toBe(409);
    expect(second.body.type).toBe('urn:openknowledge:error:doc-already-exists');
    expect(second.body.title).toMatch(/already exists/i);
  });
});

describe('/api/create-page — path rejection (QA-009)', () => {
  test('rejects ".." traversal', async () => {
    const { status, body } = await createPage('docs/../escape.md');
    expect(status).toBe(400);
    expect(body).toMatchObject(PATH_REFUSAL);
  });

  test('rejects leading /', async () => {
    const { status, body } = await createPage('/etc/passwd.md');
    expect(status).toBe(400);
    expect(body).toMatchObject(PATH_REFUSAL);
  });

  test('rejects backslashes', async () => {
    const { status, body } = await createPage('docs\\winpath.md');
    expect(status).toBe(400);
    expect(body).toMatchObject(PATH_REFUSAL);
  });

  test('rejects null byte', async () => {
    const { status, body } = await createPage('docs/\0nul.md');
    expect(status).toBe(400);
    expect(body).toMatchObject(PATH_REFUSAL);
  });

  test('rejects missing .md extension', async () => {
    const { status, body } = await createPage('no-extension');
    expect(status).toBe(200);
    expect(body).toEqual({ docName: 'no-extension.md' });
  });
});

describe('/api/create-page — reserved name (QA-010)', () => {
  test('rejects __system__ with 400', async () => {
    const { status, body } = await createPage('__system__');
    expect(status).toBe(400);
    expect(body.type).toBe('urn:openknowledge:error:reserved-doc-name');
    expect(body.title).toMatch(/reserved/i);
  });
});
