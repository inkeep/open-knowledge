import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { uploadOverV1 } from '@inkeep/openknowledge-server/testing';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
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

async function upload(port: number, name: string): Promise<string> {
  const uploaded = await uploadOverV1(`http://127.0.0.1:${port}`, PNG, {
    name,
    parentDocumentPath: 'docs/guide.md',
  });
  expect(uploaded.kind).toBe('completed');
  return uploaded.path ?? '';
}

describe('an invalid external config write keeps uploads placed, and the Node server keeps its attachment admission', () => {
  let srv: TestServer;

  beforeAll(async () => {
    srv = await createTestServer({
      seedBrainConfigYml: 'content:\n  attachmentFolderPath: assets\n',
    });
    mkdirSync(join(srv.contentDir, 'docs'), { recursive: true });
    writeFileSync(join(srv.contentDir, 'docs', 'guide.md'), '# Guide\n', 'utf-8');
    await awaitFileWatcherIndexed(srv, 'docs/guide.md');
  }, 40_000);

  afterAll(async () => {
    await srv?.cleanup();
  });

  test('uploads through a malformed config or a folder that cannot be used place at the default, and follow the setting once it is usable', async () => {
    const configPath = join(srv.contentDir, '.openknowledge', 'config.yml');

    writeFileSync(configPath, 'content: [unclosed\n', 'utf-8');

    expect(await upload(srv.port, 'during-malformed.png')).toBe(
      'docs/guide.assets/during-malformed.png',
    );

    writeFileSync(configPath, 'content:\n  attachmentFolderPath: "../escape"\n', 'utf-8');
    expect(await upload(srv.port, 'during-unusable.png')).toBe(
      'docs/guide.assets/during-unusable.png',
    );

    writeFileSync(configPath, 'content:\n  attachmentFolderPath: media\n', 'utf-8');
    expect(await upload(srv.port, 'after-fix.png')).toBe('media/after-fix.png');

    mkdirSync(join(srv.contentDir, 'media'), { recursive: true });
    writeFileSync(join(srv.contentDir, 'media', 'pic.png'), PNG);
    await pollUntil(async () => {
      const body = await readBrainListing(srv.port, {});
      return body.items.some(
        (entry) =>
          (entry.kind === 'file' || entry.kind === 'asset') && entry.path === 'media/pic.png',
      );
    }, 15_000);
  }, 90_000);
});
