import assert from 'node:assert/strict';
import { ASSET_DELIVERY_BYTES, ASSET_DELIVERY_HEADER } from '@inkeep/openknowledge-core';
import type { UploadPartDescriptor } from '@inkeep/openknowledge-core/uploads';
import { type ConformanceContext, capabilityExpectation } from '../types.ts';
import {
  assetBytes,
  conformanceAssetDir,
  pngAssetBytes,
  refusalOf,
  restartableSource,
  sha256Of,
} from './asset-fixture.ts';

const SLICE_START = 10;
const SLICE_END = 19;
const BYTES_DELIVERY = { [ASSET_DELIVERY_HEADER]: ASSET_DELIVERY_BYTES };

async function assertServesRanges(
  ctx: ConformanceContext,
  url: string,
  bytes: Uint8Array,
  headers: Readonly<Record<string, string>>,
): Promise<void> {
  const whole = await ctx.request(url, { headers });
  assert.equal(whole.status, 200, `${url} serves over HTTP, got ${whole.status}`);
  assert.equal(
    whole.headers.get('accept-ranges'),
    'bytes',
    'the shared serve layer advertises byte ranges',
  );
  assert.deepStrictEqual(
    Buffer.from(await whole.arrayBuffer()),
    Buffer.from(bytes),
    'the HTTP body carries exactly the stored bytes',
  );

  const ranged = await ctx.request(url, {
    headers: { ...headers, Range: `bytes=${SLICE_START}-${SLICE_END}` },
  });
  assert.equal(ranged.status, 206, 'a satisfiable Range answers 206 through the shared layer');
  assert.equal(
    ranged.headers.get('content-range'),
    `bytes ${SLICE_START}-${SLICE_END}/${bytes.byteLength}`,
    'Content-Range names the slice against the total size',
  );
  assert.deepStrictEqual(
    Buffer.from(await ranged.arrayBuffer()),
    Buffer.from(bytes.subarray(SLICE_START, SLICE_END + 1)),
    'the 206 body carries exactly the requested slice',
  );
}

async function uploadThroughBrainApi(
  ctx: ConformanceContext,
  name: string,
  bytes: Uint8Array<ArrayBuffer>,
): Promise<void> {
  const created = await ctx.request(`${ctx.projectApiUrl}/uploads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      target: { kind: 'new', name, folder: conformanceAssetDir() },
      size: bytes.byteLength,
      contentType: 'image/png',
      sha256: sha256Of(bytes),
      descriptors: {},
    }),
  });
  const answer = (await created.json()) as {
    readonly id: string;
    readonly descriptors?: readonly UploadPartDescriptor[];
  };
  assert.equal(created.status, 201, `creating the upload answers 201: ${JSON.stringify(answer)}`);
  const [part, ...extra] = answer.descriptors ?? [];
  assert.ok(part, 'the upload answers a part descriptor');
  assert.equal(extra.length, 0, 'a small file uploads as one part');

  const sent = await ctx.request(part.url, {
    method: part.method,
    headers: { ...part.headers, 'content-length': String(bytes.byteLength) },
    body: bytes,
  });
  assert.equal(sent.status, 200, `the part upload answers 200: ${await sent.text()}`);

  const completed = await ctx.request(
    `${ctx.projectApiUrl}/uploads/${encodeURIComponent(answer.id)}/complete`,
    { method: 'POST', headers: { 'content-type': 'application/json' } },
  );
  assert.equal(
    completed.status,
    200,
    `completing the upload answers 200: ${await completed.text()}`,
  );
}

export const aStoredAssetServesRangesOverHttp = capabilityExpectation({
  id: 'a-stored-asset-serves-ranges-over-http',
  engages: (profile) => profile.servesStoredAssetPaths,
  async whenEngaged(ctx) {
    const path = `${conformanceAssetDir()}/served.png`;
    const bytes = assetBytes('served-over-http');

    const put = await ctx.assetStore.put(path, restartableSource(bytes));
    assert.ok(put.ok, `seeding the served asset succeeds, got ${refusalOf(put)}`);

    await assertServesRanges(ctx, `${ctx.baseUrl}/${path}`, bytes, {});

    const missing = await ctx.request(`${ctx.baseUrl}/${conformanceAssetDir()}/never-stored.png`);
    assert.equal(missing.status, 404, 'an absent asset falls through to the 404 guard');
  },
  async whenStoodDown(ctx) {
    const uploaded = pngAssetBytes(7);
    await uploadThroughBrainApi(ctx, 'uploaded.png', uploaded);
    await assertServesRanges(
      ctx,
      `${ctx.baseUrl}/assets/sha256-${sha256Of(uploaded)}.png`,
      uploaded,
      BYTES_DELIVERY,
    );

    const path = `${conformanceAssetDir()}/stored-not-served.png`;
    const put = await ctx.assetStore.put(path, restartableSource(assetBytes('stored-not-served')));
    assert.ok(put.ok, `seeding the stored asset succeeds, got ${refusalOf(put)}`);
    assert.ok((await ctx.assetStore.head(path)) !== null, 'the store holds the seeded bytes');

    const raw = await ctx.request(`${ctx.baseUrl}/${path}`, { headers: BYTES_DELIVERY });
    assert.equal(
      raw.status,
      404,
      `a store path no upload registered is not served where the uploaded leaf is, got ${raw.status}`,
    );
  },
});
