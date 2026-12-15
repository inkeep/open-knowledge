import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { expect, test } from 'vitest';
import type { ExecCallDeps } from '../../../bash/exec-call.ts';
import type { HistoryStore } from '../../../storage/providers.ts';
import { createBrainMcpFetch } from '../server.ts';
import { brainCaller } from '../shared/caller.ts';
import type { BrainDocumentImportInput, BrainUploadInput, BrainUploadTools } from './upload.ts';
import { uploadedAsset, uploadedDocument } from './uploaded-asset.test-helper.ts';

const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

const EMPTY_PAGE = uploadedDocument({
  id: generateResourceId('document'),
  path: 'notes/empty.md',
  size: 0,
});

const EMPTY_TEXT = uploadedDocument({
  id: generateResourceId('document'),
  path: 'notes/empty.txt',
  documentType: 'text',
  size: 0,
});

const IMPORTED = new Map([EMPTY_PAGE, EMPTY_TEXT].map((document) => [document.path, document]));

function recordingUploads(): {
  uploads: BrainUploadTools;
  calls: BrainUploadInput[];
  imports: BrainDocumentImportInput[];
} {
  const calls: BrainUploadInput[] = [];
  const imports: BrainDocumentImportInput[] = [];
  return {
    calls,
    imports,
    uploads: {
      importDocument: async (_attribution, input) => {
        imports.push(input);
        const document = IMPORTED.get(`${input.folder}/${input.name}`);
        if (document === undefined) throw new Error(`no page is imported at ${input.name}`);
        return { kind: 'page', document, deduped: false };
      },
      upload: async (_attribution, input) => {
        calls.push(input);
        return {
          kind: 'uploaded',
          asset: uploadedAsset({ id: 'asset-1', path: `notes/${input.request.name}` }),
          storedEtag: '"sha256-stored"',
          deduped: false,
        };
      },
    },
  };
}

async function callUpload(
  uploads: BrainUploadTools,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const body = {
    jsonrpc: '2.0',
    id: 'u1',
    method: 'tools/call',
    params: { name: 'upload', arguments: args },
  };
  const request = new Request('https://project-upload-test.invalid/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(body),
  });
  const response = await createBrainMcpFetch()(request, body, {
    exec: {} as ExecCallDeps,
    caller: brainCaller('principal-upload-test', {}),
    history: {} as HistoryStore,
    version: '0.0.0',
    uploads,
  });
  const text = await response.text();
  const json = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)) as {
    result: { structuredContent?: Record<string, unknown>; content: { text: string }[] };
  };
  if (json.result.structuredContent !== undefined) return json.result.structuredContent;
  const content = json.result.content[0]?.text ?? '{}';
  try {
    return JSON.parse(content) as Record<string, unknown>;
  } catch {
    return { text: content };
  }
}

const emptyArgs = (name: string) => ({
  name,
  content: '',
  size: 0,
  sha256: EMPTY_SHA256,
  folder: 'notes',
});

test('an empty .txt file goes to the document import, as an empty .md file does, and never to the upload lifecycle', async () => {
  const { uploads, calls, imports } = recordingUploads();

  const answers = [
    await callUpload(uploads, emptyArgs('empty.md')),
    await callUpload(uploads, emptyArgs('empty.txt')),
  ];

  expect(answers).toEqual([
    { kind: 'document', document: EMPTY_PAGE, deduped: false },
    { kind: 'document', document: EMPTY_TEXT, deduped: false },
  ]);
  expect(imports.map((input) => ({ ...input, bytes: [...input.bytes] }))).toEqual([
    { name: 'empty.md', folder: 'notes', bytes: [] },
    { name: 'empty.txt', folder: 'notes', bytes: [] },
  ]);
  expect(calls).toEqual([]);
});

test('an empty file whose name is neither Markdown nor text reaches the upload lifecycle as an empty text file under its own name', async () => {
  const { uploads, calls, imports } = recordingUploads();

  expect(await callUpload(uploads, emptyArgs('empty.dat'))).toEqual({
    asset: uploadedAsset({ id: 'asset-1', path: 'notes/empty.dat' }),
    storedEtag: '"sha256-stored"',
    deduped: false,
  });
  expect(imports).toEqual([]);
  expect(calls.map((call) => ({ ...call, bytes: [...call.bytes] }))).toEqual([
    {
      request: {
        name: 'empty.dat',
        matchCollisionCandidates: true,
        size: 0,
        contentType: 'text/plain',
        sha256: EMPTY_SHA256,
        folder: 'notes',
      },
      bytes: [],
    },
  ]);
});
