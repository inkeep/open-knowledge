import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { APP_SHELL_ORIGIN, PUBLIC_API_CORS_ALLOW_METHODS } from '@inkeep/openknowledge-server';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { rawRequest } from '../../server/src/synthetic-http.test-helper.ts';
import { brainListingUrl, documentPathOf, fetchBrainListing } from './files-listing.test-helper.ts';
import { bootFolderHostRig, type FolderHostRig } from './folder-host-rig.test-helper.ts';

let contentDir: string;
let server: FolderHostRig;
let ephemeral: FolderHostRig;

beforeAll(async () => {
  server = await bootFolderHostRig({
    'alpha.md': '# Alpha Title\n\n## Section One\n\nBody.\n',
    'beta.md': '# Beta\n\nBody.\n',
    'dist/generated.md': '# Generated\n',
    'outline.md': ['# One', '## Two', '## Three', '### Four', '## Five'].join('\n\n'),
  });
  contentDir = server.folder;
  ephemeral = await bootFolderHostRig(
    { 'note.md': '# note\n' },
    { ephemeral: true, singleDocRelPath: 'note.md' },
  );
}, 60_000);

afterAll(async () => {
  await Promise.allSettled([server?.close(), ephemeral?.close()]);
});

const documentContent = (documentPath: string) =>
  `${server.url}/v1/brains/local/documents/content?${new URLSearchParams({ path: `${documentPath}.md` })}`;

const NATIVE_READ = '/v1/brains/local/bootstrap';
const NATIVE_WRITE = '/v1/brains/local/documents';

describe('document reads over the composed listener — served natively', () => {
  test('chained route groups and the brain listing answer on one server', async () => {
    const linkGraph = await fetch(`${server.url}/v1/brains/local/links/backlinks?path=alpha.md`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(linkGraph.status).toBe(200);
    const listing = await fetch(brainListingUrl(server.port), {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(listing.status).toBe(200);
    expect(listing.headers.get('x-request-id')).not.toBeNull();
    const serverInfo = await fetch(`${server.url}/v1/brains/local/bootstrap`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(serverInfo.status).toBe(200);
  });

  test('document read returns the doc content; unknown doc 404s typed', async () => {
    const ok = await fetch(documentContent('alpha'), {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('x-request-id')).not.toBeNull();
    const body = (await ok.json()) as { document?: { path?: string }; content?: string };
    expect(body.document?.path).toBe('alpha.md');
    expect(body.content).toContain('# Alpha Title');

    const missing = await fetch(documentContent('nope'), {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({
      code: 'NOT_FOUND',
      message: 'Document not found',
      data: { resource: 'document', type: 'urn:openknowledge:error:document-not-found' },
    });
  });

  test('document read and lookup refuse a reserved or invalid path', async () => {
    for (const read of ['content', 'lookup']) {
      for (const [path, code] of [
        ['__system__', 'RESERVED_DOCUMENT_NAME'],
        ['../escape.md', 'BAD_REQUEST'],
      ]) {
        const res = await fetch(
          `${server.url}/v1/brains/local/documents/${read}?${new URLSearchParams({ path })}`,
          { headers: { 'openknowledge-connection-type': 'cli' } },
        );
        expect(res.status, `${read} ${path}`).toBe(400);
        expect(await res.json(), `${read} ${path}`).toMatchObject({ code });
      }
    }
  });

  test('document read refuses a doc linked into machine-local OpenKnowledge state', async () => {
    mkdirSync(resolve(contentDir, '.ok', 'local'), { recursive: true });
    writeFileSync(
      resolve(contentDir, '.ok', 'local', 'leak-fixture.json'),
      '{"token":"machine-local-secret"}',
      'utf-8',
    );
    mkdirSync(resolve(contentDir, 'linked'), { recursive: true });
    symlinkSync('../.ok/local/leak-fixture.json', resolve(contentDir, 'linked', 'leak.md'));

    const res = await fetch(documentContent('linked/leak'), {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain('machine-local-secret');
  });

  test('the brain tree lists both docs with derived titles; headings extract', async () => {
    const { items } = await fetchBrainListing(server.port);
    const names = items.map(documentPathOf);
    expect(names).toContain('alpha');
    expect(names).toContain('beta');
    const alphaEntry = items.find((entry) => documentPathOf(entry) === 'alpha');
    expect(alphaEntry?.kind === 'document' ? alphaEntry.title : undefined).toBe('Alpha Title');

    const alpha = (await (
      await fetch(documentContent('alpha'), { headers: { 'openknowledge-connection-type': 'cli' } })
    ).json()) as {
      document: { id: string };
    };
    const headings = (await (
      await fetch(`${server.url}/v1/brains/local/documents/${alpha.document.id}/headings`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      })
    ).json()) as { items: Array<{ text: string }> };
    expect(headings.items.map((h) => h.text)).toContain('Section One');
  });

  test('headings page in document order on a local server', async () => {
    const outline = (await (
      await fetch(documentContent('outline'), {
        headers: { 'openknowledge-connection-type': 'cli' },
      })
    ).json()) as {
      document: { id: string };
    };
    const headingsUrl = (query: string) =>
      `${server.url}/v1/brains/local/documents/${outline.document.id}/headings?${query}`;
    const texts: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const query: string =
        cursor === null ? 'limit=2' : `limit=2&cursor=${encodeURIComponent(cursor)}`;
      const response = await fetch(headingsUrl(query), {
        headers: { 'openknowledge-connection-type': 'cli' },
      });
      expect(response.status).toBe(200);
      const page = (await response.json()) as {
        items: Array<{ text: string }>;
        nextCursor: string | null;
      };
      expect(page.items.length).toBeLessThanOrEqual(2);
      texts.push(...page.items.map(({ text }) => text));
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor !== null);
    expect(texts).toEqual(['One', 'Two', 'Three', 'Four', 'Five']);
    expect(pages).toBe(3);

    const refused = await fetch(headingsUrl('cursor=not-a-cursor'), {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(refused.status).toBe(400);
  });

  test('the file listing leaves out a build folder the brain ignores', async () => {
    const paths = (await fetchBrainListing(server.port)).items.map((entry) => entry.path);
    expect(paths).toContain('alpha.md');
    expect(paths).not.toContain('dist');
    expect(paths).not.toContain('dist/generated.md');
  });

  test('foreign Origin is refused before dispatch on a ported route', async () => {
    const res = await fetch(`${server.url}${NATIVE_READ}`, {
      headers: { 'openknowledge-connection-type': 'cli', Origin: 'https://evil.example' },
    });
    expect(res.status).toBe(403);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  test('any forwarding header trips the proxied-request refusal on a ported route', async () => {
    const res = await rawRequest(server.port, NATIVE_READ, {
      headers: { 'X-Forwarded-For': '203.0.113.7' },
    });
    expect(res.status).toBe(403);
    const body = JSON.parse(res.body);
    expect(body.code).toBe('HOST_NOT_ALLOWED');
    expect(body.message).toContain('Proxied request refused');
  });

  test('an unsupported method on a versioned write address answers route not found', async () => {
    const res = await fetch(`${server.url}${NATIVE_WRITE}`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: 'NOT_FOUND' });
  });

  test('allowed browser Origin gets CORS reflection on a ported route', async () => {
    const res = await fetch(`${server.url}${NATIVE_WRITE}`, {
      method: 'POST',
      headers: {
        'openknowledge-connection-type': 'cli',
        'content-type': 'application/json',
        Origin: APP_SHELL_ORIGIN,
      },
      body: JSON.stringify({ path: 'from-own-page.md', content: '' }),
    });
    expect(res.status).toBe(201);
    expect(res.headers.get('access-control-allow-origin')).toBe(APP_SHELL_ORIGIN);
    expect(res.headers.get('vary')).toContain('Origin');
  });

  test('OPTIONS preflight answers 204 on a ported route', async () => {
    const res = await fetch(`${server.url}${NATIVE_WRITE}`, {
      method: 'OPTIONS',
      headers: { 'openknowledge-connection-type': 'cli', Origin: APP_SHELL_ORIGIN },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-methods')).toBe(PUBLIC_API_CORS_ALLOW_METHODS);
  });

  test('read posture parity: a ported route under a rebound Host is refused in normal mode', async () => {
    const res = await rawRequest(server.port, NATIVE_READ, {
      headers: { Host: 'evil.example' },
    });
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body).code).toBe('HOST_NOT_ALLOWED');
  });

  test('ephemeral mode Host-gates the ported reads too', async () => {
    const refused = await rawRequest(ephemeral.port, NATIVE_READ, {
      headers: { Host: 'evil.example' },
    });
    expect(refused.status).toBe(403);
    expect(JSON.parse(refused.body).code).toBe('HOST_NOT_ALLOWED');

    const allowed = await rawRequest(ephemeral.port, NATIVE_READ, {
      headers: { Host: 'localhost' },
    });
    expect(allowed.status).toBe(200);
  });
});
