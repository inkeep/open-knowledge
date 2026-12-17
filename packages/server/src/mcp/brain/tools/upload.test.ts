import { createHash } from 'node:crypto';
import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { UPLOAD_PROBLEM_TYPES } from '@inkeep/openknowledge-core/uploads';
import { CLIENT_INFO_META_KEY, PROTOCOL_VERSION_META_KEY } from '@modelcontextprotocol/server';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import type { ExecCallDeps } from '../../../bash/exec-call.ts';
import { declaredActionAccess, ENTRY_ACTIONS } from '../../../entry-actions.ts';
import { MCP_SESSION_ID_HEADER, MCP_SESSION_NAME_HEADER } from '../../agent-identity.ts';
import { LARGE_FILE_DOOR } from '../generated/extras/upload.ts';
import { requiredGeneratedTool } from '../generated/tools/assemble.ts';
import { createBrainMcpFetch } from '../server.ts';
import { type BrainCaller, brainCaller } from '../shared/caller.ts';
import { MODERN_PROTOCOL_VERSION } from '../shared/protocol.ts';
import { uploadToolError } from '../shared/upload-answers.ts';
import type {
  BrainDocumentImportInput,
  BrainImportedDocument,
  BrainUploadAttribution,
  BrainUploadInput,
  BrainUploadResult,
  BrainUploadTools,
} from './upload.ts';
import { uploadedAsset, uploadedDocument } from './uploaded-asset.test-helper.ts';

const uploadTool = requiredGeneratedTool('upload');

const MIB = 1024 * 1024;

const EXE = Uint8Array.of(0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00, 0x04, 0x00, 0x00, 0x00);

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function base64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

const PLAN = uploadedDocument({ id: generateResourceId('document'), path: 'notes/plan.md' });

const IMPORTED_PAGE: BrainImportedDocument = {
  kind: 'page',
  document: PLAN,
  deduped: false,
};

function recordingUploads(
  answer: BrainUploadResult,
  imported: BrainImportedDocument = IMPORTED_PAGE,
): {
  uploads: BrainUploadTools;
  calls: BrainUploadInput[];
  imports: BrainDocumentImportInput[];
  attributions: BrainUploadAttribution[];
} {
  const calls: BrainUploadInput[] = [];
  const imports: BrainDocumentImportInput[] = [];
  const attributions: BrainUploadAttribution[] = [];
  return {
    calls,
    imports,
    attributions,
    uploads: {
      upload: async (attribution, input) => {
        attributions.push(attribution);
        calls.push(input);
        return answer;
      },
      importDocument: async (attribution, input) => {
        attributions.push(attribution);
        imports.push(input);
        return imported;
      },
    },
  };
}

interface McpCallFrom {
  readonly caller?: BrainCaller;
  readonly clientName?: string;
}

async function brainMcp(
  uploads: BrainUploadTools | undefined,
  method: string,
  params: Record<string, unknown>,
  from: McpCallFrom = {},
): Promise<unknown> {
  const modern = from.clientName !== undefined;
  const body = {
    jsonrpc: '2.0',
    id: 'u1',
    method,
    params: modern
      ? {
          ...params,
          _meta: {
            [PROTOCOL_VERSION_META_KEY]: MODERN_PROTOCOL_VERSION,
            [CLIENT_INFO_META_KEY]: { name: from.clientName, version: '0.0.0' },
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        }
      : params,
  };
  const request = new Request('https://project-upload-test.invalid/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(modern && {
        'mcp-method': method,
        'mcp-protocol-version': MODERN_PROTOCOL_VERSION,
        ...(typeof params.name === 'string' && { 'mcp-name': params.name }),
      }),
    },
    body: JSON.stringify(body),
  });
  const response = await createBrainMcpFetch()(request, body, {
    exec: {} as ExecCallDeps,
    caller: from.caller ?? brainCaller('principal-upload-test', {}),
    mapActionRefusal: (error) =>
      error instanceof Error && error.message === 'can_edit'
        ? { code: 'brain-action-permission', message: 'needs can_edit', retryable: false }
        : undefined,
    version: '0.0.0',
    ...(uploads === undefined ? {} : { uploads }),
  });
  const text = await response.text();
  return (
    JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)) as { result: unknown }
  ).result;
}

async function callUpload(
  uploads: BrainUploadTools | undefined,
  args: Record<string, unknown>,
  from: McpCallFrom = {},
): Promise<Record<string, unknown>> {
  const result = (await brainMcp(
    uploads,
    'tools/call',
    { name: 'upload', arguments: args },
    from,
  )) as {
    structuredContent?: Record<string, unknown>;
    content: { text: string }[];
  };
  return result.structuredContent ?? JSON.parse(result.content[0]?.text ?? '{}');
}

const DIAGRAM_ASSET = uploadedAsset({ id: 'asset-1', path: 'images/diagram.png' });

const STORED_ETAG = '"sha256-stored"';

const UPLOADED: BrainUploadResult = {
  kind: 'uploaded',
  asset: DIAGRAM_ASSET,
  storedEtag: STORED_ETAG,
  deduped: false,
};

describe('the upload tool checks the inline carrier before the lifecycle runs', () => {
  const bytes = Uint8Array.of(
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    0x00,
    0x00,
    0x00,
    0x0d,
    0x49,
    0x48,
    0x44,
    0x52,
    0x00,
    0x00,
    0x00,
    0x01,
    0x00,
    0x00,
    0x00,
    0x01,
    0x08,
    0x06,
    0x00,
    0x00,
    0x00,
    0x1f,
    0x15,
    0xc4,
    0x89,
  );
  const jpeg = Uint8Array.of(
    0xff,
    0xd8,
    0xff,
    0xe0,
    0x00,
    0x10,
    0x4a,
    0x46,
    0x49,
    0x46,
    0x00,
    0x01,
  );
  const text = new TextEncoder().encode('plain text pretending to be an image\n');

  test('a whole file reaches the lifecycle as one create request with its bytes', async () => {
    const { uploads, calls } = recordingUploads(UPLOADED);
    const result = await callUpload(uploads, {
      name: 'diagram.png',
      content: base64(bytes),
      size: bytes.byteLength,
      sha256: sha256(bytes).toUpperCase(),
      folder: 'images',
    });
    expect(result).toEqual({
      asset: DIAGRAM_ASSET,
      storedEtag: STORED_ETAG,
      deduped: false,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.request).toEqual({
      name: 'diagram.png',
      size: 33,
      contentType: 'image/png',
      sha256: sha256(bytes),
      folder: 'images',
      matchCollisionCandidates: true,
    });
    expect([...(calls[0]?.bytes ?? [])]).toEqual([...bytes]);
  });

  test('a member without can_edit is refused before the lifecycle runs', async () => {
    const { uploads, calls } = recordingUploads(UPLOADED);
    const viewer: BrainCaller = brainCaller('principal-upload-test', {});
    const refusing: BrainUploadTools = {
      ...uploads,
      actionAccess: declaredActionAccess(
        {
          require: async (permission) => {
            throw new Error(permission);
          },
        },
        ENTRY_ACTIONS.upload,
      ),
    };
    const result = await callUpload(
      refusing,
      {
        name: 'diagram.png',
        content: base64(bytes),
        size: bytes.byteLength,
        sha256: sha256(bytes),
      },
      { caller: viewer },
    );
    expect(result).toMatchObject({ error: { code: 'brain-action-permission' } });
    expect(calls).toHaveLength(0);
  });

  test('a JPEG named .png reaches the lifecycle under its own name, declared as a JPEG', async () => {
    const { uploads, calls } = recordingUploads(UPLOADED);
    await callUpload(uploads, {
      name: 'photo.png',
      content: base64(jpeg),
      size: jpeg.byteLength,
      sha256: sha256(jpeg),
    });
    expect(calls.map((call) => call.request)).toEqual([
      {
        name: 'photo.png',
        size: 12,
        contentType: 'image/jpeg',
        sha256: sha256(jpeg),
        matchCollisionCandidates: true,
      },
    ]);
  });

  test.each([
    { name: 'notes.png', bytes: text, contentType: 'text/plain' },
    { name: 'tool.exe', bytes: EXE, contentType: 'application/octet-stream' },
  ])(
    '$name reaches the lifecycle under its own name, typed by its bytes as $contentType',
    async ({ name, bytes: file, contentType }) => {
      const { uploads, calls } = recordingUploads(UPLOADED);
      expect(
        await callUpload(uploads, {
          name,
          content: base64(file),
          size: file.byteLength,
          sha256: sha256(file),
        }),
      ).toMatchObject({ asset: { path: DIAGRAM_ASSET.path } });
      expect(calls.map((call) => call.request)).toEqual([
        {
          name,
          size: file.byteLength,
          contentType,
          sha256: sha256(file),
          matchCollisionCandidates: true,
        },
      ]);
    },
  );

  test('a data URI prefix is accepted around the base64', async () => {
    const { uploads, calls } = recordingUploads(UPLOADED);
    const result = await callUpload(uploads, {
      name: 'diagram.png',
      content: `data:image/png;base64,${base64(bytes)}`,
      size: bytes.byteLength,
      sha256: sha256(bytes),
      parentDocumentPath: 'notes/plan.md',
      placement: 'parent_dir',
    });
    expect(result).toEqual({
      asset: DIAGRAM_ASSET,
      storedEtag: STORED_ETAG,
      deduped: false,
    });
    expect(calls[0]?.request).toMatchObject({
      parentDocName: 'notes/plan.md',
      placement: 'parent_dir',
    });
  });

  test.each([
    {
      why: 'base64 cut short',
      args: { content: base64(bytes).slice(0, 8), size: 33, sha256: sha256(bytes) },
      error: { code: 'content-mismatch', retryable: false },
      says: '`content` decodes to 6 bytes but `size` is 33.',
    },
    {
      why: 'bytes that do not hash to sha256',
      args: { content: base64(bytes), size: 33, sha256: sha256(new Uint8Array([1])) },
      error: { code: 'content-mismatch', retryable: false },
      says: '`content` does not hash to `sha256`.',
    },
    {
      why: 'content that is not base64',
      args: { content: 'not*base64', size: 33, sha256: sha256(bytes) },
      error: { code: 'invalid-request', retryable: false },
      says: '`content` is not valid base64.',
    },
    {
      why: 'a size one byte over the inline cap',
      args: { content: base64(bytes), size: 4 * MIB + 1, sha256: sha256(bytes) },
      error: { code: 'payload-too-large', retryable: false },
      says: `'diagram.png' is 4194305 bytes, over the 4 MiB limit for inline \`content\`, so nothing was saved. ${LARGE_FILE_DOOR}`,
    },
  ])('refuses $why and runs nothing', async ({ args, error, says }) => {
    const { uploads, calls } = recordingUploads(UPLOADED);
    const result = await callUpload(uploads, { name: 'diagram.png', ...args });
    expect(result).toMatchObject({ error });
    expect((result.error as { message: string }).message).toContain(says);
    expect(calls).toHaveLength(0);
    expect(
      await callUpload(uploads, {
        name: 'diagram.png',
        content: base64(bytes),
        size: 33,
        sha256: sha256(bytes),
      }),
    ).toMatchObject({ asset: { path: 'images/diagram.png' } });
    expect(calls).toHaveLength(1);
  });

  test('an oversize file from claude.ai is sent to the upload page first, not to a shell', async () => {
    const { uploads } = recordingUploads(UPLOADED);
    const result = await callUpload(
      uploads,
      { name: 'diagram.png', content: base64(bytes), size: 4 * MIB + 1, sha256: sha256(bytes) },
      { clientName: 'Anthropic/ClaudeAI' },
    );
    const message = (result.error as { message: string }).message;
    expect(message).toContain('its sandbox cannot reach OpenKnowledge');
    expect(message.indexOf('`op.kind: "request"`')).toBeLessThan(
      message.indexOf('`content`, practical'),
    );
    expect(message).not.toContain('`op.kind: "create"`');
    expect(message).not.toContain('openknowledge-cloud upload');
  });

  test('a lifecycle refusal comes back as its mapped tool error', async () => {
    const { uploads } = recordingUploads({
      kind: 'refused',
      type: 'urn:openknowledge:error:asset-name-refused',
      nameReason: 'reserved-name',
    });
    expect(
      await callUpload(uploads, {
        name: 'diagram.png',
        content: base64(bytes),
        size: 33,
        sha256: sha256(bytes),
      }),
    ).toEqual({
      error: {
        code: 'asset-name-refused',
        message:
          "'diagram.png' cannot be used as a file name in the destination folder. Rename the file and upload it again. Reason: reserved_device_name.",
        retryable: false,
      },
    });
  });

  test('a storage quota refusal names the brain limit, the bytes in use and the file size', async () => {
    const { uploads } = recordingUploads({
      kind: 'refused',
      type: 'urn:openknowledge:error:storage-quota-exceeded',
      limitBytes: 100_000_000_000,
      usedBytes: 99_500_000_000,
      requestedBytes: 2_000_000_000,
    });
    expect(
      await callUpload(uploads, {
        name: 'diagram.png',
        content: base64(bytes),
        size: 33,
        sha256: sha256(bytes),
      }),
    ).toEqual({
      error: {
        code: 'storage-quota-exceeded',
        message:
          'The file would take this brain past its 100 GB storage limit (99.5 GB in use, this file is 2 GB), so it was not saved. Deleted files keep counting while they are in the trash, so deleting files makes no room at once.',
        retryable: false,
      },
    });
  });

  test('an upload that takes the brain past 80% of its storage limit carries a warning', async () => {
    const { uploads } = recordingUploads({
      ...UPLOADED,
      warnings: [
        {
          code: 'storage_near_limit',
          detail:
            'When this upload was reserved, this brain used 85 GB of its 100 GB storage limit, including 0 B reserved by uploads then in progress.',
        },
      ],
    });
    expect(
      await callUpload(uploads, {
        name: 'diagram.png',
        content: base64(bytes),
        size: 33,
        sha256: sha256(bytes),
      }),
    ).toEqual({
      asset: DIAGRAM_ASSET,
      storedEtag: STORED_ETAG,
      deduped: false,
      warnings: [
        {
          code: 'storage_near_limit',
          detail:
            'When this upload was reserved, this brain used 85 GB of its 100 GB storage limit, including 0 B reserved by uploads then in progress.',
        },
      ],
    });
  });

  test('the listed output schema declares the storage warning in the shared warnings channel', async () => {
    const { tools } = (await brainMcp(recordingUploads(UPLOADED).uploads, 'tools/list', {})) as {
      tools: { name: string; outputSchema?: { properties?: Record<string, unknown> } }[];
    };
    const listed = tools.find((tool) => tool.name === 'upload');
    expect(listed?.outputSchema?.properties).toMatchObject({
      kind: {
        type: 'string',
        examples: ['document', 'asset', 'upload', 'existing_asset', 'existing_document'],
      },
      asset: { type: 'object' },
      storedEtag: { type: 'string' },
      document: { type: 'object' },
      uploadStatus: {
        type: 'string',
        examples: ['pending', 'uploading', 'complete', 'incomplete'],
      },
      storedAssetReason: {
        type: 'string',
        examples: [
          'over_edit_limit',
          'not_utf8',
          'svg',
          'page_collision',
          'protected_location',
          'conversion_failed',
          'retained_as_asset',
        ],
      },
      warnings: {
        type: 'array',
        minItems: 1,
        items: { type: 'object', required: ['code', 'detail'] },
      },
    });
    expect(listed?.outputSchema?.properties).not.toHaveProperty('warningCodes');
  });

  test('the listed input schema offers an optional string summary described for uploads', async () => {
    const { tools } = (await brainMcp(recordingUploads(UPLOADED).uploads, 'tools/list', {})) as {
      tools: {
        name: string;
        inputSchema: {
          properties?: Record<string, { type?: string; description?: string }>;
          required?: string[];
        };
      }[];
    };
    const upload = tools.find((tool) => tool.name === 'upload')?.inputSchema;
    expect(upload?.properties?.summary).toMatchObject({ type: 'string' });
    expect(upload?.required ?? []).not.toContain('summary');
    const description = upload?.properties?.summary?.description ?? '';
    expect(description).toContain('page or text document');
    expect(description).not.toMatch(/command/i);
  });

  test('a host that serves no uploads does not list the tool', async () => {
    const { tools } = (await brainMcp(undefined, 'tools/list', {})) as {
      tools: { name: string }[];
    };
    expect(tools.map((tool) => tool.name)).not.toContain('upload');
    expect(tools.map((tool) => tool.name)).toContain('exec');
  });

  test('a host that serves no uploads answers a forwarded upload call with a structured refusal', async () => {
    const result = (await brainMcp(undefined, 'tools/call', {
      name: 'upload',
      arguments: { name: 'a.png', content: '', size: 0, sha256: sha256(new Uint8Array()) },
    })) as { isError?: boolean; content: { text: string }[] };
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]?.text ?? '{}')).toMatchObject({
      error: { code: 'unsupported-brain', retryable: false },
    });
  });

  test('replacing a file sends its asset and version, and returns the new etag', async () => {
    const { uploads, calls } = recordingUploads({ ...UPLOADED, storedEtag: '"sha256-new"' });
    const result = await callUpload(uploads, {
      name: 'diagram.png',
      content: base64(bytes),
      size: bytes.byteLength,
      sha256: sha256(bytes),
      replaceAssetId: 'asset-1',
      ifMatch: '"sha256-old"',
    });
    expect(result).toMatchObject({
      asset: { id: 'asset-1', etag: '"sha256-current"' },
      storedEtag: '"sha256-new"',
    });
    expect(calls[0]?.request).toMatchObject({ replaceAssetId: 'asset-1' });
    expect(calls[0]?.ifMatch).toBe('"sha256-old"');
  });

  test('a replacement needs no name, and the bytes still decide its type', async () => {
    const { uploads, calls } = recordingUploads({ ...UPLOADED, storedEtag: '"sha256-new"' });
    const result = await callUpload(uploads, {
      content: base64(bytes),
      size: bytes.byteLength,
      sha256: sha256(bytes),
      replaceAssetId: 'asset-1',
      ifMatch: '"sha256-old"',
    });
    expect(result).toMatchObject({ asset: { id: 'asset-1' }, storedEtag: '"sha256-new"' });
    expect(calls[0]?.request).toMatchObject({
      replaceAssetId: 'asset-1',
      contentType: 'image/png',
    });
  });

  test('a new file without a name is refused before anything runs', async () => {
    const { uploads, calls } = recordingUploads(UPLOADED);
    const result = await callUpload(uploads, {
      content: base64(bytes),
      size: bytes.byteLength,
      sha256: sha256(bytes),
    });
    expect(result).toMatchObject({ error: { code: 'invalid-arguments', retryable: false } });
    expect(calls).toEqual([]);
  });

  test('the hints say a call can overwrite a file and is not safe to repeat blindly', () => {
    expect(uploadTool.config.annotations).toMatchObject({
      destructiveHint: true,
      idempotentHint: false,
    });
  });

  test.each([
    ['without ifMatch', { replaceAssetId: 'asset-1' }],
    ['with ifMatch alone', { ifMatch: '"sha256-old"' }],
    ['with a folder', { replaceAssetId: 'asset-1', ifMatch: '"sha256-old"', folder: 'images' }],
  ])('a replacement %s is refused before anything runs', async (_, extra) => {
    const { uploads, calls } = recordingUploads(UPLOADED);
    const result = await callUpload(uploads, {
      name: 'diagram.png',
      content: base64(bytes),
      size: bytes.byteLength,
      sha256: sha256(bytes),
      ...extra,
    });
    expect(result).toMatchObject({ error: { code: 'invalid-arguments', retryable: false } });
    expect(calls).toEqual([]);
  });
});

describe('a Markdown upload goes through the page import, and every other file is uploaded', () => {
  const markdown = new TextEncoder().encode('# Plan\r\n\r\nShip it.\r\n');
  const mdArgs = (name: string, extra: Record<string, unknown> = {}) => ({
    name,
    content: base64(markdown),
    size: markdown.byteLength,
    sha256: sha256(markdown),
    ...extra,
  });

  test.each(['plan.md', 'plan.mdx', 'PLAN.MD', 'run.sh', 'data.json', 'Makefile', 'index.html'])(
    '%s reaches the import with its name, placement and exact bytes, and never the file upload',
    async (name) => {
      const { uploads, calls, imports } = recordingUploads(UPLOADED);
      const result = await callUpload(
        uploads,
        mdArgs(name, { parentDocumentPath: 'notes/index.md', placement: 'parent_dir' }),
      );
      expect(result).toEqual({ kind: 'document', document: PLAN, deduped: false });
      expect(calls).toEqual([]);
      expect(imports.map((input) => ({ ...input, bytes: [...input.bytes] }))).toEqual([
        { name, parentDocName: 'notes/index.md', placement: 'parent_dir', bytes: [...markdown] },
      ]);
    },
  );

  test('a Markdown name that is a path is refused as a name, and nothing is imported or stored', async () => {
    const { uploads, calls, imports } = recordingUploads(UPLOADED);
    expect(await callUpload(uploads, mdArgs('a/b.md'))).toEqual({
      error: {
        code: 'asset-name-refused',
        message: expect.stringContaining("'a/b.md'"),
        retryable: false,
      },
    });
    expect(imports).toEqual([]);
    expect(calls).toEqual([]);
  });

  test('a Markdown file the import stores as a file returns the file and its version', async () => {
    const bigNotes = uploadedAsset({
      id: 'asset-9',
      path: 'big.md',
      contentType: 'text/markdown',
      assetClass: 'text',
      mediaKind: 'text',
      etag: '"sha256-big"',
      assetReason: 'over_edit_limit',
    });
    const { uploads } = recordingUploads(UPLOADED, {
      kind: 'uploaded',
      asset: bigNotes,
      storedEtag: '"sha256-big"',
      storedFileReason: 'over_edit_limit',
      deduped: false,
    });
    expect(await callUpload(uploads, mdArgs('big.md'))).toEqual({
      kind: 'asset',
      asset: bigNotes,
      storedEtag: '"sha256-big"',
      storedAssetReason: 'over_edit_limit',
      deduped: false,
    });
  });

  test('replacing a stored Markdown file uploads its bytes and keeps it a file', async () => {
    const { uploads, calls, imports } = recordingUploads(UPLOADED);
    await callUpload(
      uploads,
      mdArgs('big.md', { replaceAssetId: 'asset-9', ifMatch: '"sha256-big"' }),
    );
    expect(imports).toEqual([]);
    expect(calls.map((call) => call.request)).toEqual([
      {
        name: 'big.md',
        size: markdown.byteLength,
        contentType: 'text/plain',
        sha256: sha256(markdown),
        replaceAssetId: 'asset-9',
      },
    ]);
  });

  test('a summary given with a replacement is not an error, and the file is replaced as without one', async () => {
    const { uploads, calls, imports } = recordingUploads({
      ...UPLOADED,
      storedEtag: '"sha256-new"',
    });
    expect(
      await callUpload(
        uploads,
        mdArgs('big.md', {
          replaceAssetId: 'asset-9',
          ifMatch: '"sha256-big"',
          summary: 'Refresh the notes',
        }),
      ),
    ).toMatchObject({ asset: { id: 'asset-1' }, storedEtag: '"sha256-new"' });
    expect(imports).toEqual([]);
    expect(calls.map((call) => call.request)).toEqual([
      {
        name: 'big.md',
        size: markdown.byteLength,
        contentType: 'text/plain',
        sha256: sha256(markdown),
        replaceAssetId: 'asset-9',
      },
    ]);
  });

  test('a page the import refuses comes back as its code and the reason the brain gave', async () => {
    const { uploads } = recordingUploads(UPLOADED, {
      kind: 'problem',
      problem: {
        status: 409,
        type: 'urn:openknowledge:error:name-collision',
        title: "'readme.md' differs from 'README.md' only in letter case.",
      },
    });
    expect(await callUpload(uploads, mdArgs('readme.md'))).toEqual({
      error: {
        code: 'name-collision',
        message: "'readme.md' differs from 'README.md' only in letter case.",
        retryable: false,
      },
    });
  });

  test('a Markdown file the import could not store as a file names it and the limit', async () => {
    const { uploads } = recordingUploads(UPLOADED, {
      kind: 'refused',
      type: 'urn:openknowledge:error:file-too-large',
      limitBytes: 2 * MIB,
    });
    expect(await callUpload(uploads, mdArgs('latin1.md'))).toEqual({
      error: {
        code: 'file-too-large',
        message:
          "'latin1.md' is larger than the 2 MiB upload limit this brain accepts, so it was not saved. Upload a smaller file.",
        retryable: false,
      },
    });
  });
});

describe('every upload problem type maps to one tool error', () => {
  test('codes keep the brain tool names and retryability follows the upload driver', () => {
    expect(
      Object.fromEntries(
        UPLOAD_PROBLEM_TYPES.map((type) => {
          const { code, retryable } = uploadToolError({ kind: 'refused', type });
          return [code, retryable];
        }),
      ),
    ).toEqual({
      'invalid-request': false,
      'content-mismatch': false,
      'part-size-mismatch': false,
      forbidden: false,
      'membership-unavailable': false,
      'brain-action-credential': false,
      'brain-action-permission': false,
      'brain-action-stale': true,
      'brain-action-superseded': false,
      'upload-not-found': false,
      'upload-state-conflict': false,
      'idempotency-key-reused': false,
      'concurrent-operation': true,
      'asset-uploading': true,
      'asset-not-ready': false,
      'asset-not-found': false,
      'document-not-found': false,
      'asset-name-refused': false,
      'not-a-folder': false,
      'reserved-document-name': false,
      'document-already-exists': false,
      'name-collision': false,
      'asset-precondition-failed': false,
      'precondition-required': false,
      'file-too-large': false,
      'unsupported-asset-type': false,
      'rate-limited': true,
      'brain-busy': true,
      'sync-not-active': false,
      'request-timeout': true,
      'api-timeout': false,
      'payload-too-large': false,
      'brain-importing': true,
      'principal-mismatch': false,
      'upgrade-required': false,
      'folder-sync-binding-not-current': false,
      'folder-sync-operation-required': false,
      'unknown-brain': false,
      'api-unavailable': false,
      'storage-full': false,
      'storage-quota-exceeded': false,
      'storage-limit-reached': false,
      'storage-error': true,
      'upload-page-link-unavailable': true,
      internal: false,
      'brain-open-failed': false,
    });
  });

  test('a refusal that carries a retry delay is retryable after it, whatever its type', () => {
    expect(
      uploadToolError({
        kind: 'refused',
        type: 'urn:openknowledge:error:upload-not-found',
        reason: 'discarded',
        retryAfterSeconds: 3,
      }),
    ).toMatchObject({ code: 'upload-not-found', retryable: true });
    expect(
      uploadToolError({
        kind: 'refused',
        type: 'urn:openknowledge:error:upload-not-found',
        reason: 'discarded',
      }),
    ).toMatchObject({ code: 'upload-not-found', retryable: false });
  });

  test('a retryable refusal says when to retry, and a file over the cap is not sent elsewhere', () => {
    expect(
      uploadToolError({
        kind: 'refused',
        type: 'urn:openknowledge:error:rate-limited',
        retryAfterSeconds: 30,
      }),
    ).toEqual({
      code: 'rate-limited',
      message: 'Too many uploads are open in this brain. Retry after 30 s.',
      retryable: true,
    });
    expect(
      uploadToolError({ kind: 'refused', type: 'urn:openknowledge:error:file-too-large' }),
    ).toEqual({
      code: 'file-too-large',
      message: 'The file is larger than this brain accepts, whichever way it is sent.',
      retryable: false,
    });
  });

  test.each([
    {
      refusal: { type: 'urn:openknowledge:error:file-too-large', limitBytes: 3 * MIB },
      says: "'clip.mov' is larger than the 3 MiB upload limit this brain accepts, so it was not saved. Upload a smaller file.",
    },
  ] as const)(
    'a refusal for a named file names it: $refusal.type $refusal',
    ({ refusal, says }) => {
      const error = uploadToolError({ kind: 'refused', ...refusal }, undefined, 'clip.mov');
      expect(error.message).toContain(says);
      expect(error.retryable).toBe(false);
    },
  );

  const SECRET_PATH_SAYS =
    "'clip.mov' names a credentials file or folder, such as .env, .envrc, id_rsa or .ssh, which stays on the computer it came from and is not stored in the brain. If this file holds no credentials, rename it and add it again.";
  const RESERVED_PATH_SAYS =
    "'clip.mov' would go in a folder the brain keeps for itself, so it was not saved. Choose another `folder`.";
  const IGNORED_PATH_SAYS =
    "'clip.mov' is a temporary or system file that brains do not store. Upload the original file instead.";
  const CASE_CLASH_SAYS =
    "'clip.mov' differs from 'media/Clip.mov' only in letter case or Unicode form, so the two can't share a folder. Choose another name, or rename 'media/Clip.mov'.";
  const NAME_SAYS =
    "'clip.mov' cannot be used as a file name in the destination folder. Rename the file and upload it again.";

  test.each([
    { nameReason: 'secret-path', says: SECRET_PATH_SAYS, published: 'secret_path' },
    { nameReason: 'reserved-path', says: RESERVED_PATH_SAYS, published: 'reserved_path' },
    { nameReason: 'ignored-path', says: IGNORED_PATH_SAYS, published: 'ignored_path' },
    { nameReason: 'case-clash', says: CASE_CLASH_SAYS, published: 'case_clash' },
    { nameReason: 'trailing-space', says: NAME_SAYS, published: 'trailing_space' },
    { nameReason: 'invalid-name', says: NAME_SAYS, published: 'invalid_name' },
    { nameReason: 'name-taken', says: NAME_SAYS, published: 'name_taken' },
  ] as const)(
    'a name refused as $nameReason is explained as before and names the reason $published',
    ({ nameReason, says, published }) => {
      const error = uploadToolError(
        {
          kind: 'refused',
          type: 'urn:openknowledge:error:asset-name-refused',
          nameReason,
          clashesWith: 'media/Clip.mov',
        },
        undefined,
        'clip.mov',
      );
      expect(error.message).toBe(`${says} Reason: ${published}.`);
      expect(error.retryable).toBe(false);
    },
  );

  test('a refused name shows its control and bidi characters escaped', () => {
    const name = `invoice${String.fromCodePoint(0x202e)}gpj.exe`;
    expect(
      uploadToolError(
        {
          kind: 'refused',
          type: 'urn:openknowledge:error:asset-name-refused',
          nameReason: 'reserved-name',
        },
        undefined,
        name,
      ).message,
    ).toContain("'invoice\\u202egpj.exe' cannot be used as a file name");
  });

  test('a refusal names its failing field, the size limit, whose open uploads fill the cap, or a busy brain', () => {
    const messageOf = (refusal: Parameters<typeof uploadToolError>[0]) =>
      uploadToolError(refusal).message;
    expect(
      messageOf({
        kind: 'refused',
        type: 'urn:openknowledge:error:invalid-request',
        field: 'name',
      }),
    ).toBe('The upload was refused as malformed: `name` is missing or invalid.');
    expect(
      messageOf({
        kind: 'refused',
        type: 'urn:openknowledge:error:file-too-large',
        limitBytes: 20 * 1024 * 1024,
      }),
    ).toBe('The file is larger than the 20 MiB this brain accepts, whichever way it is sent.');
    expect(
      messageOf({
        kind: 'refused',
        type: 'urn:openknowledge:error:rate-limited',
        capScope: 'member',
        retryAfterSeconds: 30,
      }),
    ).toBe('You have too many uploads open in this brain. Retry after 30 s.');
    expect(
      messageOf({
        kind: 'refused',
        type: 'urn:openknowledge:error:rate-limited',
        capScope: 'brain',
        retryAfterSeconds: 30,
      }),
    ).toBe('Too many uploads are open in this brain. Retry after 30 s.');
    expect(
      uploadToolError({
        kind: 'refused',
        type: 'urn:openknowledge:error:brain-busy',
        retryAfterSeconds: 1,
      }),
    ).toEqual({
      code: 'brain-busy',
      message: 'This brain is busy with other requests, so nothing was done. Retry after 1 s.',
      retryable: true,
    });
  });

  test.each([
    {
      concurrencyReason: 'create_in_flight',
      says: 'An earlier call is still creating this upload, so this one did not start another.',
    },
    {
      concurrencyReason: 'part_busy',
      says: 'Another request was already sending the same part of this file, so nothing was saved from this one.',
    },
    {
      concurrencyReason: 'part_interrupted',
      says: 'Another request took over sending the same part of this file before this one finished, so nothing was saved from this one.',
    },
    {
      concurrencyReason: 'parts_reset',
      says: 'The bytes of this file are a different kind of file than its name says, so the upload started again as that kind.',
    },
    {
      concurrencyReason: 'brain_busy',
      says: 'This brain was too busy to record part of this file, so that part was not saved.',
    },
  ] as const)(
    'a concurrent operation names what it ran into: $concurrencyReason',
    ({ concurrencyReason, says }) => {
      expect(
        uploadToolError({
          kind: 'refused',
          type: 'urn:openknowledge:error:concurrent-operation',
          concurrencyReason,
          retryAfterSeconds: 1,
        }),
      ).toEqual({
        code: 'concurrent-operation',
        message: `${says} Retry after 1 s.`,
        retryable: true,
      });
    },
  );

  test.each([undefined, 'document_import_in_flight'] as const)(
    'a concurrent operation without a reason this door reaches keeps the general message: %s',
    (concurrencyReason) => {
      expect(
        uploadToolError({
          kind: 'refused',
          type: 'urn:openknowledge:error:concurrent-operation',
          ...(concurrencyReason === undefined ? {} : { concurrencyReason }),
        }).message,
      ).toBe('The same upload is already running. Retry shortly.');
    },
  );

  test('a member cap held by agent uploads says how a slot frees, never when to retry', () => {
    expect(
      uploadToolError({
        kind: 'refused',
        type: 'urn:openknowledge:error:rate-limited',
        capScope: 'member',
        agentHolds: 1,
      }),
    ).toEqual({
      code: 'rate-limited',
      message:
        'You have too many uploads open in this brain, and one of them is an agent upload. Discard it with `op.kind: "delete"` if you no longer need it, or retry once it has gone 30 minutes with no part arriving, when it is discarded.',
      retryable: true,
    });
    expect(
      uploadToolError({
        kind: 'refused',
        type: 'urn:openknowledge:error:rate-limited',
        capScope: 'member',
        agentHolds: 5,
        retryAfterSeconds: 30,
      }).message,
    ).toBe(
      'You have too many uploads open in this brain, and 5 of them are agent uploads. Discard one you no longer need with `op.kind: "delete"`, or retry once one has gone 30 minutes with no part arriving, when it is discarded.',
    );
  });

  test('a brain storage quota refusal without figures still names the storage limit and never asks for a retry', () => {
    expect(
      uploadToolError({ kind: 'refused', type: 'urn:openknowledge:error:storage-quota-exceeded' }),
    ).toEqual({
      code: 'storage-quota-exceeded',
      message:
        'The file would take this brain past its storage limit, so it was not saved. Deleted files keep counting while they are in the trash, so deleting files makes no room at once.',
      retryable: false,
    });
    expect(
      uploadToolError({
        kind: 'refused',
        type: 'urn:openknowledge:error:storage-quota-exceeded',
        limitBytes: 10_000,
      }).message,
    ).toBe(
      'The file would take this brain past its storage limit, so it was not saved. Deleted files keep counting while they are in the trash, so deleting files makes no room at once.',
    );
  });
});

describe('the doors without a route answer on the host', () => {
  test('a file path is never read here: the call is refused, names the running app, its command and the other doors, and runs nothing', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
    onTestFinished(() => vi.unstubAllEnvs());
    const calls: string[] = [];
    const record = (name: string) => async (): Promise<never> => {
      calls.push(name);
      throw new Error('not called');
    };
    const uploads: BrainUploadTools = {
      upload: record('upload'),
      importDocument: record('importDocument'),
      ops: () => ({ request: record('request') }),
    };
    for (const args of [
      { path: '/Users/me/Downloads/diagram.png' },
      { path: '/Users/me/Downloads/diagram.png', folder: 'images' },
    ]) {
      const answer = await callUpload(uploads, args);
      expect(answer).toEqual({
        error: { code: 'local-path-unavailable', message: expect.any(String), retryable: false },
      });
      const { message } = (answer as { error: { message: string } }).error;
      expect(message).toContain('on a computer where OpenKnowledge Beta is signed in reads it');
      expect(message).toContain('`openknowledge-beta upload FILE --brain SCOPE/NAME`');
      expect(message).toContain('op.kind: "create"');
      expect(message).toContain('op.kind: "request"');
      expect(message).not.toContain('/Users/me/Downloads');
    }
    expect(calls).toEqual([]);
  });

  test('a file path from claude.ai is refused naming the doors its sandbox can use, and runs nothing', async () => {
    const calls: string[] = [];
    const record = (name: string) => async (): Promise<never> => {
      calls.push(name);
      throw new Error('not called');
    };
    const uploads: BrainUploadTools = {
      upload: record('upload'),
      importDocument: record('importDocument'),
      ops: () => ({ request: record('request') }),
    };
    const answer = await callUpload(
      uploads,
      { path: '/mnt/user-data/uploads/diagram.png' },
      { clientName: 'Anthropic/ClaudeAI' },
    );
    expect(answer).toEqual({
      error: { code: 'local-path-unavailable', message: expect.any(String), retryable: false },
    });
    const { message } = (answer as { error: { message: string } }).error;
    expect(message).toContain('its sandbox cannot reach OpenKnowledge');
    expect(message.indexOf('`op.kind: "request"`')).toBeLessThan(
      message.indexOf('`content`, practical'),
    );
    expect(message).not.toContain('`op.kind: "create"`');
    expect(message).not.toContain('openknowledge-cloud upload');
    expect(message).not.toContain('/mnt/user-data');
    expect(calls).toEqual([]);
  });

  test('a host that runs only inline uploads refuses an op and runs nothing', async () => {
    const { uploads, calls } = recordingUploads(UPLOADED);
    for (const op of [
      { kind: 'request' },
      { kind: 'create', target: { kind: 'new', name: 'a.png' }, size: 1, sha256: 'ab'.repeat(32) },
    ])
      expect(await callUpload(uploads, { op })).toEqual({
        error: expect.objectContaining({ code: 'not-implemented' }),
      });
    expect(calls).toEqual([]);
  });

  test('request returns the page link and its request id', async () => {
    const pages: unknown[] = [];
    const uploads: BrainUploadTools = {
      ...recordingUploads(UPLOADED).uploads,
      ops: () => ({
        request: async (page) => {
          pages.push(page);
          return {
            kind: 'ok',
            value: { requestId: 'request-1', pageUrl: 'https://cloud.test/#upload-request=1' },
          };
        },
      }),
    };
    expect(await callUpload(uploads, { op: { kind: 'request', name: 'deck.pdf' } })).toEqual({
      requestId: 'request-1',
      pageUrl: 'https://cloud.test/#upload-request=1',
      uploadStatus: 'pending',
    });
    expect(pages).toEqual([{ name: 'deck.pdf' }]);
  });

  test('inline fields beside an op are refused before anything runs', async () => {
    const { uploads, calls } = recordingUploads(UPLOADED);
    expect(await callUpload(uploads, { content: 'aGk=', op: { kind: 'request' } })).toMatchObject({
      error: { code: 'invalid-request' },
    });
    expect(calls).toEqual([]);
  });

  test('file fields beside a create op are refused with where its target takes them, and nothing runs', async () => {
    const { uploads, calls } = recordingUploads(UPLOADED);
    const result = await callUpload(uploads, {
      parentDocumentPath: 'notes/plan.md',
      replaceAssetId: 'ast_0',
      op: {
        kind: 'create',
        target: { kind: 'new', name: 'a.png' },
        size: 1,
        sha256: 'ab'.repeat(32),
      },
    });
    expect(result).toMatchObject({ error: { code: 'invalid-request' } });
    const { message } = result.error as { message: string };
    expect(message).toContain('`op.target`');
    expect(message).toContain('`parentDocumentPath`');
    expect(message).toContain('`assetId`');
    expect(message).not.toContain('pass the file fields inside `op`');
    expect(calls).toEqual([]);
  });

  test('file fields beside a request op are told to go inside the op, not a create target', async () => {
    const pages: unknown[] = [];
    const { uploads: inlineOnly, calls } = recordingUploads(UPLOADED);
    const uploads: ProjectUploadTools = {
      ...inlineOnly,
      ops: () => ({
        request: async (page) => {
          pages.push(page);
          return { kind: 'ok', value: { requestId: 'request-1', pageUrl: 'https://cloud.test/' } };
        },
      }),
    };
    const result = await callUpload(uploads, { name: 'deck.pdf', op: { kind: 'request' } });
    expect(result).toMatchObject({ error: { code: 'invalid-request' } });
    const { message } = result.error as { message: string };
    expect(message).toContain('With `op.kind: "request"`, pass `name` and `folder` inside `op`');
    expect(message).not.toContain('`op.target`');
    expect(calls).toEqual([]);
    expect(pages).toEqual([]);
  });

  test('file fields beside an op that takes no file only say they belong to the inline upload', async () => {
    const { uploads, calls } = recordingUploads(UPLOADED);
    const result = await callUpload(uploads, {
      name: 'deck.pdf',
      op: { kind: 'list' },
    });
    expect(result).toMatchObject({ error: { code: 'invalid-request' } });
    const { message } = result.error as { message: string };
    expect(message).toContain('`name` belongs to the inline upload without `op`.');
    expect(message).not.toContain('`op.target`');
    expect(message).not.toContain('inside `op`');
    expect(calls).toEqual([]);
  });

  test('a summary beside the request op is refused by name with advice to omit it, and nothing runs', async () => {
    const pages: unknown[] = [];
    const { uploads: inlineOnly, calls, imports } = recordingUploads(UPLOADED);
    const uploads: BrainUploadTools = {
      ...inlineOnly,
      ops: () => ({
        request: async (page) => {
          pages.push(page);
          return { kind: 'ok', value: { requestId: 'request-1', pageUrl: 'https://cloud.test/' } };
        },
      }),
    };
    const result = await callUpload(uploads, {
      summary: 'Add onboarding notes',
      op: { kind: 'request' },
    });
    expect(result).toMatchObject({ error: { code: 'invalid-request' } });
    const { message } = result.error as { message: string };
    expect(message).toContain('`summary`');
    expect(message).toContain('without `summary`');
    expect(message).not.toContain('`op.kind: "complete"`');
    expect(calls).toEqual([]);
    expect(imports).toEqual([]);
    expect(pages).toEqual([]);
  });

  test('a summary beside the request op on a host without request pages points to the inline upload', async () => {
    const { uploads, calls, imports } = recordingUploads(UPLOADED);
    const result = await callUpload(uploads, {
      summary: 'Add onboarding notes',
      op: { kind: 'request' },
    });
    expect(result).toMatchObject({ error: { code: 'invalid-request' } });
    const { message } = result.error as { message: string };
    expect(message).toContain('`request` is not available on this connection');
    expect(message).toContain('inline without `op`, with `summary` beside it');
    expect(message).not.toContain('without `summary`');
    expect(calls).toEqual([]);
    expect(imports).toEqual([]);
  });
});

describe('an upload names the calling agent and its session, as exec does', () => {
  const bytes = new TextEncoder().encode('%PDF-1.7\n');
  const args = {
    name: 'brief.pdf',
    content: base64(bytes),
    size: bytes.byteLength,
    sha256: sha256(bytes),
  };

  test('the agent, its connection and the member it acts for reach the upload', async () => {
    const { uploads, attributions } = recordingUploads(UPLOADED);
    const caller = brainCaller('principal-upload-test', {
      [MCP_SESSION_NAME_HEADER]: 'claude-code',
      [MCP_SESSION_ID_HEADER]: 'connection-1',
    });
    expect(await callUpload(uploads, args, { caller })).toMatchObject({
      asset: { path: DIAGRAM_ASSET.path },
    });
    expect(attributions).toEqual([
      {
        actor: 'agent-claude-code',
        session: 'mcp-connection-1',
        onBehalfOf: 'principal-upload-test',
      },
    ]);
  });

  test("with no agent name sent, the MCP client's own name names the agent", async () => {
    const { uploads, attributions } = recordingUploads(UPLOADED);
    const caller = brainCaller('principal-upload-test', {
      [MCP_SESSION_ID_HEADER]: 'connection-2',
    });
    await callUpload(uploads, args, { caller, clientName: 'claude-code' });
    expect(attributions).toEqual([
      {
        actor: 'agent-claude-code',
        session: 'mcp-connection-2',
        onBehalfOf: 'principal-upload-test',
      },
    ]);
  });
});

describe('a host explains a refusal in its own terms', () => {
  test('a refusal message replaces the problem type text', () => {
    const notReady = uploadToolError({
      kind: 'refused',
      type: 'urn:openknowledge:error:asset-not-ready',
      message: 'The file was saved at `media/a.png`. Repeat the same call to get its `assetId`.',
    });
    expect(notReady).toMatchObject({
      code: 'asset-not-ready',
      message: 'The file was saved at `media/a.png`. Repeat the same call to get its `assetId`.',
    });
  });

  test('an upload profile replaces the cloud large-file and file-type texts', () => {
    const profile = {
      largeFileDoor: 'Copy it into the brain folder.',
      unsupportedType: 'Copy a file of this type into the brain folder.',
    };
    expect(
      uploadToolError({ kind: 'refused', type: 'urn:openknowledge:error:file-too-large' }, profile)
        .message,
    ).toBe('The file is larger than this brain accepts. Copy it into the brain folder.');
    expect(
      uploadToolError({ kind: 'refused', type: 'urn:openknowledge:error:file-too-large' }).message,
    ).toBe('The file is larger than this brain accepts, whichever way it is sent.');
    expect(
      uploadToolError(
        { kind: 'refused', type: 'urn:openknowledge:error:unsupported-asset-type' },
        profile,
      ).message,
    ).toBe('Copy a file of this type into the brain folder.');
  });
});

describe('a folder-host profile governs the refusals its agent can reach', () => {
  test('an oversize inline upload points at the folder path, not the Cloud CLI', async () => {
    const profile = {
      largeFileDoor: 'Copy it into the brain folder.',
      unsupportedType: 'Copy a file of this type into the brain folder.',
    };
    const bytes = new Uint8Array(8);
    const result = await callUpload(
      { profile, upload: async () => UPLOADED },
      {
        name: 'big.png',
        content: base64(bytes),
        size: 5 * MIB,
        sha256: sha256(bytes),
      },
    );
    expect(result.error).toMatchObject({
      code: 'payload-too-large',
      retryable: false,
    });
    expect(JSON.stringify(result)).toContain('Copy it into the brain folder.');
    expect(JSON.stringify(result)).not.toContain('upload FILE');
  });
});
