import { readFileSync } from 'node:fs';
import {
  sha256Hex,
  UploadCompletedSchema,
  UploadCreateAnswerSchema,
  type UploadFetch,
} from '@inkeep/openknowledge-core/uploads';
import { expect, test } from 'vitest';
import {
  assetBytes,
  lifecycleCloud,
  testUploadClient,
  uploadRefusal,
} from './cloud-lifecycle.test-helper.ts';

const WORKER_ANSWERS = new URL('./cloud-lifecycle-answers.json', import.meta.url);

interface AnswerShape {
  readonly status: number;
  readonly keys: readonly string[];
  readonly dataKeys?: readonly string[];
}

function shapeOf(status: number, body: unknown): AnswerShape {
  const record = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
  const data = record.data;
  return {
    status,
    keys: Object.keys(record).sort(),
    ...(typeof data === 'object' && data !== null ? { dataKeys: Object.keys(data).sort() } : {}),
  };
}

function listedItemOf(body: unknown): unknown {
  const items = (body as { items?: unknown } | null)?.items;
  return Array.isArray(items) ? items[0] : undefined;
}

function fieldOf(body: unknown, field: string): unknown {
  return typeof body === 'object' && body !== null
    ? (body as Record<string, unknown>)[field]
    : undefined;
}

function operationOf(
  input: string,
  init: RequestInit,
  status: number,
  body: unknown,
): string | undefined {
  const { pathname } = new URL(input, 'https://project.test');
  if (pathname.includes('/parts/')) return 'part';
  if (pathname.endsWith('/complete')) return 'complete';
  if (pathname.endsWith('/end')) return 'end';
  if (init.method === 'DELETE') return 'delete';
  if (init.method === 'GET' && pathname.endsWith('/uploads'))
    return listedItemOf(body) === undefined ? 'request-list-empty' : 'request-list';
  if (init.method === 'POST' && pathname.endsWith('/uploads')) {
    if (status >= 400) return 'refusal';
    return fieldOf(body, 'kind') === 'existing_asset' ? 'create-existing-asset' : 'create';
  }
  return undefined;
}

const CURRENT_SCHEMA_OF: Record<
  string,
  typeof UploadCreateAnswerSchema | typeof UploadCompletedSchema
> = {
  create: UploadCreateAnswerSchema,
  'create-existing-asset': UploadCreateAnswerSchema,
  complete: UploadCompletedSchema,
};

function recording(
  fetch: typeof globalThis.fetch,
  answers: Record<string, AnswerShape>,
  unparsed: string[] = [],
) {
  const recorded: UploadFetch = async (input, init) => {
    const response = await fetch(input, init);
    const body: unknown = await response
      .clone()
      .json()
      .catch(() => null);
    const operation = operationOf(input, init, response.status, body);
    if (operation !== undefined) answers[operation] = shapeOf(response.status, body);
    if (operation === 'request-list')
      answers['request-list-item'] = shapeOf(response.status, listedItemOf(body));
    if (operation === 'complete') {
      const result = fieldOf(body, 'result');
      answers['complete-result'] = shapeOf(response.status, result);
      answers['complete-result-asset'] = shapeOf(response.status, fieldOf(result, 'asset'));
    }
    if (operation === 'create-existing-asset')
      answers['create-existing-asset-asset'] = shapeOf(response.status, fieldOf(body, 'asset'));
    const schema = operation === undefined ? undefined : CURRENT_SCHEMA_OF[operation];
    if (schema !== undefined && !schema.safeParse(body).success) unparsed.push(operation ?? '');
    return response;
  };
  return recorded;
}

test('the lifecycle double answers each operation with the shape the Worker answers, parsed by the current upload schemas', async () => {
  const answers: Record<string, AnswerShape> = {};
  const unparsed: string[] = [];
  const client = testUploadClient(recording(lifecycleCloud().fetch, answers, unparsed));
  const bytes = assetBytes('png', 600);
  const sha256 = await sha256Hex(bytes);
  const requestId = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
  const upload = await client.create(
    {
      target: { kind: 'new', name: 'parity.png' },
      size: bytes.byteLength,
      contentType: 'image/png',
      sha256,
    },
    { channel: 'web', requestId },
  );
  if (!upload.ok || upload.value.kind !== 'upload') throw new Error('expected a created upload');
  expect((await client.putPart(upload.value.id, 1, bytes, { sha256 })).ok).toBe(true);
  expect((await client.complete(upload.value.id)).ok).toBe(true);
  const holding = testUploadClient(
    recording(lifecycleCloud({ holdsSameBytesAtName: true }).fetch, answers, unparsed),
  );
  expect(
    await holding.create({
      target: { kind: 'new', name: 'parity.png' },
      size: bytes.byteLength,
      contentType: 'image/png',
      sha256,
    }),
  ).toMatchObject({ ok: true, value: { kind: 'existing_asset' } });
  expect(await client.list({ requestId })).toMatchObject({
    ok: true,
    value: { items: [{ status: 'complete', requestId }], nextCursor: null },
  });
  expect(await client.list({ requestId: '3f1d2c4b-5a6e-4f70-8a9b-0c1d2e3f4a5b' })).toEqual({
    ok: true,
    status: 200,
    value: { items: [], nextCursor: null },
  });
  const abandoned = await client.create({
    target: { kind: 'new', name: 'parity-end.png' },
    size: bytes.byteLength,
    contentType: 'image/png',
  });
  if (!abandoned.ok || abandoned.value.kind !== 'upload')
    throw new Error('expected a created upload');
  expect((await client.end(abandoned.value.id)).ok).toBe(true);
  expect((await client.delete(abandoned.value.id)).ok).toBe(true);
  const refusing = testUploadClient(
    recording(
      lifecycleCloud({
        refuseCreate: () =>
          uploadRefusal('urn:openknowledge:error:asset-name-refused', {
            nameReason: 'secret_path',
          }),
      }).fetch,
      answers,
    ),
  );
  expect(
    await refusing.create({
      target: { kind: 'new', name: '.env' },
      size: 10,
      contentType: 'text/plain',
    }),
  ).toMatchObject({ ok: false, kind: 'problem' });

  expect(unparsed).toEqual([]);
  expect(answers).toEqual(JSON.parse(readFileSync(WORKER_ANSWERS, 'utf8')));
});
