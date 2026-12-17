import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { agentWriteMdRequest, createTestServer, type TestServer } from './test-harness';

const DISK_FAULT_CLAIM = 'will be lost if the server restarts';
const DEBOUNCE_OUTLASTS_ROUTE_FLUSH_MS = 2000;
const MAX_DEBOUNCE_OUTLASTS_ROUTE_FLUSH_MS = 8000;

let server: TestServer | undefined;
let brainDir: string | undefined;

afterEach(async () => {
  await server?.cleanup();
  server = undefined;
  if (brainDir) rmSync(brainDir, { recursive: true, force: true });
  brainDir = undefined;
});

describe('a write to a document whose path cannot be resolved', () => {
  test('a symlink cycle at the document path is refused as a 400, not a disk fault', async () => {
    brainDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-path-fault-http-')));
    const contentDir = join(brainDir, 'notes');
    mkdirSync(contentDir);
    const documentPath = `cycle-${randomUUID()}`;
    const path = join(contentDir, `${documentPath}.md`);
    const other = join(contentDir, `${documentPath}-loop.md`);
    symlinkSync(other, path);
    symlinkSync(path, other);
    const target = await createTestServer({
      contentDir,
      projectDir: brainDir,
      debounce: DEBOUNCE_OUTLASTS_ROUTE_FLUSH_MS,
      maxDebounce: MAX_DEBOUNCE_OUTLASTS_ROUTE_FLUSH_MS,
    });
    server = target;

    const response = await agentWriteMdRequest(target.baseUrl, {
      documentPath,
      markdown: 'body\n',
      position: 'append',
    });

    expect(response.status).toBe(400);
    const raw = await response.text();
    expect(raw).not.toContain(DISK_FAULT_CLAIM);
    expect(raw).not.toContain(contentDir);
    const body: unknown = JSON.parse(raw);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(body).toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining(`'${documentPath}.md' is a link`),
    });
  });
});
