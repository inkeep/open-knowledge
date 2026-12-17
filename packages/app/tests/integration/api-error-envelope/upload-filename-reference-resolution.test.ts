import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { uploadOverV1 } from '@inkeep/openknowledge-server/testing';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from '../harness-boot-timeout';
import {
  agentWriteMd,
  createTestServer,
  pollUntil,
  readTestDoc,
  recheckLocalFiles,
  type TestServer,
} from '../test-harness';

let server: TestServer;

const NNBSP = '\u202F';
const SENT = `Screenshot 2026-08-12 at 10.48.44${NNBSP}AM.png`;
const EXPECTED = 'Screenshot 2026-08-12 at 10.48.44_AM.png';
const MOJIBAKE_LEAD = Buffer.from([0xc3, 0xa2]);

const CJK = '\u4F1A\u8B70\u30E1\u30E2.png';

function pngFixture(): Buffer {
  return Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVQI12NgAAIABQABNjN9GQAAAABJRElEQrkJggg==',
    'base64',
  );
}

function hexOf(s: string): string {
  return [...Buffer.from(s, 'utf8')].map((b) => b.toString(16).padStart(2, '0')).join(' ');
}

function codePointsOf(s: string): number[] {
  return [...s].map((c) => c.codePointAt(0) as number);
}

async function seedDir(id: string): Promise<string> {
  const dir = join(server.contentDir, 'docs', id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'guide.md'), '# Guide\n');
  await recheckLocalFiles(server);
  return dir;
}

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

describe('uploaded asset names, from the wire to the reader', () => {
  test('fixture integrity: the sent names still carry their non-ASCII code points', () => {
    expect(codePointsOf(NNBSP)).toEqual([0x202f]);
    expect([...Buffer.from(NNBSP, 'utf8')]).toEqual([0xe2, 0x80, 0xaf]);
    expect(codePointsOf(SENT)).toContain(0x202f);
    expect(codePointsOf(CJK)).toEqual([0x4f1a, 0x8b70, 0x30e1, 0x30e2, 0x2e, 0x70, 0x6e, 0x67]);
  });

  test('the bytes on disk are the bytes the reader gets, and the reference resolves', async () => {
    const id = 'ref-resolution';
    const dir = await seedDir(id);

    const uploaded = await uploadOverV1(server.baseUrl, pngFixture(), {
      name: SENT,
      parentDocumentPath: `docs/${id}/guide.md`,
    });
    expect(uploaded.kind).toBe('completed');
    const src = uploaded.path?.split('/').pop() ?? '';

    const assetDir = join(dir, 'guide.assets');
    const entries = readdirSync(assetDir);
    expect(entries, `dir listing: ${JSON.stringify(entries)}`).toHaveLength(1);
    const stored = entries[0] as string;
    expect(hexOf(stored), `sent ${hexOf(SENT)} -> stored "${stored}"`).toBe(hexOf(EXPECTED));
    expect(
      Buffer.from(stored, 'utf8').includes(MOJIBAKE_LEAD),
      `stored name still carries the latin1 mojibake: "${stored}"`,
    ).toBe(false);

    await agentWriteMd(server.port, `\n![shot](guide.assets/${src})\n`, {
      documentPath: `docs/${id}/guide.md`,
      position: 'append',
    });
    await pollUntil(() =>
      readTestDoc(server.contentDir, `docs/${id}/guide.md`).includes('![shot]('),
    );

    const doc = readTestDoc(server.contentDir, `docs/${id}/guide.md`);
    const ref = /!\[shot\]\(([^)]*)\)/.exec(doc)?.[1];
    expect(ref, `document was: ${JSON.stringify(doc)}`).toBeDefined();

    const target = decodeURIComponent(ref as string);
    expect(hexOf(target), `reference "${target}" vs on-disk "${stored}"`).toBe(
      hexOf(`guide.assets/${stored}`),
    );
    expect(existsSync(join(dir, target)), `reference does not resolve: "${target}"`).toBe(true);
  });
});
