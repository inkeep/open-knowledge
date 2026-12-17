import { createHash } from 'node:crypto';
import { STORAGE_LIMIT_REACHED_MESSAGES } from '@inkeep/openknowledge-core/cloud-constants';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import {
  UploadCreateRequestSchema,
  type UploadDigest,
  type UploadFetch,
  type UploadLimits,
} from '@inkeep/openknowledge-core/uploads';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { brainScopeFromPath, getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { i18n } from '@/lib/i18n';
import { clientOutdatedGuidance } from '@/lib/public-api-guidance';
import { toast } from '@/lib/toast';
import { assetItem, documentItem, uploadedAssetItem } from '@/test-utils/file-items.test-helper';
import type { CancelledImportJournal } from './cancelled-import-journal.ts';
import {
  assetBytes,
  completedUploadAnswer,
  createdUploadAnswer,
  createFields,
  existingAssetAnswer,
  existingDocumentAnswer,
  localUploadIds,
  TEST_UPLOADS,
  testAssetId,
  testUploadClient,
  testUploadId,
  uploadRefusal,
  uploadRoute,
} from './cloud-lifecycle.test-helper.ts';
import { brainMarkdownImporter, type CloudMarkdownImporter } from './cloud-markdown-import.ts';
import {
  __resetCloudUploadQueueForTests,
  type CloudUploadConnectivity,
  type CloudUploadHandle,
  type CloudUploadQueue,
  cloudUploadFailureCopy,
  createCloudUploadQueue,
  dismissUploadsStoppedOnLeave,
} from './cloud-upload-queue.ts';
import { cloudUploadRetryingPaths, cloudUploadWaitingPaths } from './cloud-upload-queue-state.ts';
import { type UploadFailureCopy, uploadFailureText } from './upload-refusal-copy.ts';

const LIMITS: UploadLimits = {
  maxSize: 64,
  singlePartMaxSize: 8,
  partSize: 8,
  maxConcurrentParts: 2,
};

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

function fileOf(name: string, size: number): File {
  return new File([assetBytes('jpeg', size)], name, { type: 'image/jpeg' });
}

interface Script {
  create?: (body: unknown, attempt: number) => Response | Promise<Response | undefined> | undefined;
  part?: (partNumber: number) => Response | Promise<Response | undefined> | undefined;
  complete?: (uploadId: string) => Response | Promise<Response | undefined> | undefined;
  end?: () => Response | undefined;
  path?: (name: string, uploadId: string) => string;
  storedPath?: (createdPath: string) => string;
  digestOverride?: string;
}

interface FakeCloud {
  readonly fetch: UploadFetch;
  readonly log: string[];
  readonly delivered: string[];
  readonly createKeys: (string | null)[];
  readonly createBodies: unknown[];
  readonly createControls: Record<string, unknown>[];
  readonly keepalive: boolean[];
  readonly ended: Set<string>;
  maxCreatesInFlight: number;
  unreachable: boolean;
}

const UPLOAD_GONE = 'urn:openknowledge:error:upload-not-found' as const;

const COMPLETED_NAME = 'clip.png';

const endings = (log: readonly string[]) =>
  log.filter((route) => route.endsWith('/end') || route.startsWith('DELETE '));

const OTHER_BRAIN_PATH = '/projects/87654321-4321-4321-8321-210987654321';

function idempotencyKeyOf(control: Record<string, unknown>): string | null {
  return typeof control.idempotencyKey === 'string' ? control.idempotencyKey : null;
}

function fakeCloud(script: Script = {}): FakeCloud {
  let uploads = 0;
  let createsInFlight = 0;
  let createAttempts = 0;
  const sizes = new Map<string, number>();
  const paths = new Map<string, string>();
  const received = new Map<string, Map<number, Uint8Array>>();
  const byKey = new Map<string, Record<string, unknown>>();
  const cloud: FakeCloud = {
    log: [],
    delivered: [],
    createKeys: [],
    createBodies: [],
    createControls: [],
    keepalive: [],
    ended: new Set(),
    maxCreatesInFlight: 0,
    unreachable: false,
    fetch: async (input, init) => {
      const url = new URL(localUploadIds(input), 'https://project.test');
      const route = localUploadIds(uploadRoute(input, init));
      cloud.log.push(route);
      const creating = init.method === 'POST' && url.pathname === TEST_UPLOADS;
      if (creating) cloud.createKeys.push(idempotencyKeyOf(createFields(init).control));
      if (cloud.unreachable) throw new TypeError('Failed to fetch');
      cloud.delivered.push(route);
      if (creating) {
        createAttempts++;
        const { request: body, control } = createFields(init);
        cloud.createBodies.push(body);
        cloud.createControls.push(control);
        const request = UploadCreateRequestSchema.parse(body);
        const key = idempotencyKeyOf(control);
        const replayed = key === null ? undefined : byKey.get(key);
        if (replayed !== undefined) return Response.json(replayed, { status: 201 });
        createsInFlight++;
        cloud.maxCreatesInFlight = Math.max(cloud.maxCreatesInFlight, createsInFlight);
        try {
          const scripted = await script.create?.(body, createAttempts);
          if (scripted) return scripted;
        } finally {
          createsInFlight--;
        }
        uploads++;
        const uploadId = `u${uploads}`;
        const { size } = request;
        const name = request.target.kind === 'replace' ? COMPLETED_NAME : request.target.name;
        const path = script.path?.(name, uploadId) ?? `docs/${name}`;
        sizes.set(uploadId, size);
        paths.set(uploadId, path);
        received.set(uploadId, new Map());
        const parts = size > LIMITS.singlePartMaxSize;
        const partSize = parts ? LIMITS.partSize : size;
        const created = {
          ...createdUploadAnswer(testUploadId(uploadId), {
            path,
            name,
            size,
          }),
          mode: parts ? 'parts' : 'single',
          partSize,
          partCount: Math.ceil(size / partSize),
          maxConcurrentParts: LIMITS.maxConcurrentParts,
        };
        if (key !== null) byKey.set(key, created);
        return Response.json(created, { status: 201 });
      }
      const part = new RegExp(`^${TEST_UPLOADS}/(u\\d+)/parts/(\\d+)$`).exec(url.pathname);
      if (init.method === 'PUT' && part) {
        if (cloud.ended.has(part[1] ?? '')) return uploadRefusal(UPLOAD_GONE);
        const scripted = await script.part?.(Number(part[2]));
        if (scripted) return scripted;
        const bytes = new Uint8Array(init.body as Uint8Array);
        if (new Headers(init.headers).get('openknowledge-sha256') !== sha(bytes))
          return uploadRefusal('urn:openknowledge:error:content-mismatch');
        received.get(part[1] ?? '')?.set(Number(part[2]), bytes);
        return Response.json({ partNumber: Number(part[2]), size: bytes.byteLength });
      }
      const complete = new RegExp(`^${TEST_UPLOADS}/(u\\d+)/complete$`).exec(url.pathname);
      if (init.method === 'POST' && complete) {
        const uploadId = complete[1] ?? '';
        const scripted = await script.complete?.(uploadId);
        if (scripted) return scripted;
        const parts = [...(received.get(uploadId) ?? new Map()).entries()]
          .sort(([a], [b]) => a - b)
          .map(([, bytes]) => createHash('sha256').update(bytes).digest());
        const size = sizes.get(uploadId) ?? 0;
        const digest: UploadDigest =
          size > LIMITS.singlePartMaxSize
            ? {
                kind: 'sha256_parts',
                value:
                  script.digestOverride ??
                  createHash('sha256').update(Buffer.concat(parts)).digest('hex'),
                partSize: LIMITS.partSize,
              }
            : { kind: 'sha256', value: script.digestOverride ?? parts[0]?.toString('hex') ?? '' };
        const created = paths.get(uploadId) ?? '';
        const path = script.storedPath?.(created) ?? created;
        return Response.json(
          completedUploadAnswer(testUploadId(uploadId), {
            path,
            name: path.split('/').pop() ?? path,
            size,
            digest,
            etag: `"etag-${uploadId}"`,
          }),
        );
      }
      const ended = new RegExp(`^${TEST_UPLOADS}/(u\\d+)/end$`).exec(url.pathname);
      if (init.method === 'POST' && ended) {
        cloud.keepalive.push(init.keepalive === true);
        const scripted = script.end?.();
        if (scripted) return scripted;
        return Response.json({ uploadId: ended[1], status: 'incomplete' });
      }
      const discarded = new RegExp(`^${TEST_UPLOADS}/(u\\d+)$`).exec(url.pathname);
      if (init.method === 'DELETE' && discarded) {
        cloud.keepalive.push(init.keepalive === true);
        const scripted = script.end?.();
        if (scripted) return scripted;
        return Response.json({ uploadId: discarded[1], status: 'uploading' });
      }
      return new Response('unexpected', { status: 500 });
    },
  };
  return cloud;
}

interface FakeConnectivity extends CloudUploadConnectivity {
  online: boolean;
  goOnline(): void;
  listeners(): number;
}

function fakeConnectivity(online = true): FakeConnectivity {
  const listeners = new Set<() => void>();
  const connectivity: FakeConnectivity = {
    online,
    isOnline: () => connectivity.online,
    onOnline: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    goOnline: () => {
      connectivity.online = true;
      for (const listener of listeners) listener();
    },
    listeners: () => listeners.size,
  };
  return connectivity;
}

function queueOver(
  cloud: FakeCloud,
  options: {
    maxActive?: number;
    limits?: UploadLimits;
    connectivity?: CloudUploadConnectivity;
    probeIntervalMs?: number;
    now?: () => number;
    latestListingRequest?: () => number;
    cancelledImports?: CancelledImportJournal;
    fetch?: FakeCloud['fetch'];
    sleep?: (ms: number) => Promise<void>;
    markdown?: CloudMarkdownImporter;
    importsMarkdown?: () => boolean;
  } = {},
): CloudUploadQueue {
  return createCloudUploadQueue({
    client: testUploadClient(options.fetch ?? cloud.fetch),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.latestListingRequest === undefined
      ? {}
      : { latestListingRequest: options.latestListingRequest }),
    ...(options.cancelledImports === undefined
      ? {}
      : { cancelledImports: options.cancelledImports }),
    limits: () => options.limits ?? LIMITS,
    sleep: options.sleep ?? (async () => undefined),
    connectivity: options.connectivity ?? fakeConnectivity(),
    probeIntervalMs: options.probeIntervalMs ?? 60_000,
    ...(options.maxActive === undefined ? {} : { maxActive: options.maxActive }),
    ...(options.markdown === undefined ? {} : { markdown: options.markdown }),
    ...(options.importsMarkdown === undefined ? {} : { importsMarkdown: options.importsMarkdown }),
  });
}

function recordingImporter(imported: string[]): CloudMarkdownImporter {
  return {
    attachmentFolderPath: async () => './',
    importDocument: async (path) => {
      imported.push(path);
      return {
        ok: true,
        status: 201,
        value: documentItem(path),
      };
    },
  };
}

async function until(
  label: string,
  read: () => boolean,
  timeoutMs = 2_000,
  stop?: AbortSignal,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!read()) {
    if (stop?.aborted) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

function phaseOf(queue: CloudUploadQueue, id: string): string | undefined {
  return queue.jobs().get(id)?.phase.kind;
}

function phaseTrail(queue: CloudUploadQueue): string[] {
  const trail: string[] = [];
  queue.subscribe(() => {
    for (const job of queue.jobs().values()) {
      const entry = `${job.name}:${job.phase.kind}`;
      if (trail.at(-1) !== entry && !trail.includes(entry)) trail.push(entry);
    }
  });
  return trail;
}

describe('an upload the cloud refuses because the workspace is out of storage', () => {
  function outOfStorage(message: string) {
    const { status, headers, body } = publicApiErrorEnvelope('STORAGE_LIMIT_REACHED', message);
    return new Response(body, { status, headers });
  }

  test('an unfamiliar completion reports a saved file without ending or retrying the upload', async () => {
    const cloud = fakeCloud({
      complete: (id) =>
        Response.json({
          ...completedUploadAnswer(testUploadId(id), {
            path: 'docs/photo.jpg',
            name: 'photo.jpg',
            size: 8,
            digest: { kind: 'sha256', value: 'a'.repeat(64) },
            etag: '"etag"',
          }),
          result: { kind: 'archive' },
        }),
    });
    const result = await queueOver(cloud).enqueue(fileOf('photo.jpg', 8), {
      parentDocName: 'docs/a.md',
    }).settled;
    expect(result).toMatchObject({
      copy: { title: 'The file was saved. Check the brain before uploading again.' },
    });
    expect(cloud.log).toEqual([
      `POST ${TEST_UPLOADS}`,
      `PUT ${TEST_UPLOADS}/u1/parts/1`,
      `POST ${TEST_UPLOADS}/u1/complete`,
    ]);
  });

  test('an asset upload fails with copy for the out-of-storage dialog that names assets, without a retry', async () => {
    const cloud = fakeCloud({
      create: () => outOfStorage(STORAGE_LIMIT_REACHED_MESSAGES.assetStorage),
    });

    const result = await queueOver(cloud).enqueue(fileOf('photo.jpg', 8), {
      parentDocName: 'docs/a.md',
    }).settled;

    expect(result).toMatchObject({
      kind: 'failed',
      copy: {
        title:
          'This workspace is out of storage for assets, so this asset was not uploaded. Delete assets or upgrade the plan.',
        outOfStorage: 'assetStorage',
      },
    });
    expect(cloud.log).toEqual([`POST ${TEST_UPLOADS}`]);
  });

  test('a Markdown file imported as a page fails with copy for the out-of-storage dialog that names documents', async () => {
    const importer = brainMarkdownImporter(async (observe, validation) => ({
      brainId: '0195ca00-0000-7000-8000-000000000004',
      api: createPublicApiClient({
        connection: { connectionType: 'cli' },
        validation,
        origin: 'https://cloud.example.test',
        basePath: '/projects/0195ca00-0000-7000-8000-000000000004',
        fetch: async () => {
          const answer = outOfStorage(STORAGE_LIMIT_REACHED_MESSAGES.documentStorage);
          observe(answer);
          return answer;
        },
      }),
    }));
    const cloud = fakeCloud();
    const queue = queueOver(cloud, {
      markdown: { ...importer, attachmentFolderPath: async () => './' },
    });

    const result = await queue.enqueue(new File(['# Notes\n'], 'notes.md'), {
      parentDocName: 'docs/a.md',
    }).settled;

    expect(result).toMatchObject({
      kind: 'failed',
      copy: {
        title:
          'This workspace is out of storage for documents, so no new document was added. Delete documents or upgrade the plan.',
        outOfStorage: 'documentStorage',
      },
    });
    expect(cloud.log).toEqual([]);
  });
});

describe('createCloudUploadQueue', () => {
  test('shows update guidance for an outdated-client refusal and sends its create only once', async () => {
    const cloud = fakeCloud({
      create: () =>
        Response.json(
          {
            code: 'CONFLICT',
            message: 'Update OpenKnowledge to restore Cloud actions.',
            data: { reason: 'client-outdated', minAppVersion: '1.2.0', appVersion: '1.1.0' },
          },
          { status: 409 },
        ),
    });
    const queue = queueOver(cloud);
    const result = await queue.enqueue(fileOf('photo.jpg', 8), { parentDocName: 'docs/a.md' })
      .settled;
    expect(result).toMatchObject({ kind: 'failed', copy: { title: clientOutdatedGuidance() } });
    expect(cloud.log).toEqual([`POST ${TEST_UPLOADS}`]);
  });

  test('sends the whole-file sha256 at create only for a file within the single-part ceiling', async () => {
    const cloud = fakeCloud();
    const queue = queueOver(cloud);
    const small = await queue.enqueue(fileOf('small.jpg', 8), { parentDocName: 'docs/a.md' })
      .settled;
    const large = await queue.enqueue(fileOf('large.jpg', 20), { parentDocName: 'docs/a.md' })
      .settled;
    expect(small).toEqual({
      kind: 'done',
      path: 'docs/small.jpg',
      src: 'small.jpg',
      deduped: false,
    });
    expect(large.kind).toBe('done');
    expect(cloud.createBodies).toEqual([
      {
        target: { kind: 'new', name: 'small.jpg', parentDocumentPath: 'docs/a.md' },
        size: 8,
        contentType: 'image/jpeg',
        sha256: sha(assetBytes('jpeg', 8)),
        channel: 'web',
      },
      {
        target: { kind: 'new', name: 'large.jpg', parentDocumentPath: 'docs/a.md' },
        size: 20,
        contentType: 'image/jpeg',
        channel: 'web',
      },
    ]);
    expect(cloud.log.slice(0, 4)).toEqual([
      `POST ${TEST_UPLOADS}`,
      `PUT ${TEST_UPLOADS}/u1/parts/1`,
      `POST ${TEST_UPLOADS}/u1/complete`,
      `POST ${TEST_UPLOADS}`,
    ]);
    expect(cloud.log.slice(4, 7).sort()).toEqual([
      `PUT ${TEST_UPLOADS}/u2/parts/1`,
      `PUT ${TEST_UPLOADS}/u2/parts/2`,
      `PUT ${TEST_UPLOADS}/u2/parts/3`,
    ]);
    expect(cloud.log.slice(7)).toEqual([`POST ${TEST_UPLOADS}/u2/complete`]);
    expect(cloud.createControls[0]?.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
  });

  test('a JPEG named like a PNG is created under its own name, declared as a JPEG', async () => {
    const cloud = fakeCloud();
    const links: string[] = [];
    const result = await queueOver(cloud).enqueue(
      fileOf('photo.png', 8),
      { parentDocName: 'docs/a.md' },
      { onLinkReady: (link) => links.push(link.path) },
    ).settled;
    expect(result.kind).toBe('done');
    expect(cloud.createBodies).toEqual([
      {
        target: { kind: 'new', name: 'photo.png', parentDocumentPath: 'docs/a.md' },
        size: 8,
        contentType: 'image/jpeg',
        sha256: sha(assetBytes('jpeg', 8)),
        channel: 'web',
      },
    ]);
    expect(links).toEqual(['docs/photo.png']);
  });

  test.each([
    { name: 'run.sh', body: '#!/bin/sh\necho hi\n' },
    { name: 'data.json', body: '{"a":1}\n' },
    { name: 'notes.txt', body: 'plain notes\n' },
    { name: 'Makefile', body: 'all:\n\techo hi\n' },
    { name: 'index.html', body: '<!doctype html><p>hi</p>\n' },
  ])(
    '$name is imported as a document instead of uploaded, as a Markdown file is',
    async ({ name, body }) => {
      const cloud = fakeCloud();
      const imported: string[] = [];
      const result = await queueOver(cloud, { markdown: recordingImporter(imported) }).enqueue(
        new File([body], name),
        { parentDocName: 'docs/a.md' },
      ).settled;
      expect(result).toMatchObject({ kind: 'done', path: `docs/${name}` });
      expect(imported).toEqual([`docs/${name}`]);
      expect(cloud.log).toEqual([]);
    },
  );

  test('a stored document import carries the server reason through the completed link', async () => {
    const cloud = fakeCloud();
    const links: unknown[] = [];
    const markdown: CloudMarkdownImporter = {
      attachmentFolderPath: async () => './',
      importDocument: async (path) => ({
        ok: true,
        status: 201,
        value: assetItem(path, { assetReason: 'page_collision' }),
      }),
    };
    const result = await queueOver(cloud, { markdown }).enqueue(
      new File(['export {}\n'], 'app.ts'),
      { parentDocName: 'docs/a.md' },
      { onLinkReady: (link) => links.push(link) },
    ).settled;

    expect(result).toEqual({
      kind: 'done',
      path: 'docs/app.ts',
      src: 'docs/app.ts',
      storedFileReason: 'page_collision',
      deduped: false,
    });
    expect(links).toEqual([
      {
        path: 'docs/app.ts',
        src: 'docs/app.ts',
        storedFileReason: 'page_collision',
        deduped: false,
      },
    ]);
    expect(cloud.log).toEqual([]);
  });

  test('a stored document import whose reason this version does not know completes without a reason', async () => {
    const cloud = fakeCloud();
    const links: unknown[] = [];
    const markdown: CloudMarkdownImporter = {
      attachmentFolderPath: async () => './',
      importDocument: async (path) => ({
        ok: true,
        status: 201,
        value: assetItem(path, { assetReason: 'quarantined' }),
      }),
    };
    const result = await queueOver(cloud, { markdown }).enqueue(
      new File(['export {}\n'], 'app.ts'),
      { parentDocName: 'docs/a.md' },
      { onLinkReady: (link) => links.push(link) },
    ).settled;

    expect(result).toEqual({
      kind: 'done',
      path: 'docs/app.ts',
      src: 'docs/app.ts',
      deduped: false,
    });
    expect(links).toEqual([{ path: 'docs/app.ts', src: 'docs/app.ts', deduped: false }]);
  });

  test.each([
    { name: 'notes.png', body: 'just some notes', contentType: 'text/plain' },
    {
      name: 'tool.exe',
      body: 'MZ\u0090\u0000\u0003\u0000',
      contentType: 'application/octet-stream',
    },
  ])(
    '$name is created under its own name, declared by its bytes as $contentType',
    async ({ name, body, contentType }) => {
      const cloud = fakeCloud();
      const bytes = new TextEncoder().encode(body);
      const result = await queueOver(cloud).enqueue(new File([bytes], name), {
        parentDocName: 'docs/a.md',
      }).settled;
      expect(result.kind).toBe('done');
      expect(cloud.createBodies).toEqual([
        {
          target: { kind: 'new', name, parentDocumentPath: 'docs/a.md' },
          size: bytes.byteLength,
          contentType,
          channel: 'web',
          ...(bytes.byteLength <= LIMITS.singlePartMaxSize ? { sha256: sha(bytes) } : {}),
        },
      ]);
    },
  );

  test('a create asks for paste naming only when its target says the file was pasted', async () => {
    const cloud = fakeCloud();
    const queue = queueOver(cloud);
    await queue.enqueue(fileOf('image.png', 4), {
      parentDocName: 'docs/a.md',
      intake: 'clipboard_paste',
    }).settled;
    await queue.enqueue(fileOf('image.png', 4), { parentDocName: 'docs/a.md' }).settled;
    expect(cloud.createBodies).toMatchObject([
      { target: { kind: 'new', name: 'image.png', naming: 'paste' } },
      { target: { kind: 'new', name: 'image.png' } },
    ]);
    expect(cloud.createBodies[1]).not.toHaveProperty('target.naming');
  });

  test('a Markdown file is imported as a page instead of uploaded, and the next file still uploads', async () => {
    const cloud = fakeCloud();
    const imported: string[] = [];
    const queue = queueOver(cloud, { markdown: recordingImporter(imported) });
    const page = await queue.enqueue(new File(['# Notes\n'], 'notes.md'), {
      parentDocName: 'docs/a.md',
    }).settled;
    expect(page).toEqual({
      kind: 'done',
      path: 'docs/notes.md',
      src: 'docs/notes.md',
      docName: 'docs/notes.md',
      deduped: false,
    });
    expect(imported).toEqual(['docs/notes.md']);
    expect(cloud.log).toEqual([]);

    const accepted = await queue.enqueue(fileOf('photo.jpg', 4), { parentDocName: 'docs/a.md' })
      .settled;
    expect(accepted.kind).toBe('done');
    expect(cloud.log).toEqual([
      `POST ${TEST_UPLOADS}`,
      `PUT ${TEST_UPLOADS}/u1/parts/1`,
      `POST ${TEST_UPLOADS}/u1/complete`,
    ]);
  });

  test('a Markdown file larger than one import takes is sent to the upload API as a file', async () => {
    const cloud = fakeCloud({
      create: () => uploadRefusal('urn:openknowledge:error:file-too-large'),
    });
    const imported: string[] = [];
    const queue = queueOver(cloud, {
      markdown: recordingImporter(imported),
      limits: { ...LIMITS, maxSize: 8 * 1024 * 1024 },
    });
    await queue.enqueue(new File([new Uint8Array(4 * 1024 * 1024 + 1)], 'big.md'), {
      parentDocName: 'docs/a.md',
    }).settled;
    expect(imported).toEqual([]);
    expect(cloud.createBodies).toMatchObject([{ target: { name: 'big.md' } }]);
  });

  test('refuses a file over the advertised maximum before any create, with copy naming the limit', async () => {
    const cloud = fakeCloud();
    const result = await queueOver(cloud).enqueue(fileOf('huge.jpg', 65), {
      parentDocName: 'docs/a.md',
    }).settled;
    expect(result).toEqual({
      kind: 'failed',
      failure: { kind: 'too-large', maxSize: 64 },
      copy: {
        title: 'huge.jpg is larger than the 64 B upload limit.',
        noticeTitle: expect.any(Object),
        description: 'Choose a smaller file, or make this one smaller and add it again.',
      },
    });
    expect(cloud.log).toEqual([]);
  });

  test.each([
    ['unreadable', { kind: 'unreadable' } as const],
    ['damaged', { kind: 'digest-mismatch' } as const],
    [
      'network',
      { kind: 'refused', failure: { kind: 'network', error: new TypeError('offline') } } as const,
    ],
    ['older cloud', { kind: 'refused', failure: { kind: 'unserved' } } as const],
  ])('the %s copy shows a name with a bidi override escaped', (_kind, failure) => {
    const rlo = String.fromCodePoint(0x202e);
    const shown = `${String.fromCharCode(92)}u202e`;
    const text = uploadFailureText(cloudUploadFailureCopy(failure, `shot${rlo}gnp.exe`));
    expect(text).toContain(`shot${shown}gnp.exe`);
    expect(text).not.toContain(rlo);
  });

  test('names the advertised maximum in the reader language', () => {
    const previous = i18n.locale;
    i18n.load('fr', {});
    i18n.activate('fr');
    try {
      expect(
        cloudUploadFailureCopy({ kind: 'too-large', maxSize: 2.5 * 1024 * 1024 }, 'huge.jpg').title,
      ).toBe('huge.jpg is larger than the 2,5 MiB upload limit.');
    } finally {
      i18n.activate(previous);
    }
  });

  test('an old server that advertises no limits gets the create and answers for itself', async () => {
    const cloud = fakeCloud({
      create: () => uploadRefusal('urn:openknowledge:error:file-too-large'),
    });
    const queue = createCloudUploadQueue({
      client: testUploadClient(cloud.fetch),
      sleep: async () => undefined,
    });
    const result = await queue.enqueue(fileOf('huge.jpg', 65), { parentDocName: 'docs/a.md' })
      .settled;
    expect(result).toMatchObject({
      kind: 'failed',
      copy: {
        title: 'huge.jpg is too large to upload.',
        description: 'Choose a smaller file, or make this one smaller and add it again.',
      },
    });
    expect(cloud.log).toEqual([`POST ${TEST_UPLOADS}`]);
  });

  test('a server refusal for size that names no cap quotes the cap the server advertised', async () => {
    const cloud = fakeCloud({
      create: () => uploadRefusal('urn:openknowledge:error:file-too-large'),
    });
    const result = await queueOver(cloud).enqueue(fileOf('small.jpg', 10), {
      parentDocName: 'docs/a.md',
    }).settled;
    expect(result).toMatchObject({
      kind: 'failed',
      copy: {
        title: 'small.jpg is larger than the 64 B upload limit.',
        description: 'Choose a smaller file, or make this one smaller and add it again.',
      },
    });
  });

  test('extra files wait for a free slot instead of failing', async () => {
    const gate = Promise.withResolvers<void>();
    const createsStarted = Promise.withResolvers<void>();
    const cloud = fakeCloud({
      create: async (_body, attempt) => {
        if (attempt === 2) createsStarted.resolve();
        return gate.promise.then(() => undefined);
      },
    });
    const queue = queueOver(cloud, { maxActive: 2 });
    const handles = ['a', 'b', 'c', 'd', 'e'].map((name) =>
      queue.enqueue(fileOf(`${name}.jpg`, 4), { parentDocName: 'docs/a.md' }),
    );
    await createsStarted.promise;
    expect([...queue.jobs().values()].map((job) => job.phase.kind)).toEqual([
      'creating',
      'creating',
      'queued',
      'queued',
      'queued',
    ]);
    gate.resolve();
    const results = await Promise.all(handles.map((handle) => handle.settled));
    expect(results.map((result) => result.kind)).toEqual(['done', 'done', 'done', 'done', 'done']);
    expect(cloud.maxCreatesInFlight).toBe(2);
  });

  test('with no limit given, five uploads run at once and the sixth starts when one finishes', async () => {
    const names = ['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg', 'e.jpg', 'f.jpg'];
    const gates = new Map(names.map((name) => [name, Promise.withResolvers<void>()]));
    let createsReceived = 0;
    let phasesAtSixthCreate: string[] | undefined;
    const cloud = fakeCloud({
      create: async (body) => {
        const { target } = UploadCreateRequestSchema.parse(body);
        const name = target.kind === 'new' ? target.name : undefined;
        createsReceived++;
        if (name === 'f.jpg') {
          phasesAtSixthCreate = [...queue.jobs().values()].map((job) => job.phase.kind);
        }
        await gates.get(name)?.promise;
        return undefined;
      },
    });
    const queue = queueOver(cloud);
    const handles = names.map((name) =>
      queue.enqueue(fileOf(name, 4), { parentDocName: 'docs/a.md' }),
    );
    const creating = () =>
      [...queue.jobs().values()].filter((job) => job.phase.kind === 'creating').length;
    await vi.waitFor(() => expect(createsReceived).toBe(creating()));

    expect([...queue.jobs().values()].map((job) => job.phase.kind)).toEqual([
      'creating',
      'creating',
      'creating',
      'creating',
      'creating',
      'queued',
    ]);

    gates.get('a.jpg')?.resolve();
    expect((await handles[0]?.settled)?.kind).toBe('done');
    await vi.waitFor(() => expect(createsReceived).toBe(6));
    expect(phasesAtSixthCreate).toEqual([
      'done',
      'creating',
      'creating',
      'creating',
      'creating',
      'creating',
    ]);

    for (const gate of gates.values()) gate.resolve();
    const results = await Promise.all(handles.map((handle) => handle.settled));
    expect(results.map((result) => result.kind)).toEqual(Array(6).fill('done'));
    expect(cloud.maxCreatesInFlight).toBe(5);
  });

  test('a create refused by the open-upload cap waits for Retry-After and then uploads', async () => {
    const cloud = fakeCloud({
      create: (_body, attempt) =>
        attempt <= 6
          ? uploadRefusal('urn:openknowledge:error:rate-limited', {
              retryAfterSeconds: 0,
            })
          : undefined,
    });
    const queue = queueOver(cloud);
    const trail = phaseTrail(queue);
    const result = await queue.enqueue(fileOf('wait.jpg', 4), { parentDocName: 'docs/a.md' })
      .settled;
    expect(result.kind).toBe('done');
    expect(cloud.log.filter((route) => route === `POST ${TEST_UPLOADS}`)).toHaveLength(7);
    expect(trail).toEqual([
      'wait.jpg:queued',
      'wait.jpg:creating',
      'wait.jpg:uploading',
      'wait.jpg:completing',
      'wait.jpg:done',
    ]);
  });

  test('a part the cloud refuses for want of a free slot, again and again, waits for Retry-After and lands without ending the upload', async () => {
    let refusals = 0;
    const cloud = fakeCloud({
      part: () =>
        ++refusals <= 12
          ? uploadRefusal('urn:openknowledge:error:rate-limited', { retryAfterSeconds: 1 })
          : undefined,
    });
    const result = await queueOver(cloud).enqueue(fileOf('busy.jpg', 4), {
      parentDocName: 'docs/a.md',
    }).settled;
    expect(result).toMatchObject({ kind: 'done', deduped: false });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(cloud.log.filter((route) => route === `PUT ${TEST_UPLOADS}/u1/parts/1`)).toHaveLength(
      13,
    );
    expect(endings(cloud.log)).toEqual([]);
  });

  test('two parts refused together for want of a free slot keep the row retrying until the last of their waits ends', async () => {
    let refusals = 0;
    const cloud = fakeCloud({
      part: () =>
        ++refusals <= 2
          ? uploadRefusal('urn:openknowledge:error:rate-limited', { retryAfterSeconds: 1 })
          : undefined,
    });
    const waits: PromiseWithResolvers<void>[] = [];
    const queue = queueOver(cloud, {
      sleep: () => {
        const wait = Promise.withResolvers<void>();
        waits.push(wait);
        return wait.promise;
      },
    });
    const handle = queue.enqueue(fileOf('busy.jpg', 20), { parentDocName: 'docs/a.md' });
    await until('both parts wait', () => waits.length === 2);
    expect([...cloudUploadRetryingPaths(queue.jobs())]).toEqual(['docs/busy.jpg']);

    const partsSent = () => cloud.log.filter((route) => route.startsWith('PUT')).length;
    waits[0]?.resolve();
    await until('the first waiting part is sent again', () => partsSent() >= 3);
    expect([...cloudUploadRetryingPaths(queue.jobs())]).toEqual(['docs/busy.jpg']);

    waits[1]?.resolve();
    expect(await handle.settled).toMatchObject({ kind: 'done' });
    expect([...cloudUploadRetryingPaths(queue.jobs())]).toEqual([]);
  });

  test('a part the cloud refuses for want of a free slot for longer than the wait budget ends the upload, saying the cloud stayed busy', async () => {
    const cloud = fakeCloud({
      part: () => uploadRefusal('urn:openknowledge:error:rate-limited', { retryAfterSeconds: 1 }),
    });
    const result = await queueOver(cloud).enqueue(fileOf('busy.jpg', 4), {
      parentDocName: 'docs/a.md',
    }).settled;
    expect(result).toEqual({
      kind: 'failed',
      failure: {
        kind: 'stayed-busy',
        failure: expect.objectContaining({
          kind: 'problem',
          status: 429,
          problem: expect.objectContaining({ type: 'urn:openknowledge:error:rate-limited' }),
        }),
      },
      copy: {
        title: 'The cloud is busy with other uploads, so busy.jpg was not uploaded.',
        noticeTitle: expect.any(Object),
        description: 'Wait a moment, then add the file again.',
      },
    });
  });

  test('hands the link over after create and before the first part is sent', async () => {
    const order: string[] = [];
    const cloud = fakeCloud({
      part: (partNumber) => {
        order.push(`part ${partNumber}`);
        return undefined;
      },
    });
    const result = await queueOver(cloud).enqueue(
      fileOf('a.jpg', 4),
      { parentDocName: 'docs/a.md' },
      { onLinkReady: (link) => order.push(`link ${link.path} deduped=${String(link.deduped)}`) },
    ).settled;
    expect(result.kind).toBe('done');
    expect(order).toEqual(['link docs/a.jpg deduped=false', 'part 1']);
  });

  test('a create answering an existing file hands that file over and sends no bytes', async () => {
    const links: string[] = [];
    const cloud = fakeCloud({
      create: () =>
        Response.json(
          existingAssetAnswer(uploadedAssetItem('docs/same.jpg', { etag: '"sha256-x"' })),
          { status: 201 },
        ),
    });
    const result = await queueOver(cloud).enqueue(
      fileOf('same.jpg', 4),
      { parentDocName: 'docs/a.md' },
      { onLinkReady: (link) => links.push(`${link.path} deduped=${String(link.deduped)}`) },
    ).settled;
    expect(result).toEqual({ kind: 'done', path: 'docs/same.jpg', src: 'same.jpg', deduped: true });
    expect(links).toEqual(['docs/same.jpg deduped=true']);
    expect(cloud.log).toEqual([`POST ${TEST_UPLOADS}`]);
  });

  test('cancel removes the link first, then discards the upload', async () => {
    const stall = Promise.withResolvers<void>();
    const partStarted = Promise.withResolvers<void>();
    const order: string[] = [];
    const cloud = fakeCloud({
      part: async () => {
        partStarted.resolve();
        return stall.promise.then(() => undefined);
      },
    });
    const queue = queueOver(cloud);
    const handle = queue.enqueue(
      fileOf('a.jpg', 20),
      { parentDocName: 'docs/a.md' },
      {
        onLinkReady: () => order.push('link inserted'),
        onCancel: (link) =>
          order.push(
            `link removed ${link?.path ?? 'none'} after ${endings(cloud.log).length} ends`,
          ),
      },
    );
    await partStarted.promise;
    handle.cancel();
    stall.resolve();
    expect(await handle.settled).toEqual({ kind: 'cancelled' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    order.push(...endings(cloud.log));
    expect(order).toEqual([
      'link inserted',
      'link removed docs/a.jpg after 0 ends',
      `DELETE ${TEST_UPLOADS}/u1`,
    ]);
  });

  test('a cancel during create discards the upload the create made, without inserting a link', async () => {
    const gate = Promise.withResolvers<void>();
    const createStarted = Promise.withResolvers<void>();
    const links: string[] = [];
    const cloud = fakeCloud({
      create: async () => {
        createStarted.resolve();
        return gate.promise.then(() => undefined);
      },
    });
    const queue = queueOver(cloud);
    const handle = queue.enqueue(
      fileOf('a.jpg', 4),
      { parentDocName: 'docs/a.md' },
      { onLinkReady: (link) => links.push(link.path) },
    );
    await createStarted.promise;
    handle.cancel();
    gate.resolve();
    expect(await handle.settled).toEqual({ kind: 'cancelled' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(links).toEqual([]);
    expect(cloud.log).toEqual([`POST ${TEST_UPLOADS}`, `DELETE ${TEST_UPLOADS}/u1`]);
  });

  test('a job cancelled while its create is in flight still holds its slot until the create answers', async () => {
    const gate = Promise.withResolvers<void>();
    const createStarted = Promise.withResolvers<void>();
    const cloud = fakeCloud({
      create: async (_body, attempt) => {
        if (attempt !== 1) return undefined;
        createStarted.resolve();
        return gate.promise.then(() => undefined);
      },
    });
    const queue = queueOver(cloud, { maxActive: 1 });
    const first = queue.enqueue(fileOf('first.jpg', 4), { parentDocName: 'docs/a.md' });
    await createStarted.promise;
    first.cancel();
    const second = queue.enqueue(fileOf('second.jpg', 4), { parentDocName: 'docs/a.md' });

    expect(phaseOf(queue, second.id)).toBe('queued');
    expect(queue.hasPending()).toBe(true);

    gate.resolve();
    expect(await first.settled).toEqual({ kind: 'cancelled' });
    expect((await second.settled).kind).toBe('done');
    expect(cloud.maxCreatesInFlight).toBe(1);
    await until('the discard', () => cloud.log.includes(`DELETE ${TEST_UPLOADS}/u1`));
  });

  test.each<{
    readonly how: string;
    readonly stop: (started: {
      queue: CloudUploadQueue;
      handle: CloudUploadHandle;
      showLocalBrain: () => void;
    }) => void;
  }>([
    { how: 'its own cancel', stop: ({ handle }) => handle.cancel() },
    { how: 'a stop of every upload', stop: ({ queue }) => void queue.stopAll() },
    {
      how: 'a switch to a brain that imports no pages',
      stop: ({ queue, showLocalBrain }) => {
        showLocalBrain();
        queue.stopAll();
      },
    },
  ])(
    'a Markdown import cancelled while it is starting sends no import, by $how',
    async ({ stop }) => {
      const cloud = fakeCloud();
      const imported: string[] = [];
      const settingsRead = Promise.withResolvers<void>();
      const settingsAnswer = Promise.withResolvers<string>();
      const markdown: CloudMarkdownImporter = {
        attachmentFolderPath: () => {
          settingsRead.resolve();
          return settingsAnswer.promise;
        },
        importDocument: async (path, _bytes, signal) => {
          if (signal.aborted) throw new DOMException('The request was aborted', 'AbortError');
          imported.push(path);
          return {
            ok: true,
            status: 201,
            value: documentItem(path),
          };
        },
      };
      let cloudShown = true;
      const queue = queueOver(cloud, { markdown, importsMarkdown: () => cloudShown });
      const links: string[] = [];
      const handle = queue.enqueue(
        new File(['# Notes\n'], 'notes.md'),
        { parentDocName: 'docs/a.md' },
        { onLinkReady: (link) => links.push(link.path) },
      );
      await settingsRead.promise;

      stop({
        queue,
        handle,
        showLocalBrain: () => {
          cloudShown = false;
        },
      });
      expect(queue.hasPending()).toBe(false);
      settingsAnswer.resolve('./');

      expect(await handle.settled).toEqual({ kind: 'cancelled' });
      expect(imported).toEqual([]);
      expect(links).toEqual([]);
      expect(cloud.log).toEqual([]);
    },
  );

  describe('a Markdown import cancelled once its request has gone out', () => {
    type ImportAnswer = Awaited<ReturnType<CloudMarkdownImporter['importDocument']>>;

    function serverHeldImport(
      answers: (path: string, attempt: number) => ImportAnswer,
      { trashFails = false }: { readonly trashFails?: boolean } = {},
    ) {
      const imported: string[] = [];
      const trashed: string[] = [];
      const connecting = Promise.withResolvers<void>();
      const connected = Promise.withResolvers<void>();
      const received = Promise.withResolvers<void>();
      const answer = Promise.withResolvers<void>();
      const markdown: CloudMarkdownImporter = {
        attachmentFolderPath: async () => './',
        importDocument: async (path, _bytes, signal, request) => {
          connecting.resolve();
          await connected.promise;
          if (signal.aborted) throw new DOMException('The request was aborted', 'AbortError');
          request?.onSent?.({
            path,
            trashPage: async (createdPath) => {
              trashed.push(createdPath);
              if (trashFails) throw new Error('The trash refused the page.');
            },
          });
          imported.push(path);
          received.resolve();
          await answer.promise;
          return answers(path, imported.length);
        },
      };
      return {
        markdown,
        imported,
        trashed,
        connecting: connecting.promise,
        connect: () => connected.resolve(),
        received: received.promise,
        answer: () => answer.resolve(),
      };
    }

    const page = (path: string, deduped: boolean): ImportAnswer => ({
      ok: true,
      status: deduped ? 200 : 201,
      value: documentItem(path),
    });

    function dropNotes(queue: CloudUploadQueue, links: string[] = []) {
      return queue.enqueue(
        new File(['# Notes\n'], 'notes.md'),
        { parentDocName: 'docs/a.md' },
        { onLinkReady: (link) => links.push(link.path) },
      );
    }

    test('moves the numbered page the import created to the Trash, and inserts no link', async () => {
      const server = serverHeldImport(() => page('docs/notes-1.md', false));
      const links: string[] = [];
      const handle = dropNotes(queueOver(fakeCloud(), { markdown: server.markdown }), links);
      server.connect();
      await server.received;

      handle.cancel();
      server.answer();

      expect(await handle.settled).toEqual({ kind: 'cancelled' });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(server.imported).toEqual(['docs/notes.md']);
      expect(server.trashed).toEqual(['docs/notes-1.md']);
      expect(links).toEqual([]);
    });

    test.each<{
      readonly how: string;
      readonly cancel: (queue: CloudUploadQueue, handle: CloudUploadHandle) => void;
    }>([
      { how: 'its own cancel', cancel: (_queue, handle) => handle.cancel() },
      {
        how: 'a switch to another brain',
        cancel: (queue) => {
          const previous = getBrainScope();
          onTestFinished(() => {
            switchBrainScope(previous);
            dismissUploadsStoppedOnLeave();
          });
          __resetCloudUploadQueueForTests(queue);
          switchBrainScope(brainScopeFromPath(OTHER_BRAIN_PATH));
        },
      },
    ])(
      'after $how, a page that could not be moved to the Trash is named as still in the brain it was added to',
      async ({ cancel }) => {
        const server = serverHeldImport(() => page('docs/notes-1.md', false), { trashFails: true });
        const queue = queueOver(fakeCloud(), { markdown: server.markdown });
        const handle = dropNotes(queue);
        server.connect();
        await server.received;

        const published = vi.spyOn(toast, 'show');
        onTestFinished(() => {
          published.mockRestore();
          toast.clearAll();
        });
        const importNotices = () =>
          published.mock.calls
            .map(([notice]) => String(notice.title))
            .filter((title) => title.includes('docs/notes'));
        cancel(queue, handle);
        expect(importNotices()).toEqual([]);
        server.answer();

        expect(await handle.settled).toEqual({ kind: 'cancelled' });
        await vi.waitFor(() =>
          expect(importNotices()).toEqual([
            "The upload of docs/notes-1.md was cancelled, but its page is still in the brain you added it to. Delete it there if you don't want it.",
          ]),
        );
        expect(server.trashed).toEqual(['docs/notes-1.md']);
      },
    );

    test.each<{ readonly answered: string; readonly answer: (path: string) => ImportAnswer }>([
      { answered: 'a page that already held these bytes', answer: (path) => page(path, true) },
      {
        answered: 'a read-only file',
        answer: (path) => ({
          ok: true,
          status: 201,
          value: assetItem(path, { assetReason: 'over_edit_limit' }),
        }),
      },
    ])('leaves $answered alone', async ({ answer }) => {
      const server = serverHeldImport(answer);
      const handle = dropNotes(queueOver(fakeCloud(), { markdown: server.markdown }));
      server.connect();
      await server.received;

      handle.cancel();
      server.answer();

      expect(await handle.settled).toEqual({ kind: 'cancelled' });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(server.imported).toEqual(['docs/notes.md']);
      expect(server.trashed).toEqual([]);
    });

    function journal() {
      const kept: string[] = [];
      const cancelledImports: CancelledImportJournal = {
        sent: (_id, path) => {
          kept.push(`sent ${path}`);
          return {
            keep: () => kept.push(`keep ${path}`),
            forget: () => kept.push('forget'),
          };
        },
      };
      return { kept, cancelledImports };
    }

    test.each<{
      readonly answered: string;
      readonly answer: (path: string) => ImportAnswer;
      readonly trashFails?: boolean;
    }>([
      { answered: 'a page it made', answer: (path) => page(path, false) },
      {
        answered: 'a page it could not trash',
        answer: (path) => page(path, false),
        trashFails: true,
      },
      { answered: 'a page that already held these bytes', answer: (path) => page(path, true) },
      {
        answered: 'a lost answer',
        answer: () => {
          throw new TypeError('Failed to fetch');
        },
      },
    ])(
      'keeps a record that outlives the page from the cancel until $answered settles it',
      async ({ answer, trashFails = false }) => {
        const { kept, cancelledImports } = journal();
        const server = serverHeldImport(answer, { trashFails });
        const handle = dropNotes(
          queueOver(fakeCloud(), { markdown: server.markdown, cancelledImports }),
        );
        server.connect();
        await server.received;
        expect(kept).toEqual(['sent docs/notes.md']);

        handle.cancel();
        expect(kept).toEqual(['sent docs/notes.md', 'keep docs/notes.md']);
        server.answer();

        expect(await handle.settled).toEqual({ kind: 'cancelled' });
        await vi.waitFor(() =>
          expect(kept).toEqual(['sent docs/notes.md', 'keep docs/notes.md', 'forget']),
        );
      },
    );

    test('keeps no record of an import that was not cancelled', async () => {
      const { kept, cancelledImports } = journal();
      const server = serverHeldImport((path) => page(path, false));
      const handle = dropNotes(
        queueOver(fakeCloud(), { markdown: server.markdown, cancelledImports }),
      );
      server.connect();
      server.answer();

      expect(await handle.settled).toMatchObject({ kind: 'done', docName: 'docs/notes.md' });
      expect(kept).toEqual(['sent docs/notes.md']);
    });

    test('a cancel while the import is still connecting sends nothing', async () => {
      const server = serverHeldImport((path) => page(path, false));
      const handle = dropNotes(queueOver(fakeCloud(), { markdown: server.markdown }));
      await server.connecting;

      handle.cancel();
      server.connect();
      server.answer();

      expect(await handle.settled).toEqual({ kind: 'cancelled' });
      expect(server.imported).toEqual([]);
      expect(server.trashed).toEqual([]);
    });

    test.each<{ readonly lost: string; readonly error: () => Error }>([
      { lost: 'to a dropped connection', error: () => new TypeError('Failed to fetch') },
      { lost: 'to an error the cloud did not explain', error: () => new Error('Bad gateway') },
    ])(
      'when the answer is lost $lost, says the page may still be in the brain it was added to',
      async ({ error }) => {
        const published = vi.spyOn(toast, 'show');
        onTestFinished(() => {
          published.mockRestore();
          toast.clearAll();
        });
        const server = serverHeldImport(() => {
          throw error();
        });
        const handle = dropNotes(queueOver(fakeCloud(), { markdown: server.markdown }));
        server.connect();
        await server.received;

        handle.cancel();
        server.answer();

        expect(await handle.settled).toEqual({ kind: 'cancelled' });
        await vi.waitFor(() =>
          expect(
            published.mock.calls.map(([notice]) => notice).map(({ title }) => String(title)),
          ).toEqual([
            'The upload of docs/notes.md was cancelled, but it may still have made a page in the brain you added it to, under that name or a numbered version of it. A page that already had that name is not from this upload.',
          ]),
        );
        expect(server.trashed).toEqual([]);
      },
    );

    test.each([
      {
        outcome: 'a name refusal',
        status: 409,
        code: 'DOCUMENT_ALREADY_EXISTS',
        data: undefined,
        notices: [],
      },
      {
        outcome: 'a saved file without a confirmed path',
        status: 503,
        code: 'STORAGE_ERROR',
        data: { committed: true },
        notices: [
          'The upload of docs/notes.md was cancelled, but it may still have made a page in the brain you added it to, under that name or a numbered version of it. A page that already had that name is not from this upload.',
        ],
      },
    ])(
      'after cancellation, $outcome makes no Trash call and only warns if a page may remain',
      async ({ status, code, data, notices }) => {
        const published = vi.spyOn(toast, 'show');
        onTestFinished(() => {
          published.mockRestore();
          toast.clearAll();
        });
        const received = Promise.withResolvers<void>();
        const answer = Promise.withResolvers<void>();
        const calls: string[] = [];
        const real = brainMarkdownImporter(async (observe, validation, beforeSend) => ({
          brainId: 'brain-1',
          api: createPublicApiClient({
            connection: { connectionType: 'cli' },
            validation,
            origin: 'https://cloud.test',
            basePath: '/projects/brain-1',
            fetch: async (url, init) => {
              beforeSend?.();
              calls.push(`${init.method ?? 'GET'} ${new URL(String(url)).pathname}`);
              received.resolve();
              await answer.promise;
              const response = Response.json(
                {
                  code,
                  message: 'Import stopped.',
                  data,
                },
                { status },
              );
              observe(response);
              return response;
            },
          }),
        }));
        const handle = dropNotes(
          queueOver(fakeCloud(), {
            markdown: {
              attachmentFolderPath: async () => './',
              importDocument: real.importDocument,
            },
          }),
        );
        await received.promise;

        handle.cancel();
        answer.resolve();

        expect(await handle.settled).toEqual({ kind: 'cancelled' });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(calls).toEqual(['POST /projects/brain-1/v1/brains/brain-1/files/import']);
        expect(published.mock.calls.map(([notice]) => notice.title)).toEqual(notices);
      },
    );

    test('an import the cloud answers busy after the cancel is not sent again', async () => {
      const published = vi.spyOn(toast, 'show');
      onTestFinished(() => {
        published.mockRestore();
        toast.clearAll();
      });
      const server = serverHeldImport((path, attempt) =>
        attempt === 1
          ? {
              ok: false,
              kind: 'problem',
              status: 429,
              problem: {
                type: 'urn:openknowledge:error:rate-limited',
                title: 'busy',
                status: 429,
              },
              retryAfterMs: 1_000,
            }
          : page(path, false),
      );
      const handle = dropNotes(queueOver(fakeCloud(), { markdown: server.markdown }));
      server.connect();
      await server.received;

      handle.cancel();
      server.answer();

      expect(await handle.settled).toEqual({ kind: 'cancelled' });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(server.imported).toEqual(['docs/notes.md']);
      expect(server.trashed).toEqual([]);
      expect(published.mock.calls.map(([notice]) => notice)).toEqual([]);
    });
  });

  test('a page hide ends each started upload with a keepalive end that keeps its entry', async () => {
    const stall = Promise.withResolvers<void>();
    const partStarted = Promise.withResolvers<void>();
    const cloud = fakeCloud({
      part: async () => {
        partStarted.resolve();
        return stall.promise.then(() => undefined);
      },
    });
    const queue = queueOver(cloud);
    const handle = queue.enqueue(fileOf('a.jpg', 20), { parentDocName: 'docs/a.md' });
    await partStarted.promise;
    expect(queue.hasPending()).toBe(true);
    queue.pageHidden();
    stall.resolve();
    expect(await handle.settled).toEqual({ kind: 'ended' });
    await until('the end', () => endings(cloud.log).length > 0);
    expect(endings(cloud.log)).toEqual([`POST ${TEST_UPLOADS}/u1/end`]);
    expect(cloud.keepalive).toEqual([true]);
    expect(queue.hasPending()).toBe(false);
  });

  test('a refusal after create ends the upload as didn’t-finish and reports the translated copy', async () => {
    const cloud = fakeCloud({
      part: () => uploadRefusal('urn:openknowledge:error:unsupported-asset-type'),
    });
    const result = await queueOver(cloud).enqueue(fileOf('a.jpg', 4), {
      parentDocName: 'docs/a.md',
    }).settled;
    expect(result).toMatchObject({
      kind: 'failed',
      copy: { title: "This file type can't be uploaded. Try a different file." },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(cloud.log).toEqual([
      `POST ${TEST_UPLOADS}`,
      `PUT ${TEST_UPLOADS}/u1/parts/1`,
      `POST ${TEST_UPLOADS}/u1/end`,
    ]);
  });

  describe('against a Worker that does not serve the /v1 uploads family', () => {
    const failureText = (result: unknown) =>
      uploadFailureText((result as { readonly copy: UploadFailureCopy }).copy);
    const NAMES_VERSION_MISMATCH = /\bversion\b|\bolder\b|\bnewer\b|out of date|outdated/i;
    const routeAbsent = () => new Response('Not found', { status: 404 });
    const targets = [
      { door: 'a sidebar drop', target: { parentDocName: 'docs/a.md' } },
      {
        door: 'the upload request dialog',
        target: {
          parentDocName: 'inbox/receipt.png',
          placement: 'parent_dir',
          folder: 'inbox',
          name: 'receipt.png',
          channel: 'upload_page',
          requestId: '3f1d2c4b-5a6e-4f70-8a9b-0c1d2e3f4a5b',
          end: 'discard',
        },
      },
    ] as const;

    test.each(targets)(
      '$door names the version mismatch when create is not served',
      async ({ target }) => {
        const cloud = fakeCloud({ create: routeAbsent });
        const result = await queueOver(cloud).enqueue(fileOf('a.jpg', 4), target).settled;
        expect(result.kind).toBe('failed');
        expect(failureText(result)).toMatch(NAMES_VERSION_MISMATCH);
      },
    );

    test.each(targets)(
      '$door names the version mismatch when the Worker stops serving it before complete',
      async ({ target }) => {
        const cloud = fakeCloud({ complete: routeAbsent, end: routeAbsent });
        const result = await queueOver(cloud).enqueue(fileOf('a.jpg', 4), target).settled;
        expect(result.kind).toBe('failed');
        expect(failureText(result)).toMatch(NAMES_VERSION_MISMATCH);
      },
    );

    test('a deliberate 404 from a Worker that serves the family names no version mismatch', async () => {
      const cloud = fakeCloud({
        create: () =>
          Response.json(
            {
              code: 'NOT_FOUND',
              message: 'Project not found',
              data: { resource: 'brain' },
            },
            { status: 404 },
          ),
      });
      const result = await queueOver(cloud).enqueue(fileOf('a.jpg', 4), {
        parentDocName: 'docs/a.md',
      }).settled;
      expect(result.kind).toBe('failed');
      expect(failureText(result)).not.toMatch(NAMES_VERSION_MISMATCH);
    });
  });

  describe('an upload made for an upload request', () => {
    const REQUEST_ID = '3f1d2c4b-5a6e-4f70-8a9b-0c1d2e3f4a5b';
    const requestTarget = {
      parentDocName: 'inbox/receipt.png',
      placement: 'parent_dir',
      folder: 'inbox',
      name: 'receipt.png',
      channel: 'upload_page',
      requestId: REQUEST_ID,
      end: 'discard',
    } as const;

    test('is created under the chosen name exactly, whatever bytes it holds, with the request and its own key each attempt', async () => {
      const cloud = fakeCloud();
      const queue = queueOver(cloud);
      await queue.enqueue(fileOf('IMG_0042.jpg', 4), requestTarget).settled;
      await queue.enqueue(fileOf('IMG_0043.jpg', 4), requestTarget).settled;
      expect(cloud.createBodies).toEqual([
        expect.objectContaining({
          target: {
            kind: 'new',
            name: 'receipt.png',
            folder: 'inbox',
          },
          channel: 'upload_page',
          requestId: REQUEST_ID,
        }),
        expect.objectContaining({
          target: {
            kind: 'new',
            name: 'receipt.png',
            folder: 'inbox',
          },
          channel: 'upload_page',
          requestId: REQUEST_ID,
        }),
      ]);
      const [first, second] = cloud.createControls.map((control) => control.idempotencyKey);
      expect(first).toEqual(expect.any(String));
      expect(second).not.toBe(first);
    });

    test('is discarded when refused after create, so no unfinished entry stays behind', async () => {
      const cloud = fakeCloud({
        part: () => uploadRefusal('urn:openknowledge:error:unsupported-asset-type'),
      });
      const result = await queueOver(cloud).enqueue(fileOf('a.jpg', 4), requestTarget).settled;
      expect(result).toMatchObject({ kind: 'failed' });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(cloud.log).toEqual([
        `POST ${TEST_UPLOADS}`,
        `PUT ${TEST_UPLOADS}/u1/parts/1`,
        `DELETE ${TEST_UPLOADS}/u1`,
      ]);
    });

    test('is discarded with a keepalive DELETE when the page is hidden mid-upload', async () => {
      const stall = Promise.withResolvers<void>();
      const partStarted = Promise.withResolvers<void>();
      const cloud = fakeCloud({
        part: async () => {
          partStarted.resolve();
          return stall.promise.then(() => undefined);
        },
      });
      const queue = queueOver(cloud);
      const handle = queue.enqueue(fileOf('a.jpg', 20), requestTarget);
      await partStarted.promise;
      queue.pageHidden();
      stall.resolve();
      expect(await handle.settled).toEqual({ kind: 'ended' });
      await until('the discard', () => endings(cloud.log).length > 0);
      expect(endings(cloud.log)).toEqual([`DELETE ${TEST_UPLOADS}/u1`]);
      expect(cloud.keepalive).toEqual([true]);
    });
  });

  test('a digest mismatch is retried once as a replace of the file it produced', async () => {
    const cloud = fakeCloud({ digestOverride: 'f'.repeat(64) });
    const result = await queueOver(cloud).enqueue(fileOf('a.jpg', 4), {
      parentDocName: 'docs/a.md',
    }).settled;
    expect(result).toEqual({
      kind: 'failed',
      failure: { kind: 'digest-mismatch' },
      copy: { title: 'a.jpg arrived damaged. Try adding it again.', namesFile: true },
    });
    expect(cloud.createBodies[1]).toEqual({
      target: {
        kind: 'replace',
        assetId: testAssetId('u1'),
        ifMatch: `"sha256-${'f'.repeat(64)}"`,
      },
      size: 4,
      contentType: 'image/jpeg',
      channel: 'web',
    });
  });

  test('a digest mismatch whose stored file is in the trash fails as damaged without sending a replace', async () => {
    const cloud = fakeCloud({
      complete: (uploadId) => {
        const answer = completedUploadAnswer(testUploadId(uploadId), {
          path: 'docs/a.jpg',
          name: 'a.jpg',
          size: 4,
          digest: { kind: 'sha256', value: 'f'.repeat(64) },
        });
        return Response.json({ ...answer, result: { ...answer.result, asset: null } });
      },
    });
    const result = await queueOver(cloud).enqueue(fileOf('a.jpg', 4), {
      parentDocName: 'docs/a.md',
    }).settled;
    expect(result).toEqual({
      kind: 'failed',
      failure: { kind: 'digest-mismatch' },
      copy: { title: 'a.jpg arrived damaged. Try adding it again.', namesFile: true },
    });
    expect(cloud.createBodies).toHaveLength(1);
  });

  test('a completed upload whose file is already in the trash fails instead of landing', async () => {
    const bytes = assetBytes('jpeg', 4);
    const cloud = fakeCloud({
      complete: (uploadId) => {
        const answer = completedUploadAnswer(testUploadId(uploadId), {
          path: 'docs/a.jpg',
          name: 'a.jpg',
          size: 4,
          digest: { kind: 'sha256', value: sha(bytes) },
        });
        return Response.json({ ...answer, result: { ...answer.result, asset: null } });
      },
    });
    const result = await queueOver(cloud).enqueue(
      new File([bytes], 'a.jpg', { type: 'image/jpeg' }),
      { parentDocName: 'docs/a.md' },
    ).settled;
    expect(result).toEqual({
      kind: 'failed',
      failure: { kind: 'internal' },
      copy: { title: 'Upload failed' },
    });
  });

  test('an upload that became a document lands at the path of the nested document', async () => {
    const document = documentItem('docs/brief.md');
    const cloud = fakeCloud({
      complete: (uploadId) => {
        const answer = completedUploadAnswer(testUploadId(uploadId), {
          path: 'docs/brief.jpg',
          name: 'brief.jpg',
          size: 4,
          digest: { kind: 'sha256', value: 'f'.repeat(64) },
        });
        return Response.json({ ...answer, result: { kind: 'document', document, deduped: false } });
      },
    });
    const result = await queueOver(cloud).enqueue(fileOf('brief.jpg', 4), {
      parentDocName: 'docs/a.md',
    }).settled;
    expect(result).toEqual({
      kind: 'done',
      path: 'docs/brief.md',
      src: 'docs/brief.md',
      deduped: false,
      docName: 'docs/brief.md',
    });
  });

  test('an upload whose document is already in the trash fails instead of landing', async () => {
    const cloud = fakeCloud({
      complete: (uploadId) => {
        const answer = completedUploadAnswer(testUploadId(uploadId), {
          path: 'docs/brief.jpg',
          name: 'brief.jpg',
          size: 4,
          digest: { kind: 'sha256', value: 'f'.repeat(64) },
        });
        return Response.json({
          ...answer,
          result: { kind: 'document', document: null, deduped: false },
        });
      },
    });
    const result = await queueOver(cloud).enqueue(fileOf('brief.jpg', 4), {
      parentDocName: 'docs/a.md',
    }).settled;
    expect(result).toEqual({
      kind: 'failed',
      failure: { kind: 'internal' },
      copy: { title: 'Upload failed' },
    });
  });

  test('a create answering an existing document lands at its path and sends no bytes', async () => {
    const cloud = fakeCloud({
      create: () =>
        Response.json(existingDocumentAnswer(documentItem('docs/notes.yaml')), {
          status: 201,
        }),
    });
    const result = await queueOver(cloud).enqueue(fileOf('notes.jpg', 4), {
      parentDocName: 'docs/a.md',
    }).settled;
    expect(result).toEqual({
      kind: 'done',
      path: 'docs/notes.yaml',
      src: 'docs/notes.yaml',
      deduped: true,
      docName: 'docs/notes.yaml',
    });
    expect(cloud.log).toEqual([`POST ${TEST_UPLOADS}`]);
  });

  test('a file that cannot be read fails as unreadable without reaching the network', async () => {
    const cloud = fakeCloud();
    const file = fileOf('gone.jpg', 4);
    Object.defineProperty(file, 'arrayBuffer', {
      value: () =>
        Promise.reject(
          new DOMException('The requested file could not be read', 'NotReadableError'),
        ),
    });
    const result = await queueOver(cloud).enqueue(file, { parentDocName: 'docs/a.md' }).settled;
    expect(result).toMatchObject({ kind: 'failed', failure: { kind: 'unreadable' } });
    expect(result).toMatchObject({
      copy: { title: expect.stringContaining("Couldn't read gone.jpg") },
    });
    expect(cloud.log).toEqual([]);
  });

  test('an error that is not a file-read failure is not reported as an unreadable file', async () => {
    const cloud = fakeCloud();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const result = await queueOver(cloud).enqueue(
      fileOf('a.jpg', 4),
      { parentDocName: 'docs/a.md' },
      {
        onLinkReady: () => {
          throw new RangeError('Position 99 out of range');
        },
      },
    ).settled;
    expect(result).toEqual({
      kind: 'failed',
      failure: { kind: 'internal' },
      copy: { title: 'Upload failed' },
    });
    logged.mockRestore();
  });
});

describe('a tab that loses its connection', () => {
  test('an upload the online event sends again waits out refusals for want of a free slot longer each time', async ({
    onTestFinished,
  }) => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(1);
    onTestFinished(() => random.mockRestore());
    const waits: number[] = [];
    let refusals = 0;
    const cloud = fakeCloud({
      part: () =>
        ++refusals <= 6
          ? uploadRefusal('urn:openknowledge:error:rate-limited', { retryAfterSeconds: 1 })
          : undefined,
    });
    const connectivity = fakeConnectivity();
    const queue = queueOver(cloud, {
      connectivity,
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    cloud.unreachable = true;
    const handle = queue.enqueue(fileOf('offline.jpg', 4), { parentDocName: 'docs/a.md' });
    await until('the job waits', () => phaseOf(queue, handle.id) === 'waiting');
    waits.length = 0;

    cloud.unreachable = false;
    connectivity.goOnline();

    expect(await handle.settled).toMatchObject({ kind: 'done', deduped: false });
    expect(waits).toEqual([1000, 2000, 4000, 8000, 15_000, 15_000]);
  });

  test('a create that cannot reach the cloud waits instead of failing, inserts nothing, and the online event sends it again under the same key', async () => {
    const cloud = fakeCloud();
    const connectivity = fakeConnectivity();
    const queue = queueOver(cloud, { connectivity });
    const links: string[] = [];
    cloud.unreachable = true;
    const handle = queue.enqueue(
      fileOf('offline.jpg', 4),
      { parentDocName: 'docs/a.md' },
      { onLinkReady: (link) => links.push(link.path) },
    );
    await until('the job waits', () => phaseOf(queue, handle.id) === 'waiting');
    expect(links).toEqual([]);
    expect(queue.hasPending()).toBe(true);
    const keysWhileOffline = new Set(cloud.createKeys);
    expect(cloud.createKeys.length).toBeGreaterThan(0);
    expect(keysWhileOffline.size).toBe(1);

    cloud.unreachable = false;
    connectivity.goOnline();

    expect(await handle.settled).toEqual({
      kind: 'done',
      path: 'docs/offline.jpg',
      src: 'offline.jpg',
      deduped: false,
    });
    expect(links).toEqual(['docs/offline.jpg']);
    expect(cloud.delivered).toEqual([
      `POST ${TEST_UPLOADS}`,
      `PUT ${TEST_UPLOADS}/u1/parts/1`,
      `POST ${TEST_UPLOADS}/u1/complete`,
    ]);
    expect(new Set(cloud.createKeys)).toEqual(keysWhileOffline);
    expect(connectivity.listeners()).toBe(0);
  });

  test('a create that still cannot reach the cloud after coming back online keeps waiting', async () => {
    const cloud = fakeCloud();
    const connectivity = fakeConnectivity();
    const queue = queueOver(cloud, { connectivity });
    cloud.unreachable = true;
    const handle = queue.enqueue(fileOf('flaky.jpg', 4), { parentDocName: 'docs/a.md' });
    await until('the first wait', () => phaseOf(queue, handle.id) === 'waiting');
    const attempts = cloud.createKeys.length;

    connectivity.goOnline();
    await until('a second attempt', () => cloud.createKeys.length > attempts);
    await until('the second wait', () => phaseOf(queue, handle.id) === 'waiting');
    expect(cloud.delivered).toEqual([]);

    cloud.unreachable = false;
    connectivity.goOnline();
    expect((await handle.settled).kind).toBe('done');
    expect(new Set(cloud.createKeys).size).toBe(1);
  });

  test('a file dropped while the browser is offline waits without sending a create, and uploads once it is back', async () => {
    const cloud = fakeCloud();
    const connectivity = fakeConnectivity(false);
    const queue = queueOver(cloud, { connectivity });
    const handle = queue.enqueue(fileOf('plane.jpg', 4), { parentDocName: 'docs/a.md' });
    await until('the job waits', () => phaseOf(queue, handle.id) === 'waiting');
    expect(cloud.log).toEqual([]);

    connectivity.goOnline();
    expect((await handle.settled).kind).toBe('done');
    expect(cloud.log).toEqual([
      `POST ${TEST_UPLOADS}`,
      `PUT ${TEST_UPLOADS}/u1/parts/1`,
      `POST ${TEST_UPLOADS}/u1/complete`,
    ]);
  });

  test('a file waiting while the browser reports offline is not tried again, however long it waits, until the browser reports a connection', async () => {
    const cloud = fakeCloud();
    const connectivity = fakeConnectivity(false);
    let clock = 1_000;
    const queue = queueOver(cloud, { connectivity, now: () => clock });
    const firstWaits: boolean[] = [];
    const first = queue.enqueue(
      fileOf('first.jpg', 4),
      { parentDocName: 'docs/a.md' },
      { onWaiting: (waiting) => firstWaits.push(waiting) },
    );
    await until('the first file waits', () => phaseOf(queue, first.id) === 'waiting');

    clock += 10 * 60_000;
    const second = queue.enqueue(fileOf('second.jpg', 4), { parentDocName: 'docs/a.md' });
    await until('the second file waits', () => phaseOf(queue, second.id) === 'waiting');

    expect(firstWaits).toEqual([true]);
    expect(cloud.log).toEqual([]);
  });

  test('a connection lost after create keeps the inserted link, shows the file waiting, and resumes the same upload', async () => {
    const cloud = fakeCloud({
      part: () => {
        if (cloud.delivered.filter((route) => route.startsWith('PUT')).length === 1)
          cloud.unreachable = true;
        return undefined;
      },
    });
    const connectivity = fakeConnectivity();
    const queue = queueOver(cloud, { connectivity });
    const links: string[] = [];
    const handle = queue.enqueue(
      fileOf('mid.jpg', 4),
      { parentDocName: 'docs/a.md' },
      { onLinkReady: (link) => links.push(link.path) },
    );
    await until('the job waits', () => phaseOf(queue, handle.id) === 'waiting');
    expect(links).toEqual(['docs/mid.jpg']);
    expect(queue.jobForPath('docs/mid.jpg')?.phase.kind).toBe('waiting');
    expect(endings(cloud.log)).toEqual([]);

    cloud.unreachable = false;
    connectivity.goOnline();
    expect((await handle.settled).kind).toBe('done');
    expect(links).toEqual(['docs/mid.jpg']);
    expect(cloud.delivered.filter((route) => !route.startsWith('PUT'))).toEqual([
      `POST ${TEST_UPLOADS}`,
      `POST ${TEST_UPLOADS}`,
      `POST ${TEST_UPLOADS}/u1/complete`,
    ]);
  });

  test('a resumed upload the cloud has ended is created once more under a fresh key, and its link follows a new name', async () => {
    const cloud = fakeCloud({
      path: (name, uploadId) => (uploadId === 'u1' ? `docs/${name}` : `docs/again-${name}`),
      part: () => {
        if (!cloud.ended.has('u1') && cloud.delivered.some((route) => route.includes('/u1/'))) {
          cloud.unreachable = true;
          cloud.ended.add('u1');
        }
        return undefined;
      },
    });
    const connectivity = fakeConnectivity();
    const queue = queueOver(cloud, { connectivity });
    const moves: string[] = [];
    const handle = queue.enqueue(
      fileOf('ended.jpg', 4),
      { parentDocName: 'docs/a.md' },
      { onLinkMoved: (from, to) => moves.push(`${from.path} -> ${to.path}`) },
    );
    await until('the job waits', () => phaseOf(queue, handle.id) === 'waiting');

    cloud.unreachable = false;
    connectivity.goOnline();
    expect((await handle.settled).kind).toBe('done');
    expect(moves).toEqual(['docs/ended.jpg -> docs/again-ended.jpg']);
    expect(new Set(cloud.createKeys).size).toBe(2);
    expect(cloud.delivered.filter((route) => route.startsWith(`POST ${TEST_UPLOADS}/`))).toEqual([
      `POST ${TEST_UPLOADS}/u2/complete`,
    ]);
  });

  test('a link follows an upload that was stored at another path than its create answered', async () => {
    const cloud = fakeCloud({ storedPath: () => 'docs/photo-2.jpg' });
    const links: string[] = [];
    const handle = queueOver(cloud).enqueue(
      fileOf('photo.jpg', 4),
      { parentDocName: 'docs/a.md' },
      {
        onLinkReady: (link) => links.push(link.path),
        onLinkMoved: (from, to) => links.push(`${from.path} -> ${to.path}`),
      },
    );

    expect(await handle.settled).toMatchObject({ kind: 'done', path: 'docs/photo-2.jpg' });
    expect(links).toEqual(['docs/photo.jpg', 'docs/photo.jpg -> docs/photo-2.jpg']);
  });

  test('a resumed upload the cloud ends again after its one re-create fails visibly', async () => {
    const cloud = fakeCloud({
      part: () => {
        if (!cloud.ended.has('u1')) {
          cloud.unreachable = true;
          cloud.ended.add('u1');
        }
        return undefined;
      },
    });
    cloud.ended.add('u2');
    const connectivity = fakeConnectivity();
    const queue = queueOver(cloud, { connectivity });
    const handle = queue.enqueue(fileOf('gone.jpg', 4), { parentDocName: 'docs/a.md' });
    await until('the job waits', () => phaseOf(queue, handle.id) === 'waiting');

    cloud.unreachable = false;
    connectivity.goOnline();
    const result = await handle.settled;
    expect(result).toMatchObject({ kind: 'failed', failure: { kind: 'refused' } });
    expect(new Set(cloud.createKeys).size).toBe(2);
  });

  function cloudThatEndsEachUploadAfterItsFirstPart(): FakeCloud {
    const cloud = fakeCloud({
      path: (name, uploadId) => `docs/${uploadId}-${name}`,
      part: () => {
        const uploadId = new RegExp(`${TEST_UPLOADS}/(u\\d+)/`).exec(
          cloud.delivered.at(-1) ?? '',
        )?.[1];
        if (uploadId !== undefined && !cloud.ended.has(uploadId)) {
          cloud.unreachable = true;
          cloud.ended.add(uploadId);
        }
        return undefined;
      },
    });
    return cloud;
  }

  async function reCreatedAndWaiting(
    cloud: FakeCloud,
    connectivity: FakeConnectivity,
    queue: CloudUploadQueue,
    id: string,
  ): Promise<void> {
    await until('the first wait', () => phaseOf(queue, id) === 'waiting');
    cloud.unreachable = false;
    connectivity.goOnline();
    await until(
      'the re-created upload waits',
      () => new Set(cloud.createKeys).size === 2 && phaseOf(queue, id) === 'waiting',
    );
    cloud.unreachable = false;
  }

  test('a re-created upload that the cloud ends too after another lost connection fails visibly instead of being re-created again', async ({
    onTestFinished,
  }) => {
    const cloud = cloudThatEndsEachUploadAfterItsFirstPart();
    const connectivity = fakeConnectivity();
    const queue = queueOver(cloud, { connectivity });
    const handle = queue.enqueue(fileOf('twice.jpg', 4), { parentDocName: 'docs/a.md' });
    await reCreatedAndWaiting(cloud, connectivity, queue, handle.id);

    connectivity.goOnline();
    const thirdUploadWatch = new AbortController();
    onTestFinished(() => thirdUploadWatch.abort());
    const outcome = await Promise.race([
      handle.settled,
      until(
        'a third upload',
        () => new Set(cloud.createKeys).size > 2,
        5_000,
        thirdUploadWatch.signal,
      ).then(() => 're-created again'),
    ]);

    expect(outcome).toMatchObject({ kind: 'failed', failure: { kind: 'refused' } });
    expect(new Set(cloud.createKeys).size).toBe(2);
  });

  test('a page hide while a re-created upload waits ends the re-created upload, not the one the cloud already ended', async () => {
    const cloud = cloudThatEndsEachUploadAfterItsFirstPart();
    const connectivity = fakeConnectivity();
    const queue = queueOver(cloud, { connectivity });
    const handle = queue.enqueue(fileOf('hidden.jpg', 4), { parentDocName: 'docs/a.md' });
    await reCreatedAndWaiting(cloud, connectivity, queue, handle.id);
    expect(queue.jobForPath('docs/u2-hidden.jpg')?.id).toBe(handle.id);

    queue.pageHidden();

    expect(await handle.settled).toEqual({ kind: 'ended' });
    await until('the end', () => endings(cloud.log).length > 0);
    expect(endings(cloud.log)).toEqual([`POST ${TEST_UPLOADS}/u2/end`]);
  });

  test('while a resumed upload asks the cloud for it again, its page still knows the file as its own upload', async () => {
    let cut = false;
    const cloud = fakeCloud({
      part: () => {
        if (!cut) {
          cut = true;
          cloud.unreachable = true;
        }
        return undefined;
      },
    });
    let releaseCreate: (() => void) | undefined;
    let createAsked = false;
    const fetch: FakeCloud['fetch'] = async (input, init) => {
      const pathname = new URL(input, 'https://project.test').pathname;
      if (releaseCreate !== undefined && init.method === 'POST' && pathname === TEST_UPLOADS) {
        createAsked = true;
        await new Promise<void>((resolve) => {
          const release = releaseCreate;
          releaseCreate = () => {
            release?.();
            resolve();
          };
        });
      }
      return cloud.fetch(input, init);
    };
    const connectivity = fakeConnectivity();
    const queue = queueOver(cloud, { connectivity, fetch });
    const handle = queue.enqueue(fileOf('held.jpg', 4), { parentDocName: 'docs/a.md' });
    await until('the job waits', () => phaseOf(queue, handle.id) === 'waiting');

    cloud.unreachable = false;
    releaseCreate = () => undefined;
    connectivity.goOnline();
    await until('the resumed create is asked', () => createAsked);

    expect(queue.jobForPath('docs/held.jpg')?.id).toBe(handle.id);
    releaseCreate();
    expect((await handle.settled).kind).toBe('done');
  });

  test('a waiting upload is tried again on the periodic probe while the browser still reports a connection', async () => {
    const cloud = fakeCloud();
    const connectivity = fakeConnectivity();
    const queue = queueOver(cloud, { connectivity, probeIntervalMs: 5 });
    cloud.unreachable = true;
    const handle = queue.enqueue(fileOf('probe.jpg', 4), { parentDocName: 'docs/a.md' });
    await until('the job waits', () => phaseOf(queue, handle.id) === 'waiting');
    const attempts = cloud.createKeys.length;
    await until('a probe attempt', () => cloud.createKeys.length > attempts);

    cloud.unreachable = false;
    expect((await handle.settled).kind).toBe('done');
  });

  test('cancelling a file that waits before create ends nothing in the cloud', async () => {
    const cloud = fakeCloud();
    const queue = queueOver(cloud, { connectivity: fakeConnectivity(false) });
    const cancelled: string[] = [];
    const handle = queue.enqueue(
      fileOf('left.jpg', 4),
      { parentDocName: 'docs/a.md' },
      { onCancel: (link) => cancelled.push(link?.path ?? 'no link') },
    );
    await until('the job waits', () => phaseOf(queue, handle.id) === 'waiting');
    handle.cancel();
    expect(await handle.settled).toEqual({ kind: 'cancelled' });
    expect(cancelled).toEqual(['no link']);
    expect(cloud.log).toEqual([]);
    expect(queue.hasPending()).toBe(false);
  });

  test('cancelling a file that waits after create removes its link and discards the upload', async () => {
    const cloud = fakeCloud({
      part: () => {
        cloud.unreachable = true;
        return undefined;
      },
    });
    const queue = queueOver(cloud);
    const cancelled: string[] = [];
    const handle = queue.enqueue(
      fileOf('drop.jpg', 4),
      { parentDocName: 'docs/a.md' },
      { onCancel: (link) => cancelled.push(link?.path ?? 'no link') },
    );
    await until('the job waits', () => phaseOf(queue, handle.id) === 'waiting');
    cloud.unreachable = false;
    handle.cancel();
    expect(await handle.settled).toEqual({ kind: 'cancelled' });
    expect(cancelled).toEqual(['docs/drop.jpg']);
    await until('the discard', () => endings(cloud.log).length > 0);
    expect(endings(cloud.log)).toEqual([`DELETE ${TEST_UPLOADS}/u1`]);
  });

  test('a page hide ends an upload that waits after create with a keepalive end that keeps its entry', async () => {
    const cloud = fakeCloud({
      part: () => {
        cloud.unreachable = true;
        return undefined;
      },
    });
    const queue = queueOver(cloud);
    const handle = queue.enqueue(fileOf('hide.jpg', 4), { parentDocName: 'docs/a.md' });
    await until('the job waits', () => phaseOf(queue, handle.id) === 'waiting');
    cloud.unreachable = false;
    queue.pageHidden();
    expect(await handle.settled).toEqual({ kind: 'ended' });
    await until('the end', () => endings(cloud.log).length > 0);
    expect(endings(cloud.log)).toEqual([`POST ${TEST_UPLOADS}/u1/end`]);
    expect(cloud.keepalive).toEqual([true]);
  });

  test('tells the caller when its file starts and stops waiting', async () => {
    const cloud = fakeCloud();
    const connectivity = fakeConnectivity(false);
    const queue = queueOver(cloud, { connectivity });
    const waits: boolean[] = [];
    const handle = queue.enqueue(
      fileOf('signal.jpg', 4),
      { parentDocName: 'docs/a.md' },
      { onWaiting: (waiting) => waits.push(waiting) },
    );
    await until('the job waits', () => phaseOf(queue, handle.id) === 'waiting');
    expect(waits).toEqual([true]);
    connectivity.goOnline();
    await handle.settled;
    expect(waits).toEqual([true, false]);
  });

  test('names the folder path of a waiting sidebar drop, and the created path of a waiting upload', async () => {
    const cloud = fakeCloud({
      part: () => {
        cloud.unreachable = true;
        return undefined;
      },
    });
    const queue = queueOver(cloud, { maxActive: 1 });
    const created = queue.enqueue(fileOf('made.jpg', 4), { parentDocName: 'docs/a.md' });
    await until('the created upload waits', () => phaseOf(queue, created.id) === 'waiting');
    const sidebar = queue.enqueue(fileOf('row.jpg', 4), {
      parentDocName: 'notes/row.jpg',
      placement: 'parent_dir',
      folder: 'notes',
    });
    const root = queue.enqueue(fileOf('top.jpg', 4), {
      parentDocName: 'top.jpg',
      placement: 'parent_dir',
      folder: '',
    });
    const editor = queue.enqueue(fileOf('page.jpg', 4), { parentDocName: 'docs/a.md' });
    await until('the drops wait', () =>
      [sidebar, root, editor].every((handle) => phaseOf(queue, handle.id) === 'waiting'),
    );
    expect([...cloudUploadWaitingPaths(queue.jobs())].sort()).toEqual([
      'docs/made.jpg',
      'notes/row.jpg',
      'top.jpg',
    ]);
  });
});

describe('a settled job leaves the queue once nothing reads it', () => {
  test('a failed upload leaves the queue once its caller has the answer', async () => {
    const cloud = fakeCloud({
      create: () => uploadRefusal('urn:openknowledge:error:asset-name-refused'),
    });
    const queue = queueOver(cloud);

    const result = await queue.enqueue(fileOf('a.jpg', 4), { parentDocName: 'docs/a.md' }).settled;

    expect(result.kind).toBe('failed');
    expect([...queue.jobs().values()]).toEqual([]);
  });

  test('a finished upload answers for its path until a listing requested after it finished is applied', async () => {
    const queue = queueOver(fakeCloud(), { latestListingRequest: () => 2 });
    const handle = queue.enqueue(fileOf('clip.png', 4), { parentDocName: 'docs/a.md' });
    expect(await handle.settled).toEqual({
      kind: 'done',
      path: 'docs/clip.png',
      src: 'clip.png',
      deduped: false,
    });
    expect(queue.jobForPath('docs/clip.png')?.phase.kind).toBe('done');

    queue.listingApplied(2);
    expect(queue.jobForPath('docs/clip.png')?.id).toBe(handle.id);

    queue.listingApplied(3);
    expect(queue.jobForPath('docs/clip.png')).toBeUndefined();
    expect([...queue.jobs().values()]).toEqual([]);
  });

  test('a later upload to the same path takes the path over from a finished one, even when it fails', async () => {
    let creates = 0;
    const cloud = fakeCloud({
      create: (_body, attempt) => {
        creates = attempt;
        return undefined;
      },
      part: () =>
        creates === 2 ? uploadRefusal('urn:openknowledge:error:asset-name-refused') : undefined,
      path: () => 'docs/clip.png',
    });
    const queue = queueOver(cloud);
    const first = await queue.enqueue(fileOf('clip.png', 4), { parentDocName: 'docs/a.md' })
      .settled;
    expect(first).toMatchObject({ kind: 'done', path: 'docs/clip.png' });

    const again = await queue.enqueue(fileOf('clip.png', 4), { parentDocName: 'docs/a.md' })
      .settled;

    expect(again.kind).toBe('failed');
    expect(queue.jobForPath('docs/clip.png')).toBeUndefined();
  });
});
