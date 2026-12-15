import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLOUD_ASSET_WRITE_REFUSALS } from '@inkeep/openknowledge-core/desktop-bridge';
import { CLOUD_UPLOAD_LIMITS } from '@inkeep/openknowledge-core/uploads';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { AssetPublisher } from './asset-publish.ts';

const actual = await import('@inkeep/openknowledge-server');

interface CounterAdd {
  name: string;
  value: number;
  attributes: Record<string, unknown>;
}

interface RecordedSpan {
  name: string;
  options: Record<string, unknown>;
  endTime: unknown;
}

const counterAdds: CounterAdd[] = [];
const spans: RecordedSpan[] = [];

vi.doMock('@inkeep/openknowledge-server', () => ({
  ...actual,
  getMeter: () => ({
    createCounter: (name: string) => ({
      add: (value: number, attributes: Record<string, unknown>) =>
        counterAdds.push({ name, value, attributes }),
    }),
  }),
  getTracer: () => ({
    startSpan: (name: string, options: Record<string, unknown>) => ({
      end: (endTime: unknown) => spans.push({ name, options, endTime }),
    }),
  }),
}));

const BRAIN = 'https://cloud.example/projects/11111111-1111-4111-8111-111111111111';
const JPEG = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
]);

const PUBLISHED: AssetPublisher = {
  publish: async ({ relPath }) => ({
    kind: 'published',
    relPath,
    sha256: 'a'.repeat(64),
    size: JPEG.byteLength,
    mtimeMs: 1,
    inode: '2',
    fallback: false,
  }),
};

function paste(bytes: Uint8Array) {
  return {
    kind: 'asset-write',
    name: 'photo.jpg',
    source: { kind: 'bytes', bytes },
    target: {
      projectUrl: BRAIN,
      uploadLimits: CLOUD_UPLOAD_LIMITS,
      parentDocName: 'page',
      linksPage: true,
    },
  };
}

let folder: string;

beforeEach(() => {
  counterAdds.length = 0;
  spans.length = 0;
  vi.resetModules();
  folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-asset-write-telemetry-')));
});

afterEach(() => {
  rmSync(folder, { recursive: true, force: true });
});

async function loadWriter(
  root: 'folder' | 'staging' = 'folder',
  publisher: AssetPublisher = PUBLISHED,
) {
  const { createAssetWriter } = await import('./asset-write.ts');
  return createAssetWriter({
    writeRoot: () => ({ kind: root, folder, projectDir: folder }),
    isBound: () => root === 'folder',
    rememberAttachmentFolder: () => undefined,
    publisher,
    onWritten: () => {},
  });
}

const DEDUPED: AssetPublisher = {
  publish: async ({ relPath }) => ({
    kind: 'deduped',
    relPath,
    sha256: 'a'.repeat(64),
    size: JPEG.byteLength,
    mtimeMs: 1,
    inode: '2',
  }),
};

const stagedAdds = () => counterAdds.filter((add) => add.name === 'ok.cloud.asset_write.staged');

describe('asset write-call staged counter', () => {
  test.each(['staging', 'folder'] as const)(
    'a drop published into the %s root adds one, labeled only by that root kind',
    async (root) => {
      const writer = await loadWriter(root);

      await expect(writer.write(BRAIN, paste(JPEG))).resolves.toMatchObject({ ok: true });

      expect(stagedAdds()).toEqual([
        {
          name: 'ok.cloud.asset_write.staged',
          value: 1,
          attributes: { 'ok.cloud.asset_write.root': root },
        },
      ]);
    },
  );

  test('a drop whose bytes were already on disk under that name adds nothing', async () => {
    const writer = await loadWriter('staging', DEDUPED);

    await expect(writer.write(BRAIN, paste(JPEG))).resolves.toMatchObject({ deduped: true });

    expect(stagedAdds()).toEqual([]);
  });

  test('a refused drop adds nothing', async () => {
    const writer = await loadWriter('staging');

    await expect(writer.write(BRAIN, { ...paste(JPEG), name: '.envrc' })).resolves.toEqual({
      ok: false,
      reason: 'name-refused',
      nameReason: 'secret-path',
    });

    expect(stagedAdds()).toEqual([]);
  });
});

describe('asset write-call refusal counter', () => {
  test('each refusal adds one to the counter labeled only by its reason', async () => {
    const writer = await loadWriter();

    await writer.write(null, paste(JPEG));
    await writer.write(BRAIN, { ...paste(JPEG), name: '' });
    await writer.write(BRAIN, { ...paste(JPEG), name: '.envrc' });

    expect(counterAdds).toEqual([
      {
        name: 'ok.cloud.asset_write.refusals',
        value: 1,
        attributes: { 'ok.cloud.asset_write.reason': 'not-cloud-window' },
      },
      {
        name: 'ok.cloud.asset_write.refusals',
        value: 1,
        attributes: { 'ok.cloud.asset_write.reason': 'invalid-request' },
      },
      {
        name: 'ok.cloud.asset_write.refusals',
        value: 1,
        attributes: { 'ok.cloud.asset_write.reason': 'name-refused' },
      },
    ]);
  });

  test('a write that lands adds nothing to the refusal counter', async () => {
    const writer = await loadWriter();

    await expect(writer.write(BRAIN, paste(JPEG))).resolves.toMatchObject({ ok: true });
    expect(counterAdds.filter((add) => add.name === 'ok.cloud.asset_write.refusals')).toEqual([]);
  });

  test.each(CLOUD_ASSET_WRITE_REFUSALS)(
    'the %s reason is recorded verbatim as a bounded label',
    async (reason) => {
      const { recordAssetWriteRefusal } = await import('./asset-write-telemetry.ts');

      recordAssetWriteRefusal(reason);

      expect(counterAdds).toEqual([
        {
          name: 'ok.cloud.asset_write.refusals',
          value: 1,
          attributes: { 'ok.cloud.asset_write.reason': reason },
        },
      ]);
    },
  );
});

describe('write-to-link span', () => {
  test.each(['created', 'fallback-timeout', 'refused', 'deduped'] as const)(
    'a %s outcome is one root span from write entry to its end, labeled only by outcome',
    async (outcome) => {
      const { recordWriteToLink } = await import('./asset-write-telemetry.ts');

      recordWriteToLink(1_000, 1_850, outcome);

      expect(spans).toEqual([
        {
          name: 'desktop.cloud.asset_write.write_to_link',
          options: {
            root: true,
            startTime: 1_000,
            attributes: { 'ok.cloud.asset_write.link_outcome': outcome },
          },
          endTime: 1_850,
        },
      ]);
    },
  );
});
