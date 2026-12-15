import { createHash } from 'node:crypto';
import { afterEach, expect, test, vi } from 'vitest';
import type { BrainApplication } from '../../brain-application.ts';
import { createDocExtensions } from '../../doc-extensions.ts';
import * as runtimeLogger from '../../runtime-logger.ts';
import { parseDocId } from '../../storage/doc-id.ts';
import {
  createAuthenticatedBrainMcpServicesHandler,
  createBrainMcpServicesHandler,
} from './handler.ts';
import { uploadedAsset } from './tools/uploaded-asset.test-helper.ts';

const origin = 'https://cloud.example.com';

afterEach(() => vi.restoreAllMocks());

test('brain MCP requests are logged under /mcp and their problems name the MCP handler', async () => {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  vi.spyOn(runtimeLogger, 'getLogger').mockReturnValue(log);
  const mcp = createAuthenticatedBrainMcpServicesHandler({} as never, {
    version: '0.0.0-test',
    versionFloor: null,
    origin,
    principalResolver: {
      resolve: async () => ({ outcome: 'anonymous', reason: 'no-credential' }),
    },
  });

  const anonymous = await mcp(
    new Request(`${origin}/mcp`, {
      headers: { 'openknowledge-connection-type': 'cli' },
      method: 'POST',
      body: '{}',
    }),
  );
  const foreign = await mcp(
    new Request(`${origin}/mcp`, {
      method: 'POST',
      headers: { 'openknowledge-connection-type': 'cli', Origin: 'https://foreign.example' },
      body: '{}',
    }),
  );

  expect([anonymous.status, foreign.status]).toEqual([401, 403]);
  const accessRoutes = log.info.mock.calls
    .map(([record]) => record as { event?: string; route?: string })
    .filter((record) => record.event === 'api.access')
    .map((record) => record.route);
  expect(accessRoutes).toEqual(['/mcp', '/mcp']);
  expect(log.warn).toHaveBeenCalledWith(
    expect.objectContaining({ event: 'api.error', status: 403, handler: 'mcp' }),
    expect.any(String),
  );
});

test.each(['revoked', 'stale', 'unknown'] as const)(
  'MCP upload preserves refusal semantics (%s)',
  async (kind) => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const revoked = new Error('revoked');
    let current = true;
    const requireEdit = vi.fn(async () => ({
      assertCurrent() {
        if (!current) throw revoked;
      },
    }));
    const actionAccess = { require: requireEdit };
    const published = vi.fn();
    const mcp = createBrainMcpServicesHandler(
      { exec: {} as never },
      {
        version: '0.0.0-test',
        versionFloor: null,
        uploads: {
          upload: async (actor, _input, passedAccess) => {
            expect(passedAccess?.permission).toBe('can_edit');
            expect(requireEdit).toHaveBeenCalledWith('can_edit');
            expect(actor.authorized()).toBe(true);
            entered.resolve();
            await release.promise;
            if (!actor.authorized())
              return { kind: 'refused', type: 'urn:openknowledge:error:membership-unavailable' };
            published();
            return {
              kind: 'uploaded',
              asset: uploadedAsset({ id: 'asset-test', path: 'file.txt' }),
              deduped: false,
            };
          },
        },
      },
    );
    const bytes = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489',
      'hex',
    );
    const pending = mcp(
      new Request(`${origin}/mcp`, {
        method: 'POST',
        headers: {
          'openknowledge-connection-type': 'cli',
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'upload-current',
          method: 'tools/call',
          params: {
            name: 'upload',
            arguments: {
              name: 'file.png',
              size: bytes.length,
              content: bytes.toString('base64'),
              sha256: createHash('sha256').update(bytes).digest('hex'),
            },
          },
        }),
      }),
      {
        principal: { id: 'upload-owner', source: 'okcloud' },
        actionAccess,
        mapActionRefusal: (error) =>
          kind !== 'unknown' && error === revoked
            ? {
                code: kind === 'stale' ? 'project-action-stale' : 'membership-unavailable',
                message: 'Project access changed',
                retryable: kind === 'stale',
              }
            : undefined,
      },
    );
    await Promise.race([
      entered.promise,
      pending.then(async (response) => {
        throw new Error(`upload did not reach storage: ${await response.clone().text()}`);
      }),
    ]);
    current = false;
    release.resolve();
    const response = await pending;
    expect(await response.text()).toContain(
      kind === 'unknown'
        ? 'internal'
        : kind === 'stale'
          ? 'project-action-stale'
          : 'membership-unavailable',
    );
    expect(requireEdit).toHaveBeenCalledWith('can_edit');
    expect(published).not.toHaveBeenCalled();
  },
);

async function uploadInlinePage(document: (id: string) => Promise<undefined>) {
  const created = vi.fn(async (name: string) => ({
    ok: true as const,
    id: parseDocId('imported-page'),
    name,
  }));
  const application = {
    docExtensions: createDocExtensions(),
    signal: () => {},
    createDocumentWithContent: created,
    docRegistry: {
      resolvePath: () => ({ ok: false as const, reason: 'not-found' as const }),
      pathForId: () => undefined,
    },
  } as unknown as BrainApplication;
  const mcp = createBrainMcpServicesHandler(
    { exec: {} as never, documentImports: { application, document } },
    {
      version: '0.0.0-test',
      versionFloor: null,
      uploads: { upload: vi.fn(), attachmentFolderPath: async () => '' },
    },
  );
  const bytes = Buffer.from('# Plan\n');

  const response = await mcp(
    new Request(`${origin}/mcp`, {
      method: 'POST',
      headers: {
        'openknowledge-connection-type': 'cli',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'page-upload',
        method: 'tools/call',
        params: {
          name: 'upload',
          arguments: {
            name: 'plan.md',
            folder: 'notes',
            size: bytes.length,
            content: bytes.toString('base64'),
            sha256: createHash('sha256').update(bytes).digest('hex'),
          },
        },
      }),
    }),
    { principal: { id: 'page-owner', source: 'okcloud' } },
  );

  const event = (await response.text()).split('data: ')[1] ?? '';
  expect(created).toHaveBeenCalledWith(
    'notes/plan',
    '.md',
    expect.anything(),
    '# Plan\n',
    undefined,
  );
  const { result } = JSON.parse(event) as {
    result: { isError?: boolean; structuredContent: { error: unknown } };
  };
  return result;
}

test('an inline page removed before its answer is read is refused as not found, not as an internal error', async () => {
  const result = await uploadInlinePage(async () => undefined);

  expect(result.isError).toBe(true);
  expect(result.structuredContent.error).toEqual({
    code: 'asset-not-found',
    message:
      'The page was saved, but it has since been moved to the trash or deleted. Someone may have removed it on purpose: restore it or upload it again only if the user asks.',
    retryable: false,
  });
});

test('an inline page whose answer cannot be read back is reported as saved, not as a failure to retry', async () => {
  const result = await uploadInlinePage(async () => {
    throw new Error('database is locked');
  });

  expect(result.isError).toBe(true);
  expect(result.structuredContent.error).toMatchObject({
    code: 'asset-not-ready',
    message: expect.stringContaining('The page was saved at `notes/plan.md`'),
    retryable: false,
  });
});

test.each([
  ['a local host', {}, ['name', 'version']],
  [
    'a Cloud host',
    { cloudIdentity: true as const },
    ['icons', 'name', 'title', 'version', 'websiteUrl'],
  ],
])('initialize on %s names the server for that host', async (_label, host, fields) => {
  const mcp = createBrainMcpServicesHandler(
    { exec: {} as never },
    { version: '0.0.0-test', versionFloor: null, ...host },
  );

  const response = await mcp(
    new Request(`${origin}/mcp`, {
      method: 'POST',
      headers: {
        'openknowledge-connection-type': 'cli',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'init',
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'identity-test', version: '1.0.0' },
        },
      }),
    }),
    { principal: { id: 'identity-owner', source: 'okcloud' } },
  );

  const event = (await response.text()).split('data: ')[1] ?? '';
  const { result } = JSON.parse(event) as { result: { serverInfo: object } };
  expect(Object.keys(result.serverInfo).sort()).toEqual(fields);
});

test.each(['made-up', 'cloud_mcp', 'system', 'browser'])(
  'the brain MCP refuses the connection type %s with 400 before any tool runs',
  async (type) => {
    const upload = vi.fn();
    const mcp = createBrainMcpServicesHandler(
      { exec: {} as never },
      { version: '0.0.0-test', versionFloor: null, uploads: { upload } },
    );
    const response = await mcp(
      new Request(`${origin}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'openknowledge-connection-type': type,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'typed',
          method: 'tools/call',
          params: {
            name: 'upload',
            arguments: {
              name: 'file.txt',
              size: 1,
              content: 'YQ==',
              sha256: 'ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb',
            },
          },
        }),
      }),
      { principal: { id: 'typed-owner', source: 'okcloud' } },
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { code: -32600, data: { code: 'invalid-request' } },
    });
    expect(upload).not.toHaveBeenCalled();
  },
);
