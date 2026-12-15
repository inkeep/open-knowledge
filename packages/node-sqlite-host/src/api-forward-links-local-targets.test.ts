import { ForwardLinksSuccessSchema } from '@inkeep/openknowledge-core';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { bootFolderHostRig, type FolderHostRig } from './folder-host-rig.test-helper.ts';

function readAssets(body: ReturnType<typeof ForwardLinksSuccessSchema.parse>) {
  return (body.assets ?? []).map((asset) => {
    if (asset.kind === 'unknown') throw new Error('Expected a known asset');
    return asset;
  });
}

const NOTES = [
  '# Notes',
  '',
  '![logo](./logo.png)',
  '',
  '![gone](./gone.png)',
  '',
  '![gone](./gone.png)',
  '',
  '[report](./report.pdf)',
  '',
  '[peer](./peer.md)',
  '',
  'Reference to [grab][data].',
  '',
  '[data]: ./data.csv',
  '',
].join('\n');

let rig: FolderHostRig;

beforeAll(async () => {
  rig = await bootFolderHostRig({
    'notes.md': NOTES,
    'peer.md': '# Peer\n\nBody.\n',
    'logo.png': 'not-a-real-png-just-needs-to-exist',
    'build-notes.md': '# Build notes\n\n[bundle](./dist/bundle.js)\n\n![logo](./logo.png)\n',
    'dist/bundle.js': 'console.log("built");\n',
  });
}, 60_000);

afterAll(async () => {
  await rig?.close();
});

describe('GET /v1/brains/{brainId}/links/forward — asset rows', () => {
  test('lists file and image references as assets with resolved/missing status and keeps document links in items', async () => {
    const res = await fetch(`${rig.url}/v1/brains/local/links/forward?path=notes.md`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(res.status).toBe(200);

    const body = ForwardLinksSuccessSchema.parse(await res.json());
    const assets = readAssets(body);

    expect(assets.map((r) => r.target).sort()).toEqual([
      'data.csv',
      'gone.png',
      'logo.png',
      'report.pdf',
    ]);

    expect(assets.find((r) => r.target === 'logo.png')).toEqual({
      kind: 'resolved',
      target: 'logo.png',
      id: expect.any(String),
      path: 'logo.png',
      references: [{ role: 'image', line: 2, column: 0 }],
    });
    expect(assets.find((r) => r.target === 'report.pdf')).toEqual({
      kind: 'missing',
      target: 'report.pdf',
      reason: 'no_such_asset',
      references: [{ role: 'link', line: 8, column: 0 }],
    });
    expect(assets.find((r) => r.target === 'data.csv')).toEqual({
      kind: 'missing',
      target: 'data.csv',
      reason: 'no_such_asset',
      references: [{ role: 'link', line: 12, column: 13 }],
    });

    expect(body.items).toEqual([expect.objectContaining({ kind: 'document', path: 'peer.md' })]);
  });

  test('repeated references to one missing image group under one asset with distinct navigable occurrences', async () => {
    const res = await fetch(`${rig.url}/v1/brains/local/links/forward?path=notes.md`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    const body = ForwardLinksSuccessSchema.parse(await res.json());
    expect(readAssets(body).filter((r) => r.target === 'gone.png')).toEqual([
      {
        kind: 'missing',
        target: 'gone.png',
        reason: 'no_such_asset',
        references: [
          { role: 'image', line: 4, column: 0 },
          { role: 'image', line: 6, column: 0 },
        ],
      },
    ]);
  });
});

describe('GET /v1/brains/{brainId}/links/forward — files the brain keeps no record of', () => {
  test('a file under a folder the brain skips is untracked with no id, beside a resolved file with its id', async () => {
    const res = await fetch(`${rig.url}/v1/brains/local/links/forward?path=build-notes.md`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(res.status).toBe(200);
    const body = ForwardLinksSuccessSchema.parse(await res.json());
    expect(body.assets).toEqual([
      {
        kind: 'untracked',
        target: 'dist/bundle.js',
        path: 'dist/bundle.js',
        references: [{ role: 'link', line: 2, column: 0 }],
      },
      {
        kind: 'resolved',
        target: 'logo.png',
        id: expect.stringMatching(/^ast_/),
        path: 'logo.png',
        references: [{ role: 'image', line: 4, column: 0 }],
      },
    ]);
  });
});
