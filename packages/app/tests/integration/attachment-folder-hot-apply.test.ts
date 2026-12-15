import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CONNECTION_TYPE_HEADER } from '@inkeep/openknowledge-core/client-version';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

const statPollWatchers = vi.hoisted(() => ({ swallowEvents: true, swallowed: 0 }));
afterAll(() => {
  statPollWatchers.swallowEvents = false;
});
vi.mock('../../../server/src/polled-path-watcher.ts', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../server/src/polled-path-watcher.ts')>();
  return {
    ...actual,
    startPolledPathWatcher: (...args: Parameters<typeof actual.startPolledPathWatcher>) => {
      if (!statPollWatchers.swallowEvents) return actual.startPolledPathWatcher(...args);
      statPollWatchers.swallowed += 1;
      return Promise.resolve(async () => {});
    },
  };
});

import { uploadOverV1 } from '@inkeep/openknowledge-server/testing';
import { readBrainListing } from '../brain-listing.test-helper';
import {
  awaitFileWatcherIndexed,
  createTestServer,
  pollUntil,
  type TestServer,
} from './test-harness';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVQI12NgAAIABQABNjN9GQAAAABJRElEQrkJggg==',
  'base64',
);

async function upload(port: number, parentDocumentPath: string, name: string): Promise<string> {
  const uploaded = await uploadOverV1(`http://127.0.0.1:${port}`, PNG, {
    name,
    parentDocumentPath,
  });
  expect(uploaded.kind).toBe('completed');
  return uploaded.path ?? '';
}

async function changeSettings(port: number, set: Record<string, unknown>): Promise<void> {
  const res = await fetch(`http://127.0.0.1:${port}/v1/brains/local/settings`, {
    method: 'PATCH',
    headers: { [CONNECTION_TYPE_HEADER]: 'cli', 'content-type': 'application/json' },
    body: JSON.stringify({ set }),
  });
  expect(res.status, await res.clone().text()).toBe(200);
}

async function listedFiles(port: number): Promise<string[]> {
  const body = await readBrainListing(port, {});
  return body.items.flatMap((entry) => (entry.kind === 'asset' ? [entry.path] : []));
}

async function servedBytes(port: number, path: string): Promise<Buffer> {
  const res = await fetch(`http://127.0.0.1:${port}/${path}`);
  expect(res.status).toBe(200);
  return Buffer.from(await res.arrayBuffer());
}

describe('a brain settings change reaches in-process consumers without the watcher echo', () => {
  let srv: TestServer;

  beforeAll(async () => {
    const swallowedBefore = statPollWatchers.swallowed;
    srv = await createTestServer({ seedBrainConfigYml: '{}\n' });
    expect(statPollWatchers.swallowed).toBeGreaterThan(swallowedBefore);
  }, 40_000);

  afterAll(async () => {
    await srv?.cleanup();
  });

  test('the next upload after an attachment-folder change lands in the new folder, and on the folder host assets outside it stay listed and served', async () => {
    mkdirSync(join(srv.contentDir, 'docs'), { recursive: true });
    writeFileSync(join(srv.contentDir, 'docs', 'guide.md'), '# Guide\n', 'utf-8');
    mkdirSync(join(srv.contentDir, 'figures'), { recursive: true });
    writeFileSync(join(srv.contentDir, 'figures', 'existing.png'), PNG);
    await awaitFileWatcherIndexed(srv, 'docs/guide.md');

    await changeSettings(srv.port, { 'content.attachmentFolderPath': 'shots' });
    expect(await upload(srv.port, 'docs/guide.md', 'first.png')).toBe('shots/first.png');

    await changeSettings(srv.port, { 'content.attachmentFolderPath': 'media' });
    expect(await upload(srv.port, 'docs/guide.md', 'second.png')).toBe('media/second.png');

    expect(existsSync(join(srv.contentDir, 'media', 'second.png'))).toBe(true);
    expect(existsSync(join(srv.contentDir, 'shots', 'second.png'))).toBe(false);
    expect(await servedBytes(srv.port, 'media/second.png')).toEqual(PNG);
    expect(await servedBytes(srv.port, 'shots/first.png')).toEqual(PNG);
    await pollUntil(async () => {
      const files = await listedFiles(srv.port);
      return ['media/second.png', 'shots/first.png'].every((path) => files.includes(path));
    }, 15_000);
    await pollUntil(
      async () => (await listedFiles(srv.port)).includes('figures/existing.png'),
      15_000,
    );
    expect(await servedBytes(srv.port, 'figures/existing.png')).toEqual(PNG);
  }, 90_000);
});
