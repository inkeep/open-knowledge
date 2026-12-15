import { expect, test } from 'vitest';
import { cloudMcpToolCatalog } from '../../catalog.ts';
import type { OperationSelector } from '../../definitions/derive.ts';
import { toolResult } from '../../shared/tool-result.ts';
import { requiredGeneratedTool } from '../tools/assemble.ts';
import { chosenApiOperation, operationFields } from '../tools/operations.ts';
import { uploadReadAnswer, uploadReadCall } from './read-asset.ts';

const notFound = toolResult({
  error: {
    code: 'NOT_FOUND',
    message: 'Asset not found.',
    data: { type: 'urn:openknowledge:error:asset-not-found' },
  },
});

function message(args: Record<string, unknown>, reads: 'project' | 'guest'): string {
  const { error } = uploadReadAnswer(notFound, args, reads).structuredContent as {
    error: { code: string; message: string };
  };
  expect(error.code).toBe('asset-not-found');
  return error.message;
}

test('a missing file points brain readers to exec and guest readers to nothing they lack', () => {
  const documentId = '22222222-2222-4222-8222-222222222222';
  expect(message({ path: 'img/a.png' }, 'project')).toContain('`exec`');
  expect(message({ documentId, path: 'img/a.png' }, 'guest')).not.toContain('exec');
});

test('a missing file read with documentId names only the path and reference that read takes, on every host', () => {
  const documentId = '22222222-2222-4222-8222-222222222222';
  expect(message({ assetId: 'ast_a' }, 'project')).toContain('file ID');
  expect(message({ documentId, path: 'img/a.png' }, 'project')).not.toContain('file ID');
  expect(message({ documentId, reference: 'a.png' }, 'project')).toContain('`exec`');
  expect(message({ documentId, reference: 'a.png' }, 'guest')).not.toContain('file ID');
});

const READ_ASSET = requiredGeneratedTool('read_asset');
const LISTED_READS =
  cloudMcpToolCatalog().find(({ name }) => name === 'read_asset')?.source.operations ?? [];
const FILE_ID = 'ast_01jxk2m3n4p5q6r7s8t9v0w1x2';

function satisfies(selector: OperationSelector, call: Record<string, unknown>): boolean {
  return (typeof selector === 'string' ? [selector] : selector).every((entry) => {
    if (typeof entry === 'string') return call[entry] !== undefined;
    return call[entry.field] === undefined;
  });
}

function listedReads(call: Record<string, unknown>): string[] {
  const picked = LISTED_READS.filter(
    ({ selector }) => selector !== undefined && satisfies(selector, call),
  );
  return (
    picked.length > 0 ? picked : LISTED_READS.filter(({ selector }) => selector === undefined)
  ).map(({ operationId }) => operationId);
}

const FILE_READ = {
  path: 'img/a.png',
  assetId: FILE_ID,
  contentType: 'image/png',
  size: 4,
  etag: 'etag',
  link: 'https://files.example.test/a',
  expiresAt: new Date(0).toISOString(),
};

function routedReads(call: Record<string, unknown>): string[] {
  const op = chosenApiOperation(READ_ASSET, call);
  if (op === undefined) return [];
  const routed = uploadReadCall(op, operationFields(READ_ASSET, call));
  if (routed.refused !== undefined) return [];
  const next = routed.next?.(FILE_READ);
  return [routed, ...(next === undefined ? [] : [next])].map(
    (step) => step.op.operation.route.operationId,
  );
}

test.each([
  { path: 'img/a.png' },
  { path: 'img/a.png', version: 'v1' },
  { assetId: FILE_ID },
  { assetId: FILE_ID, version: 'v1' },
])('the tool reference lists exactly the reads read_asset runs, in order, for %j', (call) => {
  expect(listedReads(call)).toEqual(routedReads(call));
});

const VERSION = `aver_${'1'.repeat(26)}`;
const DOCUMENT_ID = '22222222-2222-4222-8222-222222222222';

test.each([
  { label: 'records no account', createdBy: undefined },
  {
    label: 'leaves out the actor of a direct write',
    createdBy: {
      principal: { userId: 'usr_7km2xp9qa4ls', name: 'Ada', email: '', image: null },
    },
  },
])('read_asset downloads a version whose earlier answer $label', ({ createdBy }) => {
  const op = chosenApiOperation(READ_ASSET, { path: 'img/a.png', version: VERSION });
  if (op === undefined) throw new Error('read_asset chose no operation');
  const routed = uploadReadCall(
    op,
    operationFields(READ_ASSET, { path: 'img/a.png', version: VERSION }),
  );
  if (routed.refused !== undefined) throw new Error('read_asset refused a well-formed call');
  const next = routed.next?.(FILE_READ);
  if (next === undefined) throw new Error('read_asset read no version');
  const { path: _path, assetId: _assetId, ...file } = FILE_READ;
  const earlier = {
    version: VERSION,
    name: 'a.png',
    assetClass: 'png',
    source: 'upload',
    timestamp: new Date(0).toISOString(),
    current: false,
    restoredFrom: null,
    ...file,
    ...(createdBy === undefined ? {} : { createdBy }),
  };
  expect(next.op.fitAnswer(earlier)).toEqual(FILE_READ);
});

test.each([
  { path: 'img/a.png' },
  { documentId: DOCUMENT_ID, path: 'img/a.png' },
  { documentId: DOCUMENT_ID, reference: 'a.png' },
])(
  'read_asset reads one version of a file named by %j by reading the file without the version, then that version by the ID the read answered',
  (named) => {
    const call = { ...named, version: VERSION };
    const op = chosenApiOperation(READ_ASSET, call);
    if (op === undefined) throw new Error('read_asset chose no operation');
    const routed = uploadReadCall(op, operationFields(READ_ASSET, call));
    if (routed.refused !== undefined) throw new Error('read_asset refused a well-formed call');
    expect(routed.op.operation.route.operationId).toBe('brains_assets_lookup');
    expect(routed.fields).toEqual(named);
    const answered = { ...FILE_READ, assetId: 'ast_01jxk2m3n4p5q6r7s8t9v0w1x3' };
    const next = routed.next?.(answered);
    expect(next?.op.operation.route.operationId).toBe('brains_assets_versions_get');
    expect(next?.fields).toEqual({
      assetId: answered.assetId,
      version: VERSION,
      includeDownloadLink: true,
    });
  },
);

test.each(
  ['.', '..'].flatMap((version) =>
    [
      { assetId: FILE_ID },
      { path: 'img/a.png' },
      { documentId: DOCUMENT_ID, reference: 'a.png' },
    ].map((named) => ({ ...named, version })),
  ),
)(
  'read_asset refuses %j before any read, since a URL path would resolve the version away',
  (call) => {
    const op = chosenApiOperation(READ_ASSET, call);
    if (op === undefined) throw new Error('read_asset chose no operation');
    const routed = uploadReadCall(op, operationFields(READ_ASSET, call));
    expect(routed.refused?.structuredContent).toMatchObject({
      error: { code: 'invalid-arguments', retryable: false },
    });
  },
);
