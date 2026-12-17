import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { readBrainListing } from '../brain-listing.test-helper';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import { awaitFileWatcherIndexed, createTestServer, type TestServer } from './test-harness';

let server: TestServer;

const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000000200015e2f93a40000000049454e44ae426082',
  'hex',
);
const JPG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');

beforeAll(async () => {
  const contentDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-sidebar-assets-')));
  mkdirSync(join(contentDir, 'docs', 'media'), { recursive: true });
  writeFileSync(
    join(contentDir, 'docs', 'guide.md'),
    [
      '# Guide',
      '',
      '![diagram](./media/diagram.png)',
      '',
      '[linked image](./media/diagram.png)',
      '<img src="/docs/media/root.png" alt="Root referenced asset" />',
      '<a href="./media/spec.pdf">Spec</a>',
      '[table](./media/data.csv)',
      '![[media/wiki-embed.jpg]]',
      '[[media/wiki-file.pdf]]',
      '[remote image](https://example.com/remote.png)',
      '',
    ].join('\n'),
    'utf-8',
  );
  writeFileSync(join(contentDir, 'docs', 'media', 'diagram.png'), PNG);
  writeFileSync(join(contentDir, 'docs', 'media', 'root.png'), PNG);
  writeFileSync(join(contentDir, 'docs', 'media', 'wiki-embed.jpg'), JPG);
  writeFileSync(join(contentDir, 'docs', 'media', 'spec.pdf'), PDF);
  writeFileSync(join(contentDir, 'docs', 'media', 'data.csv'), 'csv bytes');
  writeFileSync(join(contentDir, 'docs', 'media', 'wiki-file.pdf'), PDF);
  writeFileSync(join(contentDir, 'docs', 'media', 'unreferenced.png'), PNG);

  server = await createTestServer({ contentDir, keepContentDir: false });
  await awaitFileWatcherIndexed(server, 'docs/guide.md');
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

describe('brain tree listing asset rows', () => {
  test('lists each linked local asset with its media kind and an empty referencedBy', async () => {
    const body = await readBrainListing(server.port, {});
    const rowAt = (path: string) => body.items.find((entry) => entry.path === path);

    for (const [path, mediaKind] of [
      ['docs/media/diagram.png', 'image'],
      ['docs/media/root.png', 'image'],
      ['docs/media/wiki-embed.jpg', 'image'],
      ['docs/media/spec.pdf', 'pdf'],
      ['docs/media/wiki-file.pdf', 'pdf'],
    ] as const) {
      expect(rowAt(path), path).toMatchObject({
        kind: 'asset',
        mediaKind,
        referencedBy: [],
      });
    }
    const unreferenced = rowAt('docs/media/unreferenced.png');
    expect(unreferenced).toBeDefined();
    expect(unreferenced?.referencedBy ?? []).toEqual([]);
  });

  test('returns referenced local assets as non-document rows', async () => {
    const body = await readBrainListing(server.port, {});
    const referencedAsset = (path: string, ext: string, mediaKind: string | null) => ({
      kind: 'asset',
      path,
      assetExt: ext,
      mediaKind,
      referencedBy: [],
    });

    const doc = body.items.find((entry) => entry.documentPath === 'docs/guide.md');
    expect(doc?.kind).toBe('document');

    const asset = body.items.find((entry) => entry.path === 'docs/media/diagram.png');
    expect(asset).toMatchObject(referencedAsset('docs/media/diagram.png', 'png', 'image'));

    const rootAsset = body.items.find((entry) => entry.path === 'docs/media/root.png');
    expect(rootAsset).toMatchObject(referencedAsset('docs/media/root.png', 'png', 'image'));

    const wikiEmbedAsset = body.items.find((entry) => entry.path === 'docs/media/wiki-embed.jpg');
    expect(wikiEmbedAsset).toMatchObject(
      referencedAsset('docs/media/wiki-embed.jpg', 'jpg', 'image'),
    );

    const htmlHrefAsset = body.items.find((entry) => entry.path === 'docs/media/spec.pdf');
    expect(htmlHrefAsset).toMatchObject(referencedAsset('docs/media/spec.pdf', 'pdf', 'pdf'));

    const textDocument = body.items.find((entry) => entry.documentPath === 'docs/media/data.csv');
    expect(textDocument).toMatchObject({ kind: 'document', docExt: '' });

    const wikiLinkAsset = body.items.find((entry) => entry.path === 'docs/media/wiki-file.pdf');
    expect(wikiLinkAsset).toMatchObject(referencedAsset('docs/media/wiki-file.pdf', 'pdf', 'pdf'));

    const unreferenced = body.items.find((entry) => entry.path === 'docs/media/unreferenced.png');
    expect(unreferenced).toMatchObject({
      kind: 'asset',
      assetExt: 'png',
      mediaKind: 'image',
      referencedBy: [],
    });

    expect(body.items.some((entry) => entry.path === 'https://example.com/remote.png')).toBe(false);
  });
});
