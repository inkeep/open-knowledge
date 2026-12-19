import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CLOUD_IMPORT_MAX_CONCURRENT_UPLOADS,
  CLOUD_IMPORT_SHARED_UPLOAD_MAX_BYTES,
  CLOUD_UPLOAD_SLOT_HOLD_SECONDS,
} from '@inkeep/openknowledge-core/asset-constants';
import { CloudAuthError, createRemoteAccountAuth } from '@inkeep/openknowledge-core/cloud-auth';
import { CLOUD_RELEASE_PATH } from '@inkeep/openknowledge-core/cloud-constants';
import type {
  CloudConvertStartInput,
  CloudConvertStatus,
  CloudConvertWaiting,
  CloudFolderBindResult,
  CloudOpenResult,
} from '@inkeep/openknowledge-core/desktop-bridge';
import {
  type WorkspacePermission,
  workspaceCapabilities,
  workspaceCapabilityInputs,
} from '@inkeep/openknowledge-core/public-api';
import { BrainConvertedError, LocalBrainHeldByOpenError } from '@inkeep/openknowledge-local-brain';
import { NamedBrainConvertedError } from '@inkeep/openknowledge-node-sqlite-host/named-brain-metadata';
import type { RetireOutcome } from '@inkeep/openknowledge-server';
import * as localServer from '@inkeep/openknowledge-server';
import { migrations } from '@inkeep/openknowledge-sqlite-storage/db/migrations.generated';
import type { IpcMainInvokeEvent } from 'electron';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import type {
  ConvertBrainRef,
  ConvertExportSummary,
  ConvertHostRequest,
  ConvertHostResults,
  ConvertInventory,
  ConvertReceipt,
} from '../../../shared/convert-host-protocol.ts';
import { landingRig } from '../../landing/landing.test-helper.ts';
import { localBrain } from '../../landing/references.test-helper.ts';
import {
  type CloudConvertCoordinatorDeps,
  type ConvertHostClient,
  type ConvertWindowBrain,
  classifyConvertError,
  compareConvertReceipts,
  createCloudConvertCoordinator,
} from './coordinator.ts';
import { createDesktopConvertCoordinator, createFileConversionJournal } from './desktop-convert.ts';
import * as hostClient from './host-client.ts';
import { CloudImportHttpError } from './import-client.ts';
import { type ConversionJournalEntry, createConversionJournal } from './journal.ts';
import { createMoveWindows } from './move-windows.ts';

const ORIGIN = 'https://cloud.example';
const ISSUER = 'https://control-plane.cloud-auth.example/auth';
const BRAIN_ID = '22222222-2222-4222-8222-222222222222';
const BRAIN_URL = `${ORIGIN}/brains/${BRAIN_ID}`;
const OWNER = 'CloudOwner000000000000000000AbCd';
const LOCAL_ID = 'local-11111111-1111-4111-8111-111111111111';
const WINDOW = 41;
function answeredWorkspace(
  workspaceReadOnly: boolean,
  granted: readonly WorkspacePermission[],
  brainLimitReached = false,
  membershipChangeUnsettled = false,
) {
  const capabilities = workspaceCapabilities(
    workspaceCapabilityInputs({
      workspaceReadOnly,
      membershipChangeUnsettled,
      ...(brainLimitReached && { limits: { brainCount: { used: 1, maximum: 1 } } }),
      permissions: { membership: 'applied', granted: new Set([...granted, 'can_create_brains']) },
    }),
  ).capabilities;
  return { capabilities };
}

const BRAIN_LIMIT = {
  code: 'PLAN_LIMIT',
  message:
    'This workspace has reached its plan limit of 3 projects. Ask a workspace owner to upgrade the plan.',
  data: { limit: 'brainCount', maximum: 3, reasons: ['plan_limit'] },
};

const RECEIPT: ConvertReceipt = {
  formatVersion: 1,
  digest: 'a'.repeat(64),
  counts: { docs: 2, updates: 5 },
  documents: [
    { documentId: 'd1', digest: 'b'.repeat(64) },
    { documentId: 'd2', digest: 'c'.repeat(64) },
  ],
};

const BRAIN: ConvertBrainRef = {
  kind: 'folder',
  projectDir: '/work/notes',
  contentDir: '/work/notes',
  name: 'notes',
};

const INPUT: CloudConvertStartInput = {
  workspaceId: 'ws-1',
  name: 'Team notes',
  alias: 'team-notes',
  audience: 'restricted',
  include: { history: true, comments: true, attachments: true, settings: true },
  maxFileBytes: 20 * 1024 * 1024,
};

function inventory(overrides: Partial<ConvertInventory> = {}): ConvertInventory {
  return {
    projectName: 'notes',
    projectDescription: '',
    counts: { documents: 2, historyEntries: 5, comments: 1, attachments: 1 },
    privateCommentsFromOthers: 0,
    readOnlyPages: { count: 0, examples: [] },
    staysLocal: [],
    blockers: [],
    waiting: [],
    settings: { 'validation.links': 'on' },
    ...overrides,
  };
}

const EXPORTED: ConvertExportSummary = {
  manifestFile: '/tmp/out/manifest.json',
  batchFiles: ['/tmp/out/batch-1.json', '/tmp/out/batch-2.json', '/tmp/out/batch-3.json'],
  attachments: [
    {
      relPath: 'images/diagram.png',
      absPath: '/work/notes/images/diagram.png',
      size: 3,
      sha256: 'd'.repeat(64),
      contentType: 'image/png',
    },
  ],
  folderSyncFiles: [],
  localOnlyAttachments: ['media/huge.zip'],
  keptAttachments: [],
  seedFile: '/tmp/out/seed.json',
  seedDocuments: 2,
  settings: { 'validation.links': 'on' },
  waiting: [],
  storageBytes: { documentStorage: 40, assetStorage: 3 },
};

interface FakeCloudOptions {
  readonly onCreated?: (count: number) => void;
  readonly otherBrains?: Readonly<Record<string, { readonly name: string }>>;
  readonly userId?: () => string;
  readonly cloudRelease?: () => Promise<Response>;
  readonly createStatus?: number;
  readonly createRefusal?: {
    readonly code: string;
    readonly message: string;
    readonly data?: unknown;
  };
  readonly createReplayStatus?: number;
  readonly canManageBilling?: boolean;
  readonly brainLimitReached?: boolean;
  readonly membershipChangeUnsettled?: boolean;
  readonly workspacesStatus?: number;
  readonly accountStatusSequence?: readonly number[];
  readonly sealMismatch?: boolean;
  readonly outOfOrderOnce?: boolean;
  readonly batchDelay?: () => Promise<void>;
  readonly assetGate?: (upload: {
    readonly relPath: string;
    readonly sha256: string;
  }) => Promise<Response | undefined>;
  readonly brainReadDelay?: () => Promise<void>;
  readonly brainRetryAfterSeconds?: readonly number[];
  readonly creationPendingWhile?: (creates: number) => boolean;
  readonly creationFails?: boolean;
  readonly creationFailsAfterAccept?: boolean;
  readonly deleteStatus?: number;
  readonly deleteRefusedWhilePending?: boolean;
  readonly brainGone?: boolean;
  readonly importSealed?: boolean;
  readonly abortDelay?: () => Promise<void>;
  readonly aliasPreviewRefusal?: { readonly status: number; readonly body: unknown };
  readonly accountDeactivated?: boolean;
  readonly registerRefusal?: () => Response;
  readonly workspaceUsage?: Readonly<
    Record<
      'documentStorage' | 'assetStorage',
      { readonly used: number; readonly limit: number | null }
    >
  >;
  readonly workspaceUsageStatus?: number;
  readonly workspaceUsageLater?: WorkspaceUsageFixture | number;
}

type WorkspaceUsageFixture = NonNullable<FakeCloudOptions['workspaceUsage']>;

const ROOMY_WORKSPACE = {
  documentStorage: { used: 0, limit: 1_000_000_000 },
  assetStorage: { used: 0, limit: 10_000_000_000 },
} as const;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function rateLimitResponse(retryAfterSeconds: number): Response {
  return Response.json(
    {
      code: 'TOO_MANY_REQUESTS',
      message: 'Too Many Requests',
      data: { type: 'urn:openknowledge:error:rate-limited' },
    },
    {
      status: 429,
      headers: { 'retry-after': String(retryAfterSeconds), 'x-request-id': 'req-throttled' },
    },
  );
}

function importRefusal(
  status: number,
  code: string,
  message: string,
  data?: Record<string, unknown>,
  headers: Record<string, string> = {},
): Response {
  return Response.json(
    { code, message, ...(data === undefined ? {} : { data }) },
    { status, headers },
  );
}

const IMPORTS_PATH = `/v1/brains/${BRAIN_ID}/imports/`;
const IMPORT_ROUTE = new RegExp(`^${IMPORTS_PATH}([^/]+)(?:/batches/([0-9]+)|/(asset|seal))?$`);
const IMPORT_CANCELLED = expect.stringMatching(new RegExp(`^DELETE ${IMPORTS_PATH}[^/]+$`));

const LOCAL_MIGRATION_HASHES = migrations.map(({ hash }) => hash);

function createFakeCloud(options: FakeCloudOptions = {}) {
  const log: string[] = [];
  const batches: number[] = [];
  let outOfOrderSent = false;
  let deleted = false;
  let importSealed = options.importSealed === true;
  let workspaceUsageReads = 0;
  let importing = false;
  let accountReads = 0;
  let brainReads = 0;
  let settingsChange: unknown = null;
  let brainName = INPUT.name;
  let brainDescription = '';
  const createKeys: string[] = [];
  let replayRefused = false;
  const createAudiences: unknown[] = [];
  const createBodies: Record<string, unknown>[] = [];
  const aliasPreviews: string[] = [];
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const parsed = new URL(url);
    const method = init.method ?? 'GET';
    const path = parsed.pathname;
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    log.push(`${method} ${path}`);
    if (parsed.origin !== ORIGIN) return new Response('Forbidden', { status: 403 });
    if (path === CLOUD_RELEASE_PATH)
      return options.cloudRelease === undefined
        ? json({ migrationHashes: LOCAL_MIGRATION_HASHES })
        : options.cloudRelease();
    if (path === '/v1/me') {
      const status = options.accountStatusSequence?.[accountReads++] ?? 200;
      if (status === 429) return rateLimitResponse(60);
      if (status !== 200)
        return json(
          {
            code: 'SERVICE_UNAVAILABLE',
            message: 'Unavailable',
            data: { requestId: 'req-outage' },
          },
          status,
        );
      return json({
        id: options.userId?.() ?? OWNER,
        name: 'Owner',
        email: 'owner@example.com',
        image: null,
        imageSource: null,
        createdAt: '2026-01-01T00:00:00.000Z',
        companyDomain: null,
        deactivatedAt: null,
      });
    }
    if (path === '/v1/workspaces' && options.accountDeactivated === true)
      return json(
        {
          code: 'FORBIDDEN',
          message: 'This account was deleted.',
          data: { reason: 'account_deactivated' },
        },
        403,
      );
    if (path === '/v1/workspaces' && (options.workspacesStatus ?? 200) >= 500)
      return json(
        {
          code: 'SERVICE_UNAVAILABLE',
          message: 'The control plane is unavailable',
          data: { requestId: 'req-outage' },
        },
        options.workspacesStatus,
      );
    if (path === '/v1/workspaces')
      return json({
        items: [
          {
            id: 'ws-1',
            name: 'Acme',
            alias: 'acme',
            role: 'member',
            ...answeredWorkspace(
              false,
              options.canManageBilling === true ? ['can_manage_billing'] : [],
              options.brainLimitReached === true,
            ),
          },
          {
            id: 'ws-2',
            name: 'Other',
            alias: 'other',
            role: 'owner',
            ...answeredWorkspace(
              true,
              [
                'can_invite_members',
                'can_manage_members',
                'can_manage_billing',
                'can_update',
                'can_delete',
              ],
              false,
              options.membershipChangeUnsettled === true,
            ),
          },
        ],
        nextCursor: null,
      });
    if (path === '/v1/workspaces/ws-1' && method === 'GET') {
      expect(parsed.searchParams.get('includeUsage')).toBe('true');
      workspaceUsageReads += 1;
      const later = workspaceUsageReads > 1 ? options.workspaceUsageLater : undefined;
      const status = typeof later === 'number' ? later : (options.workspaceUsageStatus ?? 200);
      if (status !== 200)
        return json(
          {
            code: 'SERVICE_UNAVAILABLE',
            message: 'Billing data is unavailable',
            data: { requestId: 'req-usage' },
          },
          status,
        );
      const usage =
        (typeof later === 'object' ? later : undefined) ??
        options.workspaceUsage ??
        ROOMY_WORKSPACE;
      return json({
        id: 'ws-1',
        name: 'Acme',
        alias: 'acme',
        role: 'member',
        ...answeredWorkspace(
          false,
          options.canManageBilling === true ? ['can_manage_billing'] : [],
        ),
        usage: {
          documentStorage: { unit: 'bytes', status: 'within', ...usage.documentStorage },
          assetStorage: { unit: 'bytes', status: 'within', ...usage.assetStorage },
          brainCount: { unit: 'count', used: 1, limit: null, status: 'within' },
        },
      });
    }
    if (path === '/v1/workspaces/ws-1/brains' && method === 'POST') {
      if (options.createRefusal !== undefined) return json({ ...options.createRefusal }, 409);
      if (options.createStatus === 409)
        return json({ code: 'CONFLICT', message: 'alias taken', data: { requestId: 'r' } }, 409);
      expect(body.contentSource).toBe('local_import');
      brainName = body.name;
      brainDescription = body.description ?? '';
      const refuseReplay =
        options.createReplayStatus !== undefined && createKeys.length === 1 && !replayRefused;
      createKeys.push(body.idempotencyKey);
      if (refuseReplay) {
        replayRefused = true;
        if (options.createReplayStatus === 401)
          return json({ code: 'UNAUTHORIZED', message: 'Sign in again.' }, 401);
        if (options.createReplayStatus === 429) return rateLimitResponse(60);
        return json({ message: 'Cloud is busy' }, options.createReplayStatus);
      }
      createAudiences.push(body.audience);
      createBodies.push(body);
      options.onCreated?.(createBodies.length);
      return json(
        {
          kind: 'cloud',
          id: BRAIN_ID,
          brainId: BRAIN_ID,
          workspaceId: 'ws-1',
          name: brainName,
          alias: 'team-notes',
          description: '',
          status: options.creationFails === true ? 'failed' : 'pending',
        },
        201,
      );
    }
    if (path === '/v1/workspaces/ws-1/brain-aliases/preview') {
      const name = parsed.searchParams.get('name') ?? '';
      aliasPreviews.push(name);
      if (options.aliasPreviewRefusal !== undefined)
        return json(options.aliasPreviewRefusal.body, options.aliasPreviewRefusal.status);
      return json({ alias: `${name.toLowerCase().replaceAll(' ', '-')}-2` });
    }
    const other = options.otherBrains?.[path.replace('/v1/brains/', '')];
    if (other !== undefined && method === 'GET') {
      const brainId = path.replace('/v1/brains/', '');
      return json({
        kind: 'cloud',
        id: brainId,
        brainId,
        workspaceId: 'ws-1',
        name: other.name,
        alias: other.name.toLowerCase(),
        description: '',
        status: 'ready',
        origin: `${ORIGIN}/brains/${brainId}`,
      });
    }
    if (path === `/v1/brains/${BRAIN_ID}` && options.brainGone === true)
      return json({ code: 'NOT_FOUND', message: 'Project not found' }, 404);
    if (path === `/v1/brains/${BRAIN_ID}` && method === 'GET') {
      await options.brainReadDelay?.();
      const retryAfter = options.brainRetryAfterSeconds?.[brainReads++];
      if (retryAfter !== undefined) return rateLimitResponse(retryAfter);
      const pending = options.creationPendingWhile?.(createKeys.length) ?? false;
      return json({
        kind: 'cloud',
        id: BRAIN_ID,
        brainId: BRAIN_ID,
        workspaceId: 'ws-1',
        name: brainName,
        alias: 'team-notes',
        description: brainDescription,
        ...(options.creationFails === true || options.creationFailsAfterAccept === true
          ? { status: 'failed' }
          : pending
            ? { status: 'pending' }
            : { status: 'ready', origin: BRAIN_URL }),
      });
    }
    if (path === `/v1/brains/${BRAIN_ID}` && method === 'PATCH') {
      brainName = body.name;
      if (body.description !== undefined) brainDescription = body.description;
      return json({
        brainId: BRAIN_ID,
        workspaceId: 'ws-1',
        name: brainName,
        alias: INPUT.alias,
      });
    }
    if (path === `/v1/brains/${BRAIN_ID}` && method === 'DELETE') {
      expect(parsed.searchParams.has('revision')).toBe(false);
      expect(parsed.searchParams.get('expectedWorkspaceId')).toBe('ws-1');
      const refusedWhilePending =
        options.deleteRefusedWhilePending === true &&
        (options.creationPendingWhile?.(createKeys.length) ?? false);
      if (refusedWhilePending)
        return json({ code: 'CONFLICT', message: 'Brain is setting up' }, 409);
      if (options.deleteStatus !== undefined && options.deleteStatus >= 400)
        return json(
          {
            code: 'CONFLICT',
            message: 'Brain access is blocked',
          },
          options.deleteStatus,
        );
      deleted = true;
      return json({ brainId: BRAIN_ID });
    }
    if (
      path.startsWith(`/v1/brains/${BRAIN_ID}/`) &&
      !path.startsWith(IMPORTS_PATH) &&
      !importSealed
    )
      return new Response(
        JSON.stringify({ code: 'brain-importing', message: 'This brain is still being set up' }),
        { status: 503, headers: { 'content-type': 'application/json', 'retry-after': '5' } },
      );
    if (path === `/v1/brains/${BRAIN_ID}/settings` && method === 'PATCH') {
      settingsChange = body;
      return json({
        settings: {
          'validation.links': {
            value: 'on',
            source: 'chosen',
            capabilities: { change: { allowed: true, reasons: [] } },
          },
          'content.attachmentFolderPath': {
            value: './{{filename}}.assets',
            source: 'default',
            capabilities: { change: { allowed: true, reasons: [] } },
          },
        },
      });
    }
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer import-api-token');
    const route = IMPORT_ROUTE.exec(path);
    if (route === null)
      return importRefusal(404, 'NOT_FOUND', 'No import route has this path', {
        type: 'urn:openknowledge:error:not-found',
      });
    const [, , batchSegment, step] = route;
    if (batchSegment !== undefined && method === 'PUT') {
      const batchNumber = Number(batchSegment);
      expect(body.batch).not.toHaveProperty('seq');
      await options.batchDelay?.();
      if (options.outOfOrderOnce && !outOfOrderSent && batchNumber === 2) {
        outOfOrderSent = true;
        return importRefusal(409, 'IMPORT_BATCH_OUT_OF_ORDER', 'Batches must arrive in order', {
          expectedBatchNumber: 3,
          batches: 3,
        });
      }
      batches.push(batchNumber);
      return json({ nextBatchNumber: batchNumber + 1 });
    }
    if (step === 'asset' && method === 'PUT') {
      const relPath = parsed.searchParams.get('path');
      const sha256 = new Headers(init.headers).get('openknowledge-sha256');
      if (relPath === null || sha256 === null)
        return importRefusal(400, 'BAD_REQUEST', 'The path query parameter is required', {
          type: 'urn:openknowledge:error:invalid-request',
        });
      const answer = await options.assetGate?.({ relPath, sha256 });
      return answer ?? json({ path: 'images/diagram.png', sha256: 'd'.repeat(64), deduped: false });
    }
    if (step === 'seal' && method === 'POST') {
      expect(body.expectedDigest).toBe(RECEIPT.digest);
      if (options.sealMismatch)
        return importRefusal(409, 'IMPORT_RECEIPT_MISMATCH', 'mismatch', {
          receipt: { ...RECEIPT, digest: 'f'.repeat(64), documents: [RECEIPT.documents[0]] },
        });
      importSealed = true;
      return json({
        status: 'sealed',
        receipt: RECEIPT,
        assets: 1,
        assetRecords: [{ path: 'images/diagram.png', assetId: 'asset-1' }],
      });
    }
    if (step === undefined && batchSegment === undefined && method === 'PUT') {
      if (options.registerRefusal !== undefined) return options.registerRefusal();
      const status = importing ? 200 : 201;
      importing = true;
      return json({ status: 'importing', nextBatchNumber: 1, ownerPrincipalId: OWNER }, status);
    }
    if (step === undefined && batchSegment === undefined && method === 'DELETE') {
      await options.abortDelay?.();
      if (options.importSealed === true)
        return importRefusal(409, 'IMPORT_ALREADY_SEALED', "This brain's import is already sealed");
      if (!importing)
        return importRefusal(404, 'NOT_FOUND', 'This brain holds no import with this ID', {
          resource: 'import',
          type: 'urn:openknowledge:error:import-not-found',
        });
      importing = false;
      return json({ status: 'canceled', nextBatchNumber: 1 });
    }
    return new Response('Method not allowed', { status: 405 });
  };
  return {
    fetch,
    log,
    batches,
    createKeys,
    createAudiences,
    createBodies,
    aliasPreviews,
    get deleted() {
      return deleted;
    },
    get settingsChange() {
      return settingsChange;
    },
  };
}

type SeedOutcome = Pick<
  ConvertHostResults['seed'],
  'held' | 'holdsNotCarried' | 'notConnected' | 'stranded'
>;

interface RigOptions extends FakeCloudOptions {
  readonly journalText?: string | null;
  readonly writeJournal?: (text: string) => void;
  readonly inventory?: ConvertInventory | Error;
  readonly retire?: RetireOutcome | readonly RetireOutcome[];
  readonly conversion?: 'converted' | null;
  readonly bound?: readonly string[];
  readonly otherApp?: Readonly<
    Record<string, NonNullable<ReturnType<CloudConvertCoordinatorDeps['otherAppSyncing']>>>
  >;
  readonly signedIn?: boolean | Error;
  readonly window?: ConvertWindowBrain | null;
  readonly exported?: ConvertExportSummary;
  readonly seedHeld?: readonly string[];
  readonly seedHoldsNotCarried?: readonly string[];
  readonly seedNotConnected?: CloudConvertWaiting;
  readonly seedStranded?: CloudConvertWaiting;
  readonly seedOutcomes?: readonly SeedOutcome[];
  readonly seedFailures?: number;
  readonly opens?: readonly CloudOpenResult[];
  readonly missing?: readonly string[];
  readonly clearFails?: Error | readonly (Error | null)[];
  readonly convertedMarkFails?: Error;
  readonly markedBy?: string;
  readonly markerState?: 'converting' | 'converted';
  readonly readConversionDelay?: (project: ConvertBrainRef) => Promise<void> | undefined;
  readonly launcherOrigin?: string;
  readonly cloud?: ReturnType<typeof createFakeCloud>;
}

interface LogRecord {
  readonly level: 'info' | 'warn';
  readonly message: string;
  readonly payload: Record<string, unknown>;
}

function createRig(options: RigOptions = {}) {
  const logs: LogRecord[] = [];
  let retires = 0;
  let opens = 0;
  let clears = 0;
  let uuids = 0;
  let seedFailures = options.seedFailures ?? 0;
  let seeds = 0;
  const seedOutcome = (): SeedOutcome =>
    options.seedOutcomes?.[seeds++] ?? {
      held: options.seedHeld ?? [],
      holdsNotCarried: options.seedHoldsNotCarried ?? [],
      notConnected: options.seedNotConnected ?? [],
      stranded: options.seedStranded ?? [],
    };
  const removedDirs: string[] = [];
  const exportRemoved = Promise.withResolvers<void>();
  const cloud = options.cloud ?? createFakeCloud(options);
  const calls: string[] = [];
  const hostRequests: ConvertHostRequest[] = [];
  let journalText: string | null = options.journalText ?? null;
  let markedBy = options.markedBy ?? (options.conversion === 'converted' ? 'old' : null);
  let time = 1_800_000_000_000;
  const window: ConvertWindowBrain | null =
    options.window === undefined
      ? {
          windowId: WINDOW,
          brainId: localBrain(1).brainId,
          projectPath: '/work/notes',
          lockDir: '/work/notes/.openknowledge/local',
          project: BRAIN,
        }
      : options.window;
  const host = (): ConvertHostClient => ({
    async request(request) {
      hostRequests.push(request);
      calls.push(`host:${request.kind}${request.kind === 'mark' ? `:${request.state}` : ''}`);
      switch (request.kind) {
        case 'inventory':
          if (options.inventory instanceof Error) throw options.inventory;
          return (options.inventory ?? inventory()) as never;
        case 'owner-ids':
          return { ids: [LOCAL_ID] } as never;
        case 'mark':
          if (request.state === 'converted' && options.convertedMarkFails !== undefined)
            throw options.convertedMarkFails;
          markedBy = request.attemptId;
          return null as never;
        case 'clear': {
          const failure =
            options.clearFails instanceof Error
              ? options.clearFails
              : options.clearFails?.[clears++];
          if (failure) throw failure;
          markedBy = null;
          return null as never;
        }
        case 'read-conversion':
          await options.readConversionDelay?.(request.project);
          return (
            markedBy === null
              ? null
              : {
                  state: options.markerState ?? 'converted',
                  projectUrl: BRAIN_URL,
                  cloudProjectId: BRAIN_ID,
                  attemptId: markedBy,
                }
          ) as never;
        case 'export':
          expect(request.ownerLocalIds).toEqual([LOCAL_ID]);
          return (options.exported ?? EXPORTED) as never;
        case 'expected-receipt':
          expect(request.ownerSubject).toBe(OWNER);
          return RECEIPT as never;
        case 'seed':
          expect(request.workspaceId).toBe(BRAIN_ID);
          if (seedFailures > 0) {
            seedFailures--;
            throw new Error('The seed stopped part way.');
          }
          expect(request.assets).toEqual(
            (options.exported ?? EXPORTED).attachments.map((attachment) => ({
              relPath: attachment.relPath,
              assetId: attachment.relPath === 'images/diagram.png' ? 'asset-1' : null,
              sha256: attachment.sha256,
              byteLength: attachment.size,
            })),
          );
          return {
            seededDocuments: 2,
            seededAssets: request.assets.length,
            changedDocuments: 0,
            ...seedOutcome(),
          } as never;
        default:
          return null as never;
      }
    },
    dispose() {},
  });
  const showRecoveredBrain = vi
    .fn<CloudConvertCoordinatorDeps['showRecoveredBrain']>()
    .mockResolvedValue(undefined);
  const deps: CloudConvertCoordinatorDeps = {
    showRecoveredBrain,
    logger: {
      info: (payload, message) => logs.push({ level: 'info', message, payload }),
      warn: (payload, message) => logs.push({ level: 'warn', message, payload }),
    },
    holdLocalBrain: async () => ({ release: () => {} }),
    windowProject: (id) => (window !== null && id === window.windowId ? window : null),
    shownBrainPath: (id) => (window !== null && id === window.windowId ? window.projectPath : null),
    cloudOrigin: () => options.launcherOrigin ?? ORIGIN,
    apiToken: async () => {
      if (options.signedIn instanceof Error) throw options.signedIn;
      return options.signedIn === false
        ? null
        : { accessToken: 'api-token', expiresAt: time + 600_000, issuer: ISSUER };
    },
    apiTokenForProject: async (brainUrl) => {
      expect(brainUrl).toBe(BRAIN_URL);
      return { accessToken: 'import-api-token', expiresAt: time + 600_000 };
    },
    fetch: cloud.fetch,
    host,
    retire: async () => {
      calls.push('retire');
      const outcomes = options.retire;
      if (Array.isArray(outcomes)) return outcomes[retires++] ?? outcomes.at(-1);
      return outcomes ?? { kind: 'retired', clean: true, phaseErrors: [] };
    },
    boundFolders: () => options.bound ?? [],
    otherAppSyncing: (folder) => options.otherApp?.[folder],
    realpath: (path) => path,
    openCloudBrain: async (url, windowId) => {
      calls.push(`open:${url}:${windowId}`);
      return options.opens?.[opens++] ?? { ok: true, projectUrl: url };
    },
    bindingTarget: async (_brainUrl, folder) => ({
      stateDir: '/state/dir',
      workspaceId: BRAIN_ID,
      folder,
    }),
    bindPrepared: async ({ folder, attemptId }) => {
      calls.push(`bind:${folder}:${attemptId.length > 0}`);
      return { ok: true, folder };
    },
    closeWindow: async (id) => {
      calls.push(`close-window:${id}`);
    },
    reopenLocalBrain: async (source, recipient) => {
      if (markedBy !== null)
        throw new BrainConvertedError(source.projectPath, {
          state: 'converting',
          projectUrl: BRAIN_URL,
          cloudProjectId: BRAIN_ID,
          attemptId: markedBy,
          at: '2026-12-12T00:00:00.000Z',
        });
      calls.push(
        `reopen:${source.projectPath}:${recipient === 'folder' ? null : source.windowId}:${source.project.kind}`,
      );
      calls.push(`recipient:${recipient}`);
    },
    forgetLocalRecent: (path) => {
      calls.push(`forget:${path}`);
    },
    journal: createConversionJournal({
      read: () => journalText,
      write: (text) => {
        options.writeJournal?.(text);
        journalText = text;
      },
    }),
    readBytes: async () => new Uint8Array([1, 2, 3]),
    readText: async (path) =>
      path.endsWith('manifest.json')
        ? JSON.stringify({ formatVersion: 2 })
        : JSON.stringify({ kind: 'document', records: [] }),
    makeTempDir: async () => '/tmp/out',
    removeDir: async (path) => {
      removedDirs.push(path);
      exportRemoved.resolve();
    },
    pathExists: (path) => !(options.missing ?? []).includes(path),
    sleep: async (ms) => {
      time += ms;
    },
    now: () => time,
    randomUUID: () => `33333333-3333-4333-8333-${String(++uuids).padStart(12, '3')}`,
  };
  const coordinator = createCloudConvertCoordinator(deps);
  const event = { sender: { id: WINDOW } } as IpcMainInvokeEvent;
  async function settle(): Promise<CloudConvertStatus> {
    for (let index = 0; index < 500; index++) {
      const status = coordinator.status(event);
      if (
        status &&
        !['preparing', 'creating', 'uploading', 'checking', 'connecting'].includes(status.stage)
      )
        return status;
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    throw new Error('conversion did not settle');
  }
  return {
    cloud,
    calls,
    hostRequests,
    showRecoveredBrain,
    deps,
    coordinator,
    event,
    settle,
    logs,
    removedDirs,
    exportRemoved: exportRemoved.promise,
    get journalText() {
      return journalText;
    },
  };
}

function localMoveWindows(folder: string) {
  const landing = landingRig();
  const brain = localBrain(1);
  const originId = landing.core.openNewWindow();
  landing.report(originId, { kind: 'brain', brain, name: 'Notes' });
  const origin = landing.registry.windows()[0];
  const other = landing.core.openWindowAt({ kind: 'brain', brain });
  landing.report(other, { kind: 'brain', brain, name: 'Notes' });
  const moves = createMoveWindows({
    translate: vi.fn(),
    showMessageBox: vi.fn(),
    firstWindowShown: async () => {},
    windowByContents: (id) => {
      const entry = landing.registry.byWebContents(id);
      if (!entry) return undefined;
      const lifecycle = new EventEmitter();
      const close = () => {
        landing.destroy(entry.id);
        landing.close(entry.id);
        lifecycle.emit('closed');
      };
      return {
        ...entry,
        window: {
          close,
          destroy: close,
          once: lifecycle.once.bind(lifecycle),
          isDestroyed: entry.window.isDestroyed,
        },
      };
    },
    shownBrainFolder: () => ({ brain, folder }),
    recentBrains: () => [{ brain }],
    brainFolder: () => folder,
    forgetBrain: vi.fn(),
    land: landing.core.land,
    landIn: landing.core.landIn,
    routeLink: (link) => {
      if (link.kind !== 'folder' || link.folder !== folder)
        throw new Error('Unexpected recovery link');
      landing.core.land({ kind: 'brain', brain });
    },
  });
  return { landing, brain, moves, origin };
}

const FOLDER_HELD = Object.assign(
  new Error("Refusing to bind '/work/notes': already held by another daemon (pid 4242)."),
  { name: 'FolderLockedError' },
);

describe('local recovery on move dismissal', () => {
  test.each([
    { ending: 'stopped', problem: null },
    { ending: 'failed', problem: 'receipt-mismatch' },
    { ending: 'needs-attention', problem: 'local-busy' },
  ] as const)(
    'returns the local brain to the initiating window after a move that ended as $ending',
    async ({ ending, problem }) => {
      const folder = await mkdtemp(join(tmpdir(), 'ok-move-recovery-'));
      onTestFinished(() => rm(folder, { recursive: true, force: true }));
      const manifestFile = join(folder, 'manifest.json');
      const batchFile = join(folder, 'batch.json');
      await writeFile(manifestFile, JSON.stringify({ formatVersion: 2 }));
      await writeFile(batchFile, JSON.stringify({ kind: 'document', records: [] }));
      const { landing, brain, moves, origin } = localMoveWindows(folder);
      const event = { sender: { id: origin.webContentsId } } as IpcMainInvokeEvent;
      const rig = createRig({
        exported: { ...EXPORTED, manifestFile, batchFiles: [batchFile], attachments: [] },
        sealMismatch: ending === 'failed',
        ...(ending === 'needs-attention' ? { convertedMarkFails: FOLDER_HELD } : {}),
        batchDelay: async () => {
          if (ending === 'stopped') await desktop.stop(event);
        },
      });
      const host = vi
        .spyOn(hostClient, 'createConvertHostClient')
        .mockImplementation(rig.deps.host);
      onTestFinished(() => host.mockRestore());
      const retire = vi.spyOn(localServer, 'retireLocalServer').mockImplementation(rig.deps.retire);
      onTestFinished(() => retire.mockRestore());
      const fetch = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementation((url, init) => rig.cloud.fetch(String(url), init ?? {}));
      onTestFinished(() => fetch.mockRestore());
      const desktop = createDesktopConvertCoordinator({
        ...moves,
        frontDoor: createRemoteAccountAuth(async () => ({
          kind: 'token',
          token: {
            accessToken: 'import-api-token',
            expiresAt: Number.MAX_SAFE_INTEGER,
            issuer: ISSUER,
            clientId: 'test',
          },
        })),
        logger: { ...rig.deps.logger, error: vi.fn(), debug: vi.fn() },
        boundFolders: () => [],
        otherAppSyncing: () => undefined,
        cloudOrigin: () => ORIGIN,
        readServerLock: vi.fn(),
        bindingTarget: rig.deps.bindingTarget,
        bindPrepared: rig.deps.bindPrepared,
        userDataDir: folder,
        forkHost: vi.fn(),
      });

      expect(await desktop.start(event, INPUT)).toMatchObject({ ok: true });
      await expect.poll(() => desktop.status(event)).toMatchObject({ stage: ending, problem });
      expect(rig.calls).toContain('retire');
      expect(
        rig.cloud.log.filter((entry) => entry.startsWith(`DELETE ${IMPORTS_PATH}`)),
      ).toHaveLength(ending === 'needs-attention' ? 0 : 1);
      expect(origin.window.isDestroyed()).toBe(false);

      await desktop.dismiss(event);

      expect(await rig.deps.host().request({ kind: 'read-conversion', project: BRAIN })).toBeNull();
      expect({
        originStillOpen: !origin.window.isDestroyed(),
        recovered: landing.sent().at(-1),
      }).toMatchObject({
        originStillOpen: true,
        recovered: { id: origin.id, target: { kind: 'brain', brain } },
      });
    },
  );
});

describe('cloud convert coordinator', () => {
  test('conversion carries the brain root into the prepared folder binding', async () => {
    const rig = createRig({
      window: {
        windowId: WINDOW,
        brainId: localBrain(1).brainId,
        projectPath: '/work/notes',
        lockDir: '/work/notes/.openknowledge/local',
        project: { ...BRAIN, contentDir: '/work/notes/docs' },
      },
    });
    const bind = vi.spyOn(rig.deps, 'bindPrepared');
    onTestFinished(() => bind.mockRestore());
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null });
    expect(bind).toHaveBeenCalledWith(
      expect.objectContaining({ folder: '/work/notes/docs', projectDir: '/work/notes' }),
    );
  });

  test.each([
    [
      'unreadable',
      'SYNTHETIC_PRIVATE_DETAIL /personal/notes',
      'The cloud brain is ready, but the folder could not start syncing. The brain root could not be checked. Restore access to the brain folder and try again.',
    ],
    [
      undefined,
      'The brain root could not be checked. Restore access to the brain folder and try again.',
      'The cloud brain is ready, but the folder could not start syncing (error).',
    ],
    [
      'future-reason',
      'SYNTHETIC_PRIVATE_DETAIL /personal/notes',
      'The cloud brain is ready, but the folder could not start syncing (error).',
    ],
  ])(
    'a prepared binding refusal selects local guidance by policy reason: %s',
    async (policyRootFailure, message, expected) => {
      const rig = createRig();
      const refusal = { ok: false as const, reason: 'error' as const, message };
      Reflect.set(refusal, 'policyRootFailure', policyRootFailure);
      rig.deps.bindPrepared = async () => refusal;
      await rig.coordinator.start(rig.event, INPUT);
      expect(await rig.settle()).toMatchObject({
        stage: 'needs-attention',
        problem: 'unexpected',
        message: expected,
      });
    },
  );

  test.each([
    ['INSUFFICIENT_ROLE', 403, false, 'brain-action-permission', 0],
    ['DOCUMENT_SHARE_ONLY', 403, false, 'brain-action-permission', 0],
    ['WORKSPACE_READ_ONLY', 409, false, 'workspace-read-only', 0],
    ['BRAIN_ACTION_SUPERSEDED', 403, false, 'brain-action-superseded', 0],
    ['BRAIN_ACTION_STALE', 503, true, 'brain-action-stale', 4],
    ['BRAIN_REOPENING', 409, true, 'unexpected', 4],
    ['REQUEST_TIMEOUT', 408, true, 'unexpected', 4],
    ['STORAGE_ERROR', 503, false, 'cloud-unavailable', 0],
    ['STORAGE_ERROR', 503, true, 'cloud-unavailable', 4],
    ['STORAGE_FULL', 507, false, 'cloud-unavailable', 0],
    ['INTERNAL_SERVER_ERROR', 500, false, 'cloud-unavailable', 0],
  ] as const)(
    'import %s (%i) retries only with Retry-After=%s and retains brain guidance',
    async (code, status, retryAfter, problem, retries) => {
      const rig = createRig();
      const fetch = rig.deps.fetch;
      let attempts = 0;
      const delays: number[] = [];
      const fetchImport: CloudConvertCoordinatorDeps['fetch'] = async (url, init) => {
        const route = IMPORT_ROUTE.exec(new URL(url).pathname);
        if (
          init.method === 'PUT' &&
          route !== null &&
          route[2] === undefined &&
          route[3] === undefined
        ) {
          attempts++;
          return importRefusal(
            status,
            code,
            'Ask a project Owner for access.',
            undefined,
            retryAfter ? { 'retry-after': '5' } : {},
          );
        }
        return fetch(url, init);
      };
      Object.assign(rig.deps, {
        fetch: fetchImport,
        sleep: async (ms: number) => {
          delays.push(ms);
        },
      });
      await rig.coordinator.start(rig.event, INPUT);
      const result = await rig.settle();
      expect(result.problem).toBe(problem);
      expect(result.message).toContain('Ask a project Owner');
      expect(attempts).toBe(retries + 1);
      expect(delays).toHaveLength(retries);
      expect(delays.every((ms) => ms >= 5000)).toBe(true);
    },
  );

  test('preview reports the account, creatable workspaces and what moves', async () => {
    const rig = createRig();
    const preview = await rig.coordinator.preview(rig.event, false);
    expect(preview).toMatchObject({
      ok: true,
      projectName: 'notes',
      projectKind: 'folder',
      folder: '/work/notes',
      account: { email: 'owner@example.com', origin: ORIGIN },
      blockers: [],
    });
    if (!preview.ok) throw new Error('preview failed');
    expect(
      preview.workspaces.map((workspace) => [
        workspace.alias,
        workspace.canCreate,
        workspace.readOnly,
      ]),
    ).toEqual([
      ['acme', true, false],
      ['other', false, true],
    ]);
    expect(preview.moves.find((move) => move.key === 'history')?.count).toBe(5);
    expect(preview.moves.find((move) => move.key === 'settings')?.count).toBe(1);
  });

  test('preview still reports a read-only workspace as read-only while a membership change in it is being applied', async () => {
    const rig = createRig({ membershipChangeUnsettled: true });
    const preview = await rig.coordinator.preview(rig.event, false);
    if (!preview.ok) throw new Error('preview failed');
    expect(
      preview.workspaces.map((workspace) => [
        workspace.alias,
        workspace.canCreate,
        workspace.readOnly,
      ]),
    ).toEqual([
      ['acme', true, false],
      ['other', false, true],
    ]);
  });

  test.each([
    {
      who: 'can manage billing',
      canManageBilling: true,
      billing: { access: 'manage', url: `${ORIGIN}/~/workspaces/ws-1/settings/billing` },
    },
    { who: 'cannot manage billing', canManageBilling: false, billing: { access: 'none' } },
  ])(
    "preview marks a workspace at its plan's brain limit for someone who $who",
    async ({ canManageBilling, billing }) => {
      const rig = createRig({ brainLimitReached: true, canManageBilling });
      const preview = await rig.coordinator.preview(rig.event, false);
      if (!preview.ok) throw new Error('preview failed');
      expect(
        preview.workspaces.map((workspace) => [
          workspace.alias,
          workspace.canCreate,
          workspace.brainLimit,
        ]),
      ).toEqual([
        ['acme', false, { billing }],
        ['other', false, undefined],
      ]);
    },
  );

  test('preview lists pages that sync as read-only files right after the documents', async () => {
    const rig = createRig({
      inventory: inventory({
        readOnlyPages: { count: 2, examples: ['huge.md', 'notes/big.md'] },
      }),
    });
    const preview = await rig.coordinator.preview(rig.event, false);
    if (!preview.ok) throw new Error('preview failed');
    expect(preview.moves.slice(0, 2)).toEqual([
      { key: 'documents', count: 2 },
      { key: 'read-only-pages', count: 2, examples: ['huge.md', 'notes/big.md'] },
    ]);
  });

  test('preview refuses windows that are not local brains and asks for sign-in', async () => {
    expect(
      await createRig({ window: null }).coordinator.preview(
        { sender: { id: WINDOW } } as IpcMainInvokeEvent,
        false,
      ),
    ).toEqual({
      ok: false,
      reason: 'not-local-project',
    });
    const signedOut = createRig({ signedIn: false });
    expect(await signedOut.coordinator.preview(signedOut.event, false)).toEqual({
      ok: false,
      reason: 'sign-in-required',
    });
  });

  test('preview whose sign-in the server refused for a deleted account says so, and any other refused sign-in stays a plain failure', async () => {
    const deleted = createRig({
      signedIn: new CloudAuthError('account-deactivated', 'This account was deleted.'),
    });
    expect(await deleted.coordinator.preview(deleted.event, true)).toEqual({
      ok: false,
      reason: 'account-deactivated',
      message: 'This account was deleted.',
    });
    const refused = createRig({ signedIn: new CloudAuthError('sign-in-failed', 'nope') });
    expect(await refused.coordinator.preview(refused.event, true)).toEqual({
      ok: false,
      reason: 'sign-in-failed',
      message: 'nope',
    });
  });

  test('preview refused because the account was deleted while its sign-in still held says so', async () => {
    const rig = createRig({ accountDeactivated: true });
    expect(await rig.coordinator.preview(rig.event, false)).toMatchObject({
      ok: false,
      reason: 'account-deactivated',
    });
  });

  test('preview of a folder whose first open still holds its import says so instead of calling the brain unavailable, and logs it below warn', async () => {
    const held = new LocalBrainHeldByOpenError('/work/notes');
    const rig = createRig({ inventory: held });
    expect(await rig.coordinator.preview(rig.event, false)).toEqual({
      ok: false,
      reason: 'held-by-open',
    });
    expect(rig.logs).toEqual([
      {
        level: 'info',
        message: 'cloud.convert.preview-held-by-open',
        payload: { folder: '/work/notes', err: held.message },
      },
    ]);
  });

  test('a preview with waiting pages shows them and logs how many pages wait under each cause, without naming any page or calling the preview blocked', async () => {
    const items = ['notes/plan.md', 'notes/secret-roadmap.md'];
    const waiting = [
      { cause: 'file-changed', paths: ['notes/plan.md'] },
      { cause: 'not-utf8', paths: ['notes/secret-roadmap.md'] },
    ] as const;
    const rig = createRig({ inventory: inventory({ waiting }) });
    expect(await rig.coordinator.preview(rig.event, false)).toMatchObject({
      ok: true,
      blockers: [],
      waiting,
    });
    const logged = rig.logs.filter((log) => log.message.startsWith('cloud.convert.preview-'));
    expect(logged).toEqual([
      {
        level: 'info',
        message: 'cloud.convert.preview-waiting',
        payload: {
          waiting: [
            { cause: 'file-changed', count: 1 },
            { cause: 'not-utf8', count: 1 },
          ],
        },
      },
    ]);
    for (const item of items) expect(JSON.stringify(logged)).not.toContain(item);
  });

  test('a blocked preview logs how many items each blocker holds, without naming any item', async () => {
    const items = ['notes/Plan.md', 'notes/plan.mdx'];
    const rig = createRig({
      inventory: inventory({ blockers: [{ reason: 'name-collision', items }] }),
    });
    expect(await rig.coordinator.preview(rig.event, false)).toMatchObject({
      ok: true,
      blockers: [{ reason: 'name-collision', items }],
    });
    const logged = rig.logs.filter((log) => log.message.startsWith('cloud.convert.preview-'));
    expect(logged).toEqual([
      {
        level: 'info',
        message: 'cloud.convert.preview-blocked',
        payload: { blockers: [{ reason: 'name-collision', count: 2 }] },
      },
    ]);
    for (const item of items) expect(JSON.stringify(logged)).not.toContain(item);
  });

  test('preview blocks a folder that is already synced and reports an already converted brain', async () => {
    const synced = createRig({ bound: ['/work/notes'] });
    const preview = await synced.coordinator.preview(synced.event, false);
    expect(preview.ok && preview.blockers).toEqual([
      { reason: 'folder-already-synced', items: ['/work/notes'] },
    ]);
    const converted = createRig({ conversion: 'converted' });
    expect(await converted.coordinator.preview(converted.event, false)).toEqual({
      ok: false,
      reason: 'already-converted',
    });
  });

  test('a folder the openknowledge command-line tool syncs is blocked at preview, naming the tool, the folder it links, the brain it links it to and the command that stops it, and start makes no cloud brain', async () => {
    const rig = createRig({
      otherApp: {
        '/work/notes': {
          channel: 'stable',
          folder: '/work',
          projectUrl: 'https://cloud.example.com/brains/terminal-notes',
        },
      },
    });
    const preview = await rig.coordinator.preview(rig.event, false);
    expect(preview.ok && preview.blockers).toEqual([
      {
        reason: 'folder-synced-by-other-app',
        items: ['/work'],
        otherApp: {
          kind: 'command-line-tool',
          command: 'openknowledge',
          brainUrl: 'https://cloud.example.com/brains/terminal-notes',
          stopCommand:
            'openknowledge folder-sync off --brain https://cloud.example.com/brains/terminal-notes',
        },
      },
    ]);

    expect(await rig.coordinator.start(rig.event, INPUT)).toEqual({ ok: false, reason: 'blocked' });
    expect(rig.cloud.log.filter((line) => line.startsWith('POST'))).toEqual([]);
  });

  test.each([
    ['beta', 'OpenKnowledge Beta', 'openknowledge-beta'],
    ['cloud', 'OpenKnowledge Cloud', 'openknowledge-cloud'],
    ['dev', 'OpenKnowledge Dev', 'openknowledge-dev'],
  ] as const)(
    'a folder the %s desktop app syncs is blocked at preview, naming %s and the command that stops it',
    async (channel, name, command) => {
      const rig = createRig({
        otherApp: {
          '/work/notes': {
            channel,
            folder: '/work/notes',
            projectUrl: 'https://cloud.example.com/brains/app-notes',
          },
        },
      });
      const preview = await rig.coordinator.preview(rig.event, false);
      expect(preview.ok && preview.blockers).toEqual([
        {
          reason: 'folder-synced-by-other-app',
          items: ['/work/notes'],
          otherApp: {
            kind: 'app',
            name,
            brainUrl: 'https://cloud.example.com/brains/app-notes',
            stopCommand: `${command} folder-sync off --brain https://cloud.example.com/brains/app-notes`,
          },
        },
      ]);
    },
  );

  test('a folder this app already syncs reads as already synced here, not as another app', async () => {
    const rig = createRig({
      bound: ['/work/notes'],
      otherApp: {
        '/work/notes': {
          channel: 'stable',
          folder: '/work/notes',
          projectUrl: 'https://cloud.example.com/brains/terminal-notes',
        },
      },
    });
    const preview = await rig.coordinator.preview(rig.event, false);
    expect(preview.ok && preview.blockers).toEqual([
      { reason: 'folder-already-synced', items: ['/work/notes'] },
    ]);
  });

  test('conversion preserves the owner without requiring a local identity claim', async () => {
    const rig = createRig();
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null });
    expect(rig.cloud.log).not.toContain('POST /v1/me/former-ids');
    expect(rig.hostRequests.find((request) => request.kind === 'export')).toMatchObject({
      ownerLocalIds: [LOCAL_ID],
    });
  });

  test('a full conversion creates, uploads, verifies, connects the folder and shows the cloud brain in the window that ran it', async () => {
    const rig = createRig();
    const started = await rig.coordinator.start(rig.event, INPUT);
    expect(started).toEqual({ ok: true, attemptId: '33333333-3333-4333-8333-333333333331' });
    const status = await rig.settle();
    expect(status).toMatchObject({ stage: 'ready', problem: null, projectUrl: BRAIN_URL });
    expect(rig.cloud.batches).toEqual([1, 2, 3]);
    expect(rig.cloud.deleted).toBe(false);
    expect(rig.cloud.settingsChange).toEqual({ set: { 'validation.links': 'on' } });
    expect(
      rig.cloud.log.filter((entry) => entry.endsWith(`/v1/brains/${BRAIN_ID}/settings`)),
    ).toEqual([`PATCH /v1/brains/${BRAIN_ID}/settings`]);
    const order = rig.calls.filter((call) => call !== 'host:inventory');
    expect(order).toEqual([
      'host:owner-ids',
      'retire',
      'host:mark:converting',
      'host:export',
      'host:expected-receipt',
      'host:mark:converted',
      `forget:/work/notes`,
      `open:${BRAIN_URL}:${WINDOW}`,
      'host:seed',
      'bind:/work/notes:true',
    ]);
    expect(rig.cloud.log).not.toContain('POST /v1/me/former-ids');
    expect(rig.deps.journal.findConverted(BRAIN_URL)?.project.contentDir).toBe('/work/notes');
    expect(rig.hostRequests.find((request) => request.kind === 'seed')).toMatchObject({
      localOnly: ['media/huge.zip'],
      keptAttachments: [],
    });
  });

  test('a moved brain keeps the description it has on this computer, and one without a description sends none', async () => {
    const described = createRig({
      inventory: inventory({ projectDescription: 'Bird counts from the north ridge' }),
    });
    await described.coordinator.start(described.event, INPUT);
    expect(await described.settle()).toMatchObject({ stage: 'ready', problem: null });
    expect(described.cloud.createBodies.map((body) => body.description)).toEqual([
      'Bird counts from the north ridge',
    ]);

    const plain = createRig({ inventory: inventory({ projectDescription: '' }) });
    await plain.coordinator.start(plain.event, INPUT);
    expect(await plain.settle()).toMatchObject({ stage: 'ready', problem: null });
    expect(plain.cloud.createBodies).toHaveLength(1);
    expect(plain.cloud.createBodies[0]).not.toHaveProperty('description');
  });

  test('a move logs how many batches, attachments and bytes each upload step handled', async () => {
    const rig = createRig();
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null });

    const steps = rig.logs
      .filter((record) => record.message === 'cloud.convert.step')
      .map(({ payload: { attemptId: _attemptId, ...counts } }) => counts);
    expect(steps).toEqual([
      { step: 'exported', batches: 3, attachments: 1, attachmentBytes: 3, folderSyncFiles: 0 },
      { step: 'pages-sent', batches: 3 },
      { step: 'attachments-sent', attachments: 1, attachmentBytes: 3 },
      { step: 'sealed', attachments: 1 },
    ]);
  });

  test('a finished move stops answering the window that ran it once that window shows another local brain', async () => {
    const rig = createRig();
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready' });

    Object.assign(rig.deps, { shownBrainPath: () => null });
    expect(rig.coordinator.status(rig.event)).toMatchObject({ stage: 'ready' });

    Object.assign(rig.deps, {
      windowProject: () => ({
        windowId: WINDOW,
        brainId: localBrain(1).brainId,
        projectPath: '/work/other',
        lockDir: '/work/other/.openknowledge/local',
        project: { ...BRAIN, projectDir: '/work/other', contentDir: '/work/other' },
      }),
      shownBrainPath: () => '/work/other',
    });
    expect(rig.coordinator.status(rig.event)).toBeNull();
  });

  test('a move answers a window that did not run it only while that window shows the brain being moved', async () => {
    const rig = createRig();
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready' });
    const other = { sender: { id: WINDOW + 1 } } as IpcMainInvokeEvent;
    const remembered: ConvertWindowBrain = {
      windowId: WINDOW + 1,
      brainId: localBrain(1).brainId,
      projectPath: '/work/notes',
      lockDir: '/work/notes/.openknowledge/local',
      project: BRAIN,
    };
    let shown: string | null = '/work/notes';
    Object.assign(rig.deps, {
      windowProject: () => remembered,
      shownBrainPath: () => shown,
    });
    expect(rig.coordinator.status(other)).toMatchObject({ stage: 'ready' });

    shown = null;
    expect(rig.coordinator.status(other)).toBeNull();
  });

  test('a cloud window that cannot open after the move keeps the address and finishes the handoff on resume without importing again', async () => {
    const rig = createRig({
      opens: [
        { ok: false, reason: 'discovery-failed', message: 'The cloud did not answer.' },
        { ok: false, reason: 'sign-in-cancelled', message: 'Sign-in was cancelled.' },
      ],
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({
      stage: 'needs-attention',
      problem: 'cloud-open-failed',
      message: 'The cloud did not answer.',
      projectUrl: BRAIN_URL,
    });
    expect(rig.logs).toContainEqual(
      expect.objectContaining({
        message: 'cloud.convert.open-cloud-failed',
        payload: expect.objectContaining({ reason: 'discovery-failed' }),
      }),
    );
    expect(rig.calls).not.toContain('host:seed');
    expect(rig.calls).not.toContain(`close-window:${WINDOW}`);
    expect(rig.removedDirs).toEqual([]);
    const importRequests = () => rig.cloud.log.filter((line) => line.includes(IMPORTS_PATH));
    const imported = importRequests();

    await rig.coordinator.resume(rig.event);
    expect(await rig.settle()).toMatchObject({
      stage: 'needs-attention',
      problem: 'cloud-open-failed',
      message: 'Sign-in was cancelled.',
      projectUrl: BRAIN_URL,
    });
    expect(rig.removedDirs).toEqual([]);

    await rig.coordinator.resume(rig.event);
    expect(await rig.settle()).toMatchObject({
      stage: 'ready',
      problem: null,
      message: null,
      projectUrl: BRAIN_URL,
    });
    expect(importRequests()).toEqual(imported);
    expect(rig.calls.filter((call) => call.startsWith('host:mark'))).toEqual([
      'host:mark:converting',
      'host:mark:converted',
    ]);
    expect(rig.calls.slice(-3)).toEqual([
      `open:${BRAIN_URL}:${WINDOW}`,
      'host:seed',
      'bind:/work/notes:true',
    ]);
    expect(rig.calls).not.toContain(`close-window:${WINDOW}`);
    expect(rig.removedDirs).toEqual(['/tmp/out']);
  });

  test('closing after the cloud window could not open keeps the cloud brain and its converted marker', async () => {
    const rig = createRig({
      opens: [{ ok: false, reason: 'discovery-failed', message: 'The cloud did not answer.' }],
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ problem: 'cloud-open-failed' });
    await rig.coordinator.dismiss(rig.event);
    expect(rig.cloud.deleted).toBe(false);
    expect(rig.calls).not.toContain('host:clear');
    expect(rig.calls).toContain(`close-window:${WINDOW}`);
    expect(rig.removedDirs).toEqual(['/tmp/out']);
    expect(rig.deps.journal.findConverted(BRAIN_URL)?.project.contentDir).toBe('/work/notes');
    await rig.coordinator.resume(rig.event);
    expect(rig.coordinator.status(rig.event)).toBeNull();
    expect(rig.calls.filter((call) => call.startsWith('open:'))).toHaveLength(1);
  });

  test('closing after the folder could not connect keeps the window, which already shows the cloud brain', async () => {
    const rig = createRig();
    Object.assign(rig.deps, {
      bindPrepared: async () => ({ ok: false as const, reason: 'error' as const, message: 'no' }),
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'needs-attention', problem: 'unexpected' });
    expect(rig.calls).toContain(`open:${BRAIN_URL}:${WINDOW}`);

    await rig.coordinator.dismiss(rig.event);

    expect(rig.calls).not.toContain(`close-window:${WINDOW}`);
    expect(rig.coordinator.status(rig.event)).toBeNull();
    expect(rig.cloud.deleted).toBe(false);
  });

  test('a resume whose window opens but whose folder cannot connect keeps the export, and the next resume retries the seed and the bind without opening the window again', async () => {
    const rig = createRig({
      opens: [{ ok: false, reason: 'discovery-failed', message: 'The cloud did not answer.' }],
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ problem: 'cloud-open-failed' });
    const bindPrepared = rig.deps.bindPrepared;
    Object.assign(rig.deps, {
      bindPrepared: async () => ({ ok: false as const, reason: 'error' as const, message: 'no' }),
    });
    await rig.coordinator.resume(rig.event);
    expect(await rig.settle()).toMatchObject({
      stage: 'needs-attention',
      problem: 'unexpected',
      projectUrl: BRAIN_URL,
    });
    expect(rig.removedDirs).toEqual([]);

    Object.assign(rig.deps, { bindPrepared });
    await rig.coordinator.resume(rig.event);
    expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null });
    expect(rig.calls.filter((call) => call.startsWith('open:'))).toHaveLength(2);
    expect(rig.calls.filter((call) => call === 'host:seed')).toHaveLength(2);
    expect(rig.removedDirs).toEqual(['/tmp/out']);
  });

  test('a folder that is linked but could not start syncing needs attention, and a resume refused for another reason neither seeds it again nor offers to start the move over', async () => {
    const rig = createRig();
    const bindPrepared = rig.deps.bindPrepared;
    const outcomes: CloudFolderBindResult[] = [
      {
        ok: false,
        reason: 'not-started',
        folder: '/work/notes',
        message: 'spawn EAGAIN /private/detail',
      },
      { ok: false, reason: 'unavailable', message: 'Sign in first.' },
    ];
    Object.assign(rig.deps, {
      bindPrepared: async (input: Parameters<typeof bindPrepared>[0]) => {
        const bound = await bindPrepared(input);
        return outcomes.shift() ?? bound;
      },
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({
      stage: 'needs-attention',
      problem: 'folder-sync-not-started',
      message: 'The cloud brain is ready, but folder sync could not start.',
      projectUrl: BRAIN_URL,
      canResume: true,
    });
    expect(rig.cloud.deleted).toBe(false);
    expect(rig.removedDirs).toEqual([]);

    await rig.coordinator.resume(rig.event);
    expect(await rig.settle()).toMatchObject({
      stage: 'needs-attention',
      problem: 'folder-sync-not-started',
      canResume: true,
    });

    await rig.coordinator.resume(rig.event);
    expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null, canResume: false });
    expect(rig.calls.filter((call) => call.startsWith('bind:'))).toHaveLength(3);
    expect(rig.calls.filter((call) => call === 'host:seed')).toHaveLength(1);
    expect(rig.calls.filter((call) => call.startsWith('open:'))).toHaveLength(1);
    expect(rig.removedDirs).toEqual(['/tmp/out']);
  });

  test('a seed that fails after the local brain is marked moved keeps the export, and a resume retries the seed and the bind in the window that already shows the cloud brain', async () => {
    const rig = createRig({ seedFailures: 1 });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({
      stage: 'needs-attention',
      problem: 'unexpected',
      projectUrl: BRAIN_URL,
      canResume: true,
    });
    expect(rig.removedDirs).toEqual([]);
    expect(rig.deps.journal.findConverted(BRAIN_URL)?.project.contentDir).toBe('/work/notes');

    await rig.coordinator.resume(rig.event);
    expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null, canResume: false });
    expect(rig.calls.filter((call) => call.startsWith('open:'))).toEqual([
      `open:${BRAIN_URL}:${WINDOW}`,
    ]);
    expect(rig.calls.filter((call) => call === 'host:seed')).toHaveLength(2);
    expect(rig.calls.filter((call) => call.startsWith('bind:'))).toHaveLength(1);
    expect(rig.calls).not.toContain(`close-window:${WINDOW}`);
    expect(rig.removedDirs).toEqual(['/tmp/out']);
  });

  test('closing the local window while its handoff is unfinished releases the kept export', async () => {
    const rig = createRig({
      opens: [{ ok: false, reason: 'discovery-failed', message: 'The cloud did not answer.' }],
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ problem: 'cloud-open-failed' });
    rig.coordinator.windowClosed(WINDOW + 1);
    expect(rig.coordinator.status(rig.event)).toMatchObject({ problem: 'cloud-open-failed' });
    rig.coordinator.windowClosed(WINDOW);
    for (let index = 0; index < 50 && rig.removedDirs.length === 0; index++)
      await new Promise((resolve) => setTimeout(resolve, 1));
    expect(rig.removedDirs).toEqual(['/tmp/out']);
    expect(rig.coordinator.status(rig.event)).toBeNull();
    expect(rig.cloud.deleted).toBe(false);
    expect(rig.deps.journal.findConverted(BRAIN_URL)?.project.contentDir).toBe('/work/notes');
  });

  test('a local window closed while a resume is running releases the export once the resume fails again', async () => {
    const rig = createRig({
      opens: [
        { ok: false, reason: 'discovery-failed', message: 'The cloud did not answer.' },
        { ok: false, reason: 'discovery-failed', message: 'The cloud did not answer.' },
      ],
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ problem: 'cloud-open-failed' });
    await rig.coordinator.resume(rig.event);
    rig.coordinator.windowClosed(WINDOW);
    for (let index = 0; index < 200 && rig.removedDirs.length === 0; index++)
      await new Promise((resolve) => setTimeout(resolve, 1));
    expect(rig.removedDirs).toEqual(['/tmp/out']);
    expect(rig.coordinator.status(rig.event)).toBeNull();
  });

  test('starting another sync releases the export kept for an unfinished handoff', async () => {
    const rig = createRig({
      opens: [{ ok: false, reason: 'discovery-failed', message: 'The cloud did not answer.' }],
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ problem: 'cloud-open-failed' });
    Object.assign(rig.deps, { makeTempDir: async () => '/tmp/out-2' });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready' });
    expect(rig.removedDirs).toEqual(['/tmp/out', '/tmp/out-2']);
  });

  test('attachments the user cleared reach folder sync as kept on this computer', async () => {
    const rig = createRig({
      exported: { ...EXPORTED, attachments: [], keptAttachments: ['media/pic.png'] },
    });
    await rig.coordinator.start(rig.event, {
      ...INPUT,
      include: { ...INPUT.include, attachments: false },
    });
    expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null });
    expect(rig.hostRequests.find((request) => request.kind === 'seed')).toMatchObject({
      assets: [],
      localOnly: ['media/huge.zip'],
      keptAttachments: ['media/pic.png'],
    });
  });

  test('a page exported as a read-only file uploads and reaches folder sync even when attachments are cleared', async () => {
    const page = {
      relPath: 'notes/big.md',
      absPath: '/work/notes/notes/big.md',
      size: 3,
      sha256: 'e'.repeat(64),
      contentType: 'text/markdown',
    };
    const rig = createRig({
      exported: { ...EXPORTED, attachments: [page], keptAttachments: ['images/diagram.png'] },
    });
    await rig.coordinator.start(rig.event, {
      ...INPUT,
      include: { ...INPUT.include, attachments: false },
    });
    expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null });
    expect(rig.cloud.log.filter((entry) => entry.endsWith('/asset'))).toEqual([
      expect.stringMatching(new RegExp(`^PUT ${IMPORTS_PATH}[^/]+/asset$`)),
    ]);
    expect(rig.hostRequests.find((request) => request.kind === 'seed')).toMatchObject({
      assets: [{ relPath: 'notes/big.md', assetId: null, sha256: 'e'.repeat(64), byteLength: 3 }],
      keptAttachments: ['images/diagram.png'],
    });
  });

  test('an unreadable journal stops the move before sending a fresh key', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'ok-conversion-journal-'));
    onTestFinished(() => rm(folder, { recursive: true, force: true }));
    const rig = createRig();
    Object.assign(rig.deps, { journal: createFileConversionJournal(folder) });
    expect(await rig.coordinator.preview(rig.event, false)).toMatchObject({
      ok: false,
      reason: 'journal-unreadable',
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'journal-unreadable' });
    expect(rig.cloud.createKeys).toEqual([]);

    Object.assign(rig.deps, { journal: createFileConversionJournal(join(folder, 'moves.json')) });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready' });
    expect(rig.cloud.createKeys).toHaveLength(1);
  });

  test.each([
    ['invalid JSON', '{"version":1,"entries":['],
    ['invalid entries', JSON.stringify({ version: 1, entries: null })],
    ['an unknown version', JSON.stringify({ version: 2, entries: [] })],
  ])('a move preserves a journal with %s and sends no create', async (_, journalText) => {
    const rig = createRig({ journalText });
    const preview = await rig.coordinator.preview(rig.event, false);
    await rig.coordinator.start(rig.event, INPUT);
    const status = await rig.settle();
    expect(rig.cloud.createKeys).toEqual([]);
    expect(rig.journalText).toBe(journalText);
    expect(preview).toMatchObject({ ok: false, reason: 'journal-unreadable' });
    expect(status).toMatchObject({ stage: 'failed', problem: 'journal-unreadable' });
  });

  test('a taken address fails before the local brain is touched', async () => {
    const rig = createRig({ createStatus: 409 });
    await rig.coordinator.start(rig.event, INPUT);
    const status = await rig.settle();
    expect(status).toMatchObject({ stage: 'failed', problem: 'create-conflict' });
    expect(rig.calls).not.toContain('retire');
    expect(await rig.coordinator.aliasPreview(rig.event, INPUT)).toEqual({
      ok: true,
      alias: 'team-notes-2',
    });
    await rig.coordinator.dismiss(rig.event);
    expect(rig.calls.some((call) => call.startsWith('reopen:'))).toBe(false);
  });

  test('a refused create that names no plan limit is still a taken address', async () => {
    const rig = createRig({
      createRefusal: {
        code: 'ALIAS_TAKEN',
        message: 'A project with this alias already exists in the workspace',
      },
      canManageBilling: true,
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({
      stage: 'failed',
      problem: 'create-conflict',
      planLimit: null,
    });
  });

  test('a creation key conflict asks for a check before choosing another address', async () => {
    const rig = createRig({
      createRefusal: {
        code: 'IDEMPOTENCY_KEY_REUSED',
        message: 'Earlier create was moved',
      },
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({
      stage: 'failed',
      problem: 'create-unconfirmed',
    });
    expect(rig.deps.journal.pendingCreates()).toEqual([]);
    expect(await rig.coordinator.aliasPreview(rig.event, INPUT)).toEqual({
      ok: true,
      alias: 'team-notes-2',
    });
  });

  test('a create refused because the workspace is read-only says so instead of a taken address', async () => {
    const rig = createRig({
      createRefusal: {
        code: 'WORKSPACE_READ_ONLY',
        message:
          'This workspace is read-only until a workspace owner subscribes. Ask an owner to subscribe in Billing.',
        data: { reasons: ['workspace_read_only'] },
      },
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({
      stage: 'failed',
      problem: 'workspace-read-only',
      planLimit: null,
    });
    expect(rig.calls).not.toContain('retire');
  });

  test('a plan brain limit names the limit and its maximum instead of a taken address', async () => {
    const rig = createRig({ createRefusal: BRAIN_LIMIT });
    await rig.coordinator.start(rig.event, INPUT);
    const status = await rig.settle();
    expect(status).toMatchObject({
      stage: 'failed',
      problem: 'plan-limit',
      planLimit: { limit: 'brainCount', maximum: 3, billing: { access: 'none' } },
    });
    expect(rig.calls).not.toContain('retire');
    expect(rig.cloud.createKeys).toEqual([]);
  });

  test('a plan brain limit links someone who can manage billing to the billing settings of that workspace', async () => {
    const rig = createRig({ createRefusal: BRAIN_LIMIT, canManageBilling: true });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({
      stage: 'failed',
      problem: 'plan-limit',
      planLimit: {
        limit: 'brainCount',
        maximum: 3,
        billing: { access: 'manage', url: `${ORIGIN}/~/workspaces/ws-1/settings/billing` },
      },
    });
  });

  test('a plan brain limit is still reported when the cloud cannot say who manages billing', async () => {
    const rig = createRig({
      createRefusal: BRAIN_LIMIT,
      canManageBilling: true,
      workspacesStatus: 503,
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({
      stage: 'failed',
      problem: 'plan-limit',
      planLimit: { limit: 'brainCount', maximum: 3, billing: { access: 'unknown' } },
    });
    expect(rig.cloud.log).toContain('GET /v1/workspaces');
  });

  const importRequests = (log: readonly string[]) =>
    log.filter((entry) => entry.startsWith(`PUT ${IMPORTS_PATH}`));

  test('a move whose pages would take the workspace past its document storage limit stops before registering, naming that limit', async () => {
    const rig = createRig({
      workspaceUsage: {
        documentStorage: { used: 999_999_970, limit: 1_000_000_000 },
        assetStorage: { used: 0, limit: 10_000_000_000 },
      },
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({
      stage: 'failed',
      problem: 'plan-limit',
      planLimit: { limit: 'documentStorage', maximum: 1_000_000_000, billing: { access: 'none' } },
    });
    expect(importRequests(rig.cloud.log)).toEqual([]);
  });

  test('a move whose attachments would take the workspace past its asset storage limit stops before registering, links billing, and closing removes the empty cloud brain and reopens the local one', async () => {
    const rig = createRig({
      canManageBilling: true,
      workspaceUsage: {
        documentStorage: { used: 0, limit: 1_000_000_000 },
        assetStorage: { used: 9_999_999_998, limit: 10_000_000_000 },
      },
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({
      stage: 'failed',
      problem: 'plan-limit',
      planLimit: {
        limit: 'assetStorage',
        maximum: 10_000_000_000,
        billing: { access: 'manage', url: `${ORIGIN}/~/workspaces/ws-1/settings/billing` },
      },
    });
    expect(importRequests(rig.cloud.log)).toEqual([]);
    await rig.coordinator.dismiss(rig.event);
    expect(rig.cloud.deleted).toBe(true);
    expect(rig.calls).toContain(`reopen:/work/notes:${WINDOW}:folder`);
  });

  test('a move whose attachments are more than one cloud brain holds stops before registering with that problem', async () => {
    const rig = createRig({
      exported: {
        ...EXPORTED,
        storageBytes: { documentStorage: 40, assetStorage: 100_000_000_001 },
      },
      workspaceUsage: {
        documentStorage: { used: 0, limit: null },
        assetStorage: { used: 0, limit: null },
      },
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({
      stage: 'failed',
      problem: 'brain-attachment-limit',
      planLimit: null,
    });
    expect(importRequests(rig.cloud.log)).toEqual([]);
  });

  test('a move that fits exactly up to each limit goes ahead', async () => {
    const rig = createRig({
      workspaceUsage: {
        documentStorage: { used: 999_999_960, limit: 1_000_000_000 },
        assetStorage: { used: 9_999_999_997, limit: 10_000_000_000 },
      },
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null });
  });

  test('a move with no attachments goes ahead while only the workspace asset storage limit is over', async () => {
    const rig = createRig({
      exported: {
        ...EXPORTED,
        attachments: [],
        storageBytes: { documentStorage: 40, assetStorage: 0 },
      },
      workspaceUsage: {
        documentStorage: { used: 0, limit: 1_000_000_000 },
        assetStorage: { used: 11_000_000_000, limit: 10_000_000_000 },
      },
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null });
    expect(importRequests(rig.cloud.log)[0]).toMatch(new RegExp(`^PUT ${IMPORTS_PATH}[^/]+$`));
  });

  test('a workspace storage read that keeps failing ends as a cloud problem without registering', async () => {
    const rig = createRig({ workspaceUsageStatus: 503 });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'cloud-unavailable' });
    expect(rig.cloud.log.filter((entry) => entry === 'GET /v1/workspaces/ws-1')).toHaveLength(5);
    expect(importRequests(rig.cloud.log)).toEqual([]);
  });

  test('the import brain answers no other brain route until it is sealed, and a full move still finishes and applies its settings', async () => {
    const rig = createRig();
    const gated = await rig.cloud.fetch(`${ORIGIN}/v1/brains/${BRAIN_ID}/settings`, {
      method: 'GET',
      headers: { authorization: 'Bearer import-api-token' },
    });
    expect(gated.status).toBe(503);
    expect(await gated.json()).toMatchObject({ code: 'brain-importing' });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null });
    expect(rig.cloud.settingsChange).toEqual({ set: { 'validation.links': 'on' } });
  });

  const assetStorageLimitReached = async () =>
    importRefusal(507, 'STORAGE_LIMIT_REACHED', 'The workspace is over its asset storage limit.');

  test('an attachment refused for the asset storage limit after the check cancels the import without sealing, then names the limit the workspace has now', async () => {
    const rig = createRig({
      workspaceUsage: {
        documentStorage: { used: 0, limit: 1_000_000_000 },
        assetStorage: { used: 0, limit: 1_000_000 },
      },
      workspaceUsageLater: {
        documentStorage: { used: 0, limit: 1_000_000_000 },
        assetStorage: { used: 300_000, limit: 300_000 },
      },
      assetGate: assetStorageLimitReached,
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({
      stage: 'failed',
      problem: 'plan-limit',
      planLimit: { limit: 'assetStorage', maximum: 300_000, billing: { access: 'none' } },
    });
    const cancelled = rig.cloud.log.findIndex((entry) => /^DELETE .*\/imports\/[^/]+$/.test(entry));
    const reread = rig.cloud.log.lastIndexOf('GET /v1/workspaces/ws-1');
    expect(cancelled).toBeGreaterThan(-1);
    expect(cancelled).toBeLessThan(reread);
    expect(rig.cloud.log.filter((entry) => entry.endsWith('/seal'))).toEqual([]);
    await rig.coordinator.dismiss(rig.event);
    expect(rig.cloud.deleted).toBe(true);
    expect(cancelled).toBeLessThan(rig.cloud.log.indexOf(`DELETE /v1/brains/${BRAIN_ID}`));
  });

  test('an attachment refused for the asset storage limit reports the plan limit without a size when the workspace can no longer be read', async () => {
    const rig = createRig({ workspaceUsageLater: 503, assetGate: assetStorageLimitReached });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({
      stage: 'failed',
      problem: 'plan-limit',
      planLimit: null,
    });
    expect(rig.cloud.log).toContainEqual(IMPORT_CANCELLED);
    expect(rig.cloud.log.filter((entry) => entry.endsWith('/seal'))).toEqual([]);
  });

  test('an attachment refused for the asset storage limit of a workspace the check found unlimited reports the plan limit without a size', async () => {
    const rig = createRig({
      workspaceUsage: {
        documentStorage: { used: 0, limit: null },
        assetStorage: { used: 0, limit: null },
      },
      assetGate: async () =>
        importRefusal(
          507,
          'STORAGE_LIMIT_REACHED',
          'The workspace is over its asset storage limit.',
        ),
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({
      stage: 'failed',
      problem: 'plan-limit',
      planLimit: null,
    });
    expect(rig.cloud.log).toContainEqual(IMPORT_CANCELLED);
    expect(rig.cloud.log.filter((entry) => entry.endsWith('/seal'))).toEqual([]);
  });

  test('an attachment refused because the brain attachments would pass their total cancels the import without sealing and reports the brain attachment limit', async () => {
    const rig = createRig({
      assetGate: async () =>
        importRefusal(
          507,
          'STORAGE_FULL',
          'This 3-byte attachment would take the brain past the 2 bytes its attachments can use.',
        ),
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({
      stage: 'failed',
      problem: 'brain-attachment-limit',
      planLimit: null,
    });
    expect(rig.cloud.log).toContainEqual(IMPORT_CANCELLED);
    expect(rig.cloud.log.filter((entry) => entry.endsWith('/seal'))).toEqual([]);
  });

  test('an attachment refused because the brain storage space is at its stop is not reported as too many attachments', async () => {
    const full =
      "This import does not fit in the brain's storage space. Cancel it, then register a smaller import on this brain or import into another brain.";
    const rig = createRig({
      assetGate: async () =>
        importRefusal(507, 'STORAGE_FULL', full, {
          capacity: {
            state: 'full',
            usedBytes: 16_000_000,
            stopBytes: 15_938_356,
            resumeBelowBytes: 15_099_495,
            message: full,
          },
        }),
    });
    await rig.coordinator.start(rig.event, INPUT);
    const status = await rig.settle();
    expect(status).toMatchObject({ stage: 'failed', message: full, planLimit: null });
    expect(status.problem).not.toBe('brain-attachment-limit');
    expect(rig.cloud.log).toContainEqual(IMPORT_CANCELLED);
    expect(rig.cloud.log.filter((entry) => entry.endsWith('/seal'))).toEqual([]);
  });

  test('an import refused at register because the workspace is over a storage limit reports the plan limit', async () => {
    const rig = createRig({
      registerRefusal: () =>
        importRefusal(507, 'STORAGE_LIMIT_REACHED', 'The workspace is over its storage limit.'),
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({
      stage: 'failed',
      problem: 'plan-limit',
      planLimit: null,
    });
    expect(rig.cloud.batches).toEqual([]);
  });

  test('a cloud outage while checking the account is retried, then reported as a cloud problem', async () => {
    const rig = createRig({ accountStatusSequence: [503, 503, 503, 503, 503, 503] });
    await rig.coordinator.start(rig.event, INPUT);
    const status = await rig.settle();
    expect(status).toMatchObject({ stage: 'failed', problem: 'cloud-unavailable' });
    expect(status.message).toContain('Checking your cloud account failed with HTTP 503');
    expect(status.message).toContain('req-outage');
    expect(rig.cloud.log.filter((entry) => entry === 'GET /v1/me')).toHaveLength(5);
    expect(rig.cloud.log).not.toContain('POST /v1/workspaces/ws-1/brains');
  });

  test('stopping during a retry wait ends the attempt without another request', async () => {
    const rig = createRig({ accountStatusSequence: [503, 503, 503, 503, 503, 503] });
    rig.deps.sleep = async () => {
      await rig.coordinator.stop();
    };
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'stopped' });
    expect(rig.cloud.log.filter((entry) => entry === 'GET /v1/me')).toHaveLength(1);
    expect(rig.cloud.log).not.toContain('POST /v1/workspaces/ws-1/brains');
  });

  test('a brief cloud outage while checking the account recovers on retry', async () => {
    const rig = createRig({ accountStatusSequence: [503, 200] });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null });
    expect(rig.cloud.log.filter((entry) => entry === 'GET /v1/me')).toHaveLength(2);
  });

  test('account checks wait for Retry-After on each rate limit', async () => {
    const rig = createRig({ accountStatusSequence: [429, 429, 200] });
    const reads: number[] = [];
    const fetch = rig.deps.fetch;
    const record = vi.spyOn(rig.deps, 'fetch').mockImplementation(async (url, init) => {
      if (new URL(url).pathname === '/v1/me') reads.push(rig.deps.now());
      return fetch(url, init);
    });
    onTestFinished(() => record.mockRestore());
    const started = rig.deps.now();
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null });
    expect(reads).toEqual([started, started + 60_000, started + 120_000]);
  });

  test('a limited provisioning read waits for Retry-After and finishes the accepted creation', async () => {
    const polls: number[] = [];
    const rig = createRig({
      brainRetryAfterSeconds: [60],
      brainReadDelay: async () => {
        polls.push(rig.deps.now());
      },
    });
    const started = rig.deps.now();

    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready', projectUrl: BRAIN_URL });
    expect(polls).toEqual([started, started + 60_000]);
    expect(rig.cloud.createKeys).toHaveLength(1);
    expect(rig.cloud.deleted).toBe(false);
  });

  test.each([0, 1])(
    'a rate limit with no time for another provisioning read preserves the refusal after %i ms per read',
    async (readMs) => {
      const rig = createRig({
        brainRetryAfterSeconds: [60, 60],
        brainReadDelay: () => rig.deps.sleep(readMs),
      });
      await rig.coordinator.start(rig.event, INPUT);
      expect(await rig.settle()).toMatchObject({
        stage: 'failed',
        problem: 'cloud-unavailable',
        message: 'Checking the new cloud brain failed with HTTP 429 (request req-throttled)',
      });
      expect(rig.cloud.log.filter((entry) => entry === `GET /v1/brains/${BRAIN_ID}`)).toHaveLength(
        2,
      );
      expect(rig.cloud.deleted).toBe(false);
      expect(rig.cloud.createKeys).toHaveLength(1);
      const [key] = rig.cloud.createKeys;
      expect(rig.deps.journal.pendingCreates()).toMatchObject([{ idempotencyKey: key }]);

      await rig.deps.sleep(60_000);
      await rig.coordinator.start(rig.event, INPUT);
      expect(await rig.settle()).toMatchObject({ stage: 'ready', projectUrl: BRAIN_URL });
      expect(rig.cloud.createKeys).toEqual([key, key]);
      expect(rig.deps.journal.pendingCreates()).toEqual([]);
    },
  );

  test('a throttled create replay keeps the pending brain and creation key without a cleanup read', async () => {
    const rig = createRig({
      brainRetryAfterSeconds: [60, 60],
      createReplayStatus: 429,
      creationPendingWhile: (creates) => creates < 3,
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'cloud-unavailable' });
    const [key] = rig.cloud.createKeys;

    await rig.deps.sleep(60_000);
    await rig.coordinator.start(rig.event, INPUT);
    const replay = await rig.settle();
    expect(rig.cloud.createKeys).toEqual([key, key]);
    expect(rig.cloud.log.filter((entry) => entry === `GET /v1/brains/${BRAIN_ID}`)).toHaveLength(2);
    expect(rig.cloud.deleted).toBe(false);
    expect(rig.deps.journal.pendingCreates()).toMatchObject([{ idempotencyKey: key }]);
    expect(replay).toMatchObject({ stage: 'failed', problem: 'cloud-unavailable' });

    await rig.deps.sleep(60_000);
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready', projectUrl: BRAIN_URL });
    expect(rig.cloud.createKeys).toEqual([key, key, key]);
    expect(rig.deps.journal.pendingCreates()).toEqual([]);
  });

  test('stopping during a provisioning rate limit keeps the creation pending without another read', async () => {
    const rig = createRig({ brainRetryAfterSeconds: [60] });
    rig.deps.sleep = async () => {
      await rig.coordinator.stop(rig.event);
    };
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'stopped' });
    expect(rig.cloud.log.filter((entry) => entry === `GET /v1/brains/${BRAIN_ID}`)).toHaveLength(1);
    expect(rig.deps.journal.pendingCreates()).toMatchObject([
      { idempotencyKey: rig.cloud.createKeys[0] },
    ]);
  });

  test('a failed creation at the provisioning deadline retires its key without cleanup', async () => {
    const rig = createRig({
      creationFailsAfterAccept: true,
      brainReadDelay: () => rig.deps.sleep(120_000),
      deleteStatus: 404,
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({
      stage: 'failed',
      message: 'Cloud could not create the brain.',
    });
    expect(rig.deps.journal.pendingCreates()).toEqual([]);
    expect(rig.cloud.log.filter((entry) => entry === `GET /v1/brains/${BRAIN_ID}`)).toHaveLength(1);
    expect(rig.cloud.log).not.toContain(`DELETE /v1/brains/${BRAIN_ID}`);
    await rig.coordinator.start(rig.event, INPUT);
    await rig.settle();
    expect(rig.cloud.createKeys).toHaveLength(2);
    expect(rig.cloud.createKeys[1]).not.toBe(rig.cloud.createKeys[0]);
  });

  test.each([
    { timeoutMs: 30_000, reads: 2 },
    { timeoutMs: 120_000, reads: 1 },
  ])(
    'a 429 whose body times out after $timeoutMs ms defers cleanup',
    async ({ timeoutMs, reads }) => {
      const rig = createRig({ brainRetryAfterSeconds: [60, 60] });
      const deadline = new AbortController();
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      const timer = vi
        .spyOn(AbortSignal, 'timeout')
        .mockImplementation((ms) => (ms === 120_000 ? deadline.signal : timeout(ms)));
      onTestFinished(() => timer.mockRestore());
      const fetch = rig.deps.fetch;
      const stall = vi.spyOn(rig.deps, 'fetch').mockImplementation(async (url, init) => {
        const response = await fetch(url, init);
        if (response.status === 429) {
          response.headers.set('x-request-id', 'req-headers');
          vi.spyOn(response, 'text').mockImplementation(async () => {
            await rig.deps.sleep(timeoutMs);
            const error = new DOMException('Deadline', 'TimeoutError');
            if (timeoutMs === 120_000) deadline.abort(error);
            throw error;
          });
        }
        return response;
      });
      onTestFinished(() => stall.mockRestore());
      await rig.coordinator.start(rig.event, INPUT);
      expect(await rig.settle()).toMatchObject({
        stage: 'failed',
        problem: 'cloud-unavailable',
        message: 'Checking the new cloud brain failed with HTTP 429 (request req-headers)',
      });
      expect(rig.cloud.log.filter((entry) => entry === `GET /v1/brains/${BRAIN_ID}`)).toHaveLength(
        reads,
      );
      expect(rig.deps.journal.pendingCreates()).toMatchObject([
        { idempotencyKey: rig.cloud.createKeys[0] },
      ]);
    },
  );

  test('a ready response after the provisioning deadline does not start an import', async () => {
    const rig = createRig({
      brainRetryAfterSeconds: [60, 10],
      brainReadDelay: () => rig.deps.sleep(17_000),
    });
    await rig.coordinator.start(rig.event, INPUT);
    const status = await rig.settle();
    expect(status).toMatchObject({ stage: 'failed', problem: 'unexpected' });
    expect(status.message).toContain('took too long');
    expect(rig.cloud.batches).toEqual([]);
  });

  test('a cloud that never finishes provisioning reports the stall, not a connection problem', async () => {
    const rig = createRig({ creationPendingWhile: () => true });
    await rig.coordinator.start(rig.event, INPUT);
    const status = await rig.settle();
    expect(status).toMatchObject({ stage: 'failed', problem: 'unexpected' });
    expect(status.message).toContain('took too long');
    expect(rig.cloud.deleted).toBe(true);
  });

  test('a cloud brain whose creation failed reports the failure instead of waiting for it', async () => {
    const rig = createRig({ creationFails: true });
    await rig.coordinator.start(rig.event, INPUT);
    const status = await rig.settle();
    expect(status).toMatchObject({ stage: 'failed' });
    expect(status.message).toContain('Cloud could not create the brain.');
  });

  test.each([
    { answered: 'in the create answer', options: { creationFails: true } },
    { answered: 'on a later read', options: { creationFailsAfterAccept: true } },
  ])(
    'trying again after a creation Cloud reported failed $answered sends a new key and removes nothing',
    async ({ options }) => {
      const rig = createRig({ ...options, deleteStatus: 409 });
      await rig.coordinator.start(rig.event, INPUT);
      expect(await rig.settle()).toMatchObject({ stage: 'failed' });
      await rig.coordinator.start(rig.event, INPUT);
      expect(await rig.settle()).toMatchObject({ stage: 'failed' });
      expect(rig.cloud.createKeys).toHaveLength(2);
      expect(rig.cloud.createKeys[1]).not.toBe(rig.cloud.createKeys[0]);
      expect(rig.cloud.log).not.toContain(`DELETE /v1/brains/${BRAIN_ID}`);
    },
  );

  test('a Stop while the read that reports the creation failed is in flight still retires its brain and key', async () => {
    const failedRead = Promise.withResolvers<void>();
    let reading = false;
    const rig = createRig({
      creationFailsAfterAccept: true,
      deleteStatus: 409,
      brainReadDelay: async () => {
        reading = true;
        await failedRead.promise;
      },
    });
    await rig.coordinator.start(rig.event, INPUT);
    await vi.waitFor(() => expect(reading).toBe(true));
    await rig.coordinator.stop(rig.event);
    failedRead.resolve();
    expect(await rig.settle()).toMatchObject({ stage: 'stopped' });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed' });
    expect(rig.cloud.createKeys).toHaveLength(2);
    expect(rig.cloud.createKeys[1]).not.toBe(rig.cloud.createKeys[0]);
    expect(rig.cloud.log).not.toContain(`DELETE /v1/brains/${BRAIN_ID}`);
  });

  test('a move cannot dispatch a create without saving its request first', async () => {
    const rig = createRig({
      writeJournal: () => {
        throw new Error('Cannot write conversion journal');
      },
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed' });
    expect(rig.cloud.createKeys).toEqual([]);
  });

  test('an expired session while retrying a lost create keeps the original key and body', async () => {
    const rig = createRig({
      createReplayStatus: 401,
      onCreated: (count) => {
        if (count === 1) throw new TypeError('Lost create reply');
      },
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed' });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed' });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready' });
    expect(rig.cloud.createKeys).toHaveLength(3);
    expect(new Set(rig.cloud.createKeys).size).toBe(1);
    expect(rig.cloud.createBodies).toHaveLength(2);
    expect(rig.cloud.createBodies[1]).toEqual(rig.cloud.createBodies[0]);
  });

  test('a restart before the create reply restores the alias and request without another destination', async () => {
    let atSend: string | null = null;
    const rig = createRig({
      onCreated: (count) => {
        if (count !== 1) return;
        atSend = rig.journalText;
        throw new TypeError('Lost create reply');
      },
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed' });
    const restarted = createRig({ cloud: rig.cloud, journalText: atSend });
    Object.assign(restarted.deps, { randomUUID: rig.deps.randomUUID });
    await restarted.coordinator.recover();
    const preview = { workspaceId: INPUT.workspaceId, name: INPUT.name };
    expect(await restarted.coordinator.preview(restarted.event, false)).toMatchObject({
      ok: true,
      pendingCreations: [{ ...preview, alias: INPUT.alias, audience: INPUT.audience }],
    });
    await restarted.coordinator.start(restarted.event, INPUT);
    expect(await restarted.settle()).toMatchObject({ stage: 'ready' });
    expect(rig.cloud.createBodies).toHaveLength(2);
    expect(rig.cloud.createBodies[1]).toEqual(rig.cloud.createBodies[0]);
    expect(await restarted.coordinator.aliasPreview(restarted.event, preview)).toEqual({
      ok: true,
      alias: 'team-notes-2',
    });
  });

  test('changing access after a lost reply leaves both creates independently resumable', async () => {
    const rig = createRig({
      onCreated: (count) => {
        if (count <= 2) throw new TypeError('Lost create reply');
      },
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed' });
    const fresh = await rig.coordinator.aliasPreview(rig.event, INPUT);
    expect(fresh).toEqual({ ok: true, alias: 'team-notes-2' });
    await rig.coordinator.start(rig.event, { ...INPUT, audience: 'team', alias: 'team-notes-2' });
    expect(await rig.settle()).toMatchObject({ stage: 'failed' });
    const [original, changed] = rig.cloud.createKeys;
    expect(changed).not.toBe(original);

    const restarted = createRig({ cloud: rig.cloud, journalText: rig.journalText });
    Object.assign(restarted.deps, { randomUUID: rig.deps.randomUUID });
    await restarted.coordinator.start(restarted.event, INPUT);
    expect(await restarted.settle()).toMatchObject({ stage: 'ready' });
    expect(rig.cloud.createKeys).toEqual([original, changed, original]);
    expect(restarted.deps.journal.pendingCreates()).toMatchObject([{ idempotencyKey: changed }]);
  });

  test('a different description cannot reuse an unresolved address', async () => {
    let projectDescription = 'Team notes';
    const rig = createRig({
      get inventory() {
        return inventory({ projectDescription });
      },
      onCreated: () => {
        throw new TypeError('Lost create reply');
      },
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed' });
    projectDescription = 'Different description';
    const preview = await rig.coordinator.preview(rig.event, false);
    expect(preview.ok).toBe(true);
    expect(preview).not.toHaveProperty('pendingCreations');
    expect(await rig.coordinator.aliasPreview(rig.event, INPUT)).toEqual({
      ok: true,
      alias: 'team-notes-2',
    });
  });

  test('a different signed-in account never resumes the previous move', async () => {
    let userId = OWNER;
    const rig = createRig({
      userId: () => userId,
      creationPendingWhile: (creates) => creates < 2,
      deleteStatus: 409,
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed' });
    userId = 'SecondOwner';
    const preview = await rig.coordinator.preview(rig.event, false);
    expect(preview.ok).toBe(true);
    expect(preview).not.toHaveProperty('pendingCreations');
    expect(await rig.coordinator.aliasPreview(rig.event, INPUT)).toEqual({
      ok: true,
      alias: 'team-notes-2',
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready' });
    expect(new Set(rig.cloud.createKeys).size).toBe(2);
  });

  test('retrying after a stalled create that could not be removed resumes the same cloud operation', async () => {
    const rig = createRig({
      creationPendingWhile: (creates) => creates < 2,
      deleteStatus: 409,
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'unexpected' });
    expect(rig.cloud.deleted).toBe(false);
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null });
    expect(rig.cloud.createKeys).toHaveLength(2);
    expect(rig.cloud.createKeys[1]).toBe(rig.cloud.createKeys[0]);
  });

  test('a resumed create that stalls again keeps sending the key the cloud first saw', async () => {
    const rig = createRig({
      creationPendingWhile: (creates) => creates < 3,
      deleteStatus: 409,
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'unexpected' });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'unexpected' });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null });
    expect(rig.cloud.createKeys).toHaveLength(3);
    expect(new Set(rig.cloud.createKeys).size).toBe(1);
  });

  test('a resumed create refused by a busy Cloud keeps the saved brain and the key for the next try', async () => {
    const rig = createRig({
      creationPendingWhile: (creates) => creates < 2,
      createReplayStatus: 503,
      deleteStatus: 409,
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'unexpected' });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed' });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null });
    expect(rig.cloud.createKeys).toHaveLength(3);
    expect(new Set(rig.cloud.createKeys).size).toBe(1);
  });

  test('a resumed create refused by a busy Cloud keeps its brain once it is ready instead of deleting it', async () => {
    const rig = createRig({
      creationPendingWhile: (creates) => creates < 2,
      createReplayStatus: 503,
      deleteRefusedWhilePending: true,
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'unexpected' });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed' });
    expect(rig.cloud.deleted).toBe(false);
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null });
    expect(rig.cloud.deleted).toBe(false);
    expect(new Set(rig.cloud.createKeys).size).toBe(1);
  });

  test('after a stalled create that could not be removed, a name edited only in case asks the cloud for a free address instead of reusing the stuck one', async () => {
    const rig = createRig({
      creationPendingWhile: (creates) => creates < 2,
      deleteStatus: 409,
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'unexpected' });
    expect(await rig.coordinator.preview(rig.event, false)).toMatchObject({
      ok: true,
      pendingCreations: [{ name: INPUT.name, alias: INPUT.alias, audience: INPUT.audience }],
    });
    expect(
      await rig.coordinator.aliasPreview(rig.event, { workspaceId: 'ws-1', name: 'team notes' }),
    ).toEqual({ ok: true, alias: 'team-notes-2' });
    expect(rig.cloud.aliasPreviews).toEqual(['team notes']);
  });

  test('retrying a stalled create with a different destination starts a fresh create', async () => {
    const rig = createRig({
      creationPendingWhile: (creates) => creates < 2,
      deleteStatus: 409,
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'unexpected' });
    await rig.coordinator.start(rig.event, { ...INPUT, alias: 'team-notes-2' });
    expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null });
    expect(rig.cloud.createKeys).toHaveLength(2);
    expect(rig.cloud.createKeys[1]).not.toBe(rig.cloud.createKeys[0]);
    expect(rig.cloud.log.filter((entry) => entry === `DELETE /v1/brains/${BRAIN_ID}`)).toHaveLength(
      2,
    );
  });

  test('a receipt mismatch keeps the brain closed, cleans up and reopens the local brain on dismiss', async () => {
    const rig = createRig({ sealMismatch: true });
    await rig.coordinator.start(rig.event, INPUT);
    const status = await rig.settle();
    expect(status).toMatchObject({ stage: 'failed', problem: 'receipt-mismatch' });
    expect(status.message).toContain('document d2 is missing');
    expect(rig.cloud.log).toContainEqual(IMPORT_CANCELLED);
    expect(rig.cloud.deleted).toBe(false);
    expect(rig.calls).toContain('host:clear');
    expect(rig.calls).not.toContain('host:mark:converted');
    expect(rig.deps.journal.findConverted(BRAIN_URL)).toBeNull();
    await rig.coordinator.dismiss(rig.event);
    expect(rig.cloud.deleted).toBe(true);
    expect(rig.calls).toContain(`reopen:/work/notes:${WINDOW}:folder`);
    expect(rig.calls).toContain('recipient:origin');
    expect(rig.coordinator.status(rig.event)).toBeNull();
  });

  test('closing a move that sealed but could not mark the brain moved reopens the local brain, keeps the cloud copy and ends the move', async () => {
    const rig = createRig({ convertedMarkFails: FOLDER_HELD });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({
      stage: 'needs-attention',
      problem: 'local-busy',
      canResume: false,
    });
    const [own] = rig.deps.journal.list();
    if (own === undefined) throw new Error('the sealed move was not recorded');
    rig.deps.journal.upsert({
      ...own,
      attemptId: 'another-folder-release',
      projectPath: '/work/other',
      project: { ...own.project, projectDir: '/work/other', contentDir: '/work/other' },
      projectUrl: `${own.projectUrl}-other`,
      cloudProjectId: 'another-cloud-brain',
    });

    await rig.coordinator.dismiss(rig.event);

    expect(rig.calls.filter((call) => /^(?:reopen|recipient|close-window):/.test(call))).toEqual([
      `reopen:/work/notes:${WINDOW}:folder`,
      'recipient:origin',
    ]);
    expect(rig.coordinator.status(rig.event)).toBeNull();
    expect(rig.cloud.deleted).toBe(false);
    expect(rig.deps.journal.list().map((entry) => entry.attemptId)).toEqual([
      'another-folder-release',
    ]);
  });

  test('a Close that frees the brain still reopens it when the journal cannot be written', async () => {
    let journalWritable = true;
    const rig = createRig({
      convertedMarkFails: FOLDER_HELD,
      writeJournal: () => {
        if (!journalWritable) throw new Error('Cannot write conversion journal');
      },
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'needs-attention', problem: 'local-busy' });
    journalWritable = false;

    await rig.coordinator.dismiss(rig.event);

    expect(rig.calls).toContain('host:clear');
    expect(rig.calls).toContain('recipient:origin');
    expect(rig.coordinator.status(rig.event)).toBeNull();
  });

  test('a Close that cannot free the brain reports it, keeps the move, and works once the folder is free', async () => {
    const rig = createRig({
      convertedMarkFails: FOLDER_HELD,
      clearFails: [FOLDER_HELD, null],
    });
    await rig.coordinator.start(rig.event, INPUT);
    const failed = await rig.settle();

    await expect(rig.coordinator.dismiss(rig.event)).rejects.toThrow(FOLDER_HELD.message);
    expect(rig.calls.some((call) => /^(?:reopen|close-window):/.test(call))).toBe(false);
    expect(rig.coordinator.status(rig.event)).toEqual(failed);
    expect(rig.deps.journal.list()).toEqual([
      expect.objectContaining({ state: 'sealed', cloudProjectId: BRAIN_ID }),
    ]);

    await rig.coordinator.dismiss(rig.event);
    expect(rig.calls).toContain('recipient:origin');
    expect(rig.coordinator.status(rig.event)).toBeNull();
    expect(rig.deps.journal.list()).toEqual([]);
  });

  test('dismissal from another window leaves local recovery to ordinary folder landing', async () => {
    const rig = createRig({ sealMismatch: true });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'receipt-mismatch' });

    await rig.coordinator.dismiss({ sender: { id: WINDOW + 1 } } as IpcMainInvokeEvent);

    expect(rig.calls).toContain('recipient:folder');
  });

  test('a dismissal overtaken by a newer move while it removes the closed brain leaves the window to that move', async () => {
    const rig = createRig({ sealMismatch: true });
    const deleteReached = Promise.withResolvers<void>();
    const deleteGate = Promise.withResolvers<void>();
    const retireReached = Promise.withResolvers<void>();
    const retireGate = Promise.withResolvers<void>();
    let retires = 0;
    const coordinator = createCloudConvertCoordinator({
      ...rig.deps,
      fetch: async (url, init) => {
        if (init.method === 'DELETE' && new URL(url).pathname === `/v1/brains/${BRAIN_ID}`) {
          deleteReached.resolve();
          await deleteGate.promise;
        }
        return rig.deps.fetch(url, init);
      },
      retire: async (lockDir) => {
        if (++retires === 2) {
          retireReached.resolve();
          await retireGate.promise;
        }
        return rig.deps.retire(lockDir);
      },
    });
    await coordinator.start(rig.event, INPUT);
    await expect
      .poll(() => coordinator.status(rig.event))
      .toMatchObject({ stage: 'failed', problem: 'receipt-mismatch' });

    let dismissed = false;
    const dismissal = coordinator.dismiss(rig.event).then(() => {
      dismissed = true;
    });
    await deleteReached.promise;
    const newer = await coordinator.start(rig.event, INPUT);
    expect(newer).toMatchObject({ ok: true });
    await retireReached.promise;
    expect(dismissed).toBe(false);
    deleteGate.resolve();
    await dismissal;

    expect(rig.cloud.deleted).toBe(true);
    expect(
      rig.calls.filter((call) => call.startsWith('reopen:') || call.startsWith('close-window:')),
    ).toEqual([]);
    const newerId = newer.ok ? newer.attemptId : null;
    expect(coordinator.status(rig.event)).toMatchObject({ attemptId: newerId, stage: 'uploading' });
    retireGate.resolve();
    await expect
      .poll(() => coordinator.status(rig.event))
      .toMatchObject({ attemptId: newerId, stage: 'failed', problem: 'receipt-mismatch' });
  });

  test.each(['the overtaken dismissal', 'the newer dismissal'] as const)(
    'a newer move that fails before stopping the local brain still gets the brain reopened once, when %s finishes first',
    async (firstFinished) => {
      const rig = createRig({
        sealMismatch: true,
        accountStatusSequence: [200, 503, 503, 503, 503, 503],
      });
      const deleteReached = Promise.withResolvers<void>();
      const deleteGate = Promise.withResolvers<void>();
      onTestFinished(() => deleteGate.resolve());
      const coordinator = createCloudConvertCoordinator({
        ...rig.deps,
        fetch: async (url, init) => {
          if (init.method === 'DELETE' && new URL(url).pathname === `/v1/brains/${BRAIN_ID}`) {
            deleteReached.resolve();
            await deleteGate.promise;
          }
          return rig.deps.fetch(url, init);
        },
      });
      await coordinator.start(rig.event, INPUT);
      await expect
        .poll(() => coordinator.status(rig.event))
        .toMatchObject({ stage: 'failed', problem: 'receipt-mismatch' });
      expect(rig.calls.filter((call) => call === 'retire')).toHaveLength(1);

      const dismissal = coordinator.dismiss(rig.event);
      await deleteReached.promise;
      const newer = await coordinator.start(rig.event, INPUT);
      expect(newer).toMatchObject({ ok: true });
      const newerId = newer.ok ? newer.attemptId : null;
      await expect
        .poll(() => coordinator.status(rig.event))
        .toMatchObject({ attemptId: newerId, stage: 'failed', problem: 'cloud-unavailable' });
      expect(rig.calls.filter((call) => call === 'retire')).toHaveLength(1);

      if (firstFinished === 'the overtaken dismissal') {
        deleteGate.resolve();
        await dismissal;
        await coordinator.dismiss(rig.event);
      } else {
        await coordinator.dismiss(rig.event);
        deleteGate.resolve();
        await dismissal;
      }

      expect(rig.cloud.deleted).toBe(true);
      expect(
        rig.calls.filter((call) => call.startsWith('reopen:') || call.startsWith('close-window:')),
      ).toEqual([`reopen:/work/notes:${WINDOW}:folder`]);
      expect(coordinator.status(rig.event)).toBeNull();
    },
  );

  test('a move started from another window for another folder does not take the reopen from an overtaken dismissal', async () => {
    const rig = createRig({ sealMismatch: true });
    const OTHER_WINDOW = WINDOW + 1;
    const other: ConvertWindowBrain = {
      windowId: OTHER_WINDOW,
      brainId: localBrain(2).brainId,
      projectPath: '/work/other',
      lockDir: '/work/other/.openknowledge/local',
      project: {
        kind: 'folder',
        projectDir: '/work/other',
        contentDir: '/work/other',
        name: 'other',
      },
    };
    const otherEvent = { sender: { id: OTHER_WINDOW } } as IpcMainInvokeEvent;
    const deleteReached = Promise.withResolvers<void>();
    const deleteGate = Promise.withResolvers<void>();
    onTestFinished(() => deleteGate.resolve());
    const retireReached = Promise.withResolvers<void>();
    const retireGate = Promise.withResolvers<void>();
    onTestFinished(() => retireGate.resolve());
    const retiredDirs: string[] = [];
    const coordinator = createCloudConvertCoordinator({
      ...rig.deps,
      holdLocalBrain: async () => ({ release: () => {} }),
      windowProject: (id) => (id === OTHER_WINDOW ? other : rig.deps.windowProject(id)),
      shownBrainPath: (id) =>
        id === OTHER_WINDOW ? other.projectPath : rig.deps.shownBrainPath(id),
      fetch: async (url, init) => {
        if (init.method === 'DELETE' && new URL(url).pathname === `/v1/brains/${BRAIN_ID}`) {
          deleteReached.resolve();
          await deleteGate.promise;
        }
        return rig.deps.fetch(url, init);
      },
      retire: async (lockDir) => {
        retiredDirs.push(lockDir);
        if (lockDir === other.lockDir) {
          retireReached.resolve();
          await retireGate.promise;
        }
        return rig.deps.retire(lockDir);
      },
    });
    await coordinator.start(rig.event, INPUT);
    await expect
      .poll(() => coordinator.status(rig.event))
      .toMatchObject({ stage: 'failed', problem: 'receipt-mismatch' });

    let dismissed = false;
    const dismissal = coordinator.dismiss(rig.event).then(() => {
      dismissed = true;
    });
    await deleteReached.promise;
    const newer = await coordinator.start(otherEvent, INPUT);
    expect(newer).toMatchObject({ ok: true });
    await retireReached.promise;
    expect(dismissed).toBe(false);
    deleteGate.resolve();
    await dismissal;

    expect(retiredDirs).toEqual(['/work/notes/.openknowledge/local', other.lockDir]);
    expect(
      rig.calls.filter(
        (call) => call.startsWith('reopen:/work/notes:') || call.startsWith('close-window:'),
      ),
    ).toEqual([`reopen:/work/notes:${WINDOW}:folder`]);

    retireGate.resolve();
    await expect
      .poll(() => coordinator.status(otherEvent)?.stage)
      .toMatch(/^(ready|needs-attention|stopped|failed)$/);
  });

  test.each([
    { left: 'sealed', failure: { convertedMarkFails: FOLDER_HELD } },
    {
      left: 'failed and could not clear its marker',
      failure: { sealMismatch: true, clearFails: [FOLDER_HELD, null] },
    },
  ])(
    'closing a retry that failed early still frees a brain whose earlier move $left',
    async ({ failure }) => {
      const rig = createRig({
        ...failure,
        accountStatusSequence: [200, 503, 503, 503, 503, 503],
      });
      await rig.coordinator.start(rig.event, INPUT);
      await rig.settle();
      await rig.coordinator.start(rig.event, INPUT);
      expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'cloud-unavailable' });
      expect(rig.calls.filter((call) => call === 'retire')).toHaveLength(1);

      await rig.coordinator.dismiss(rig.event);

      expect(rig.calls).toContain('recipient:origin');
      expect(rig.calls).not.toContain(`close-window:${WINDOW}`);
      expect(rig.deps.journal.list()).toEqual([]);
    },
  );

  test('a failed attempt offers no Stop while it removes what it uploaded, and still ends as failed', async () => {
    const aborting = Promise.withResolvers<void>();
    const abortReached = Promise.withResolvers<void>();
    const rig = createRig({
      sealMismatch: true,
      abortDelay: () => {
        abortReached.resolve();
        return aborting.promise;
      },
    });
    await rig.coordinator.start(rig.event, INPUT);
    await abortReached.promise;
    expect(rig.coordinator.status(rig.event)).toMatchObject({ stage: 'checking', canStop: false });
    await rig.coordinator.stop(rig.event);
    aborting.resolve();
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'receipt-mismatch' });
  });

  test('an out-of-order answer resumes from the sequence the cloud expects', async () => {
    const rig = createRig({ outOfOrderOnce: true });
    await rig.coordinator.start(rig.event, INPUT);
    expect((await rig.settle()).stage).toBe('ready');
    expect(rig.cloud.batches).toEqual([1, 3]);
  });

  test('a local brain counts as moving to the Cloud only while its own move runs', async () => {
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    const rig = createRig({ batchDelay: () => gate });
    const moving = localBrain(1).brainId;
    expect(rig.coordinator.movingLocalBrain(moving)).toBe(false);
    await rig.coordinator.start(rig.event, INPUT);
    await expect.poll(() => rig.coordinator.status(rig.event)?.stage).toBe('uploading');

    expect(rig.coordinator.movingLocalBrain(moving)).toBe(true);
    expect(rig.coordinator.movingLocalBrain(localBrain(2).brainId)).toBe(false);

    release();
    expect(await rig.settle()).toMatchObject({ stage: 'ready' });
    expect(rig.coordinator.movingLocalBrain(moving)).toBe(false);
  });

  test('stopping during upload removes the partial cloud brain and restores the local one', async () => {
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    const rig = createRig({ batchDelay: () => gate });
    await rig.coordinator.start(rig.event, INPUT);
    for (
      let index = 0;
      index < 200 && rig.coordinator.status(rig.event)?.stage !== 'uploading';
      index++
    )
      await new Promise((resolve) => setTimeout(resolve, 1));
    for (
      let index = 0;
      index < 200 && !rig.cloud.log.some((line) => line.endsWith('/batch'));
      index++
    )
      await new Promise((resolve) => setTimeout(resolve, 1));
    expect(rig.coordinator.status(rig.event)?.canStop).toBe(true);
    await rig.coordinator.stop(rig.event);
    release();
    const status = await rig.settle();
    expect(status).toMatchObject({ stage: 'stopped', problem: null });
    expect(rig.cloud.log).toContainEqual(IMPORT_CANCELLED);
    expect(rig.calls).toContain('host:clear');
    await rig.coordinator.dismiss(rig.event);
    expect(rig.cloud.deleted).toBe(true);
  });

  test('stopping while the cloud brain is being created removes it once the dialog closes', async () => {
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    const rig = createRig({ brainReadDelay: () => gate, creationPendingWhile: () => true });
    await rig.coordinator.start(rig.event, INPUT);
    for (
      let index = 0;
      index < 200 && !rig.cloud.log.some((line) => line === `GET /v1/brains/${BRAIN_ID}`);
      index++
    )
      await new Promise((resolve) => setTimeout(resolve, 1));
    await rig.coordinator.stop(rig.event);
    release();
    expect(await rig.settle()).toMatchObject({ stage: 'stopped' });
    expect(rig.calls).not.toContain('retire');
    await rig.coordinator.dismiss(rig.event);
    expect(rig.cloud.deleted).toBe(true);
  });

  test('blockers refuse to start', async () => {
    const rig = createRig({
      inventory: inventory({ blockers: [{ reason: 'name-collision', items: ['notes/plan.md'] }] }),
    });
    expect(await rig.coordinator.start(rig.event, INPUT)).toEqual({ ok: false, reason: 'blocked' });
    expect(await rig.coordinator.start(rig.event, { ...INPUT, alias: 'Bad Alias' })).toEqual({
      ok: false,
      reason: 'invalid',
    });
  });

  test('pages waiting for their files never refuse a start: the move runs to ready and reports what still waits, by cause, the export, the seed and the files it kept off folder sync together, leaving out a hold the seed could not carry because its file went away', async () => {
    const rig = createRig({
      inventory: inventory({
        waiting: [
          { cause: 'refused-name', paths: ['notes/PLAN.mdx'] },
          { cause: 'write-interrupted', paths: ['notes/short.md'] },
        ],
      }),
      exported: {
        ...EXPORTED,
        waiting: [
          { cause: 'file-changed', paths: ['notes/moved-away.md', 'notes/plan.md'] },
          { cause: 'hard-link', paths: ['notes/gone.md'] },
          { cause: 'not-utf8', paths: ['notes/bytes.md'] },
        ],
      },
      seedHeld: ['notes/plan.md'],
      seedHoldsNotCarried: ['notes/gone.md', 'notes/moved-away.md'],
      seedNotConnected: [{ cause: 'file-unavailable', paths: ['notes/busy.md'] }],
      seedStranded: [{ cause: 'outside-file', paths: ['notes/old-plan.md'] }],
    });
    expect(await rig.coordinator.start(rig.event, INPUT)).toMatchObject({ ok: true });
    expect(await rig.settle()).toMatchObject({
      stage: 'ready',
      problem: null,
      waiting: [
        { cause: 'file-changed', paths: ['notes/plan.md'] },
        { cause: 'file-unavailable', paths: ['notes/busy.md'] },
        { cause: 'not-utf8', paths: ['notes/bytes.md'] },
        { cause: 'outside-file', paths: ['notes/old-plan.md'] },
      ],
    });
    expect(rig.calls).toContain('host:seed');
    expect(rig.logs.filter((log) => log.message === 'cloud.convert.waiting-outcome')).toEqual([
      {
        level: 'info',
        message: 'cloud.convert.waiting-outcome',
        payload: {
          attemptId: expect.any(String),
          changedDocuments: 0,
          holds: 2,
          waiting: [
            { cause: 'file-changed', count: 1 },
            { cause: 'file-unavailable', count: 1 },
            { cause: 'not-utf8', count: 1 },
            { cause: 'outside-file', count: 1 },
          ],
        },
      },
    ]);
  });

  test('after the folder could not connect, Try again reports what the second seed carried: a hold whose file came back is listed again and one whose file went away is not', async () => {
    const rig = createRig({
      exported: {
        ...EXPORTED,
        waiting: [{ cause: 'file-changed', paths: ['notes/back.md', 'notes/gone.md'] }],
      },
      seedOutcomes: [
        {
          held: ['notes/gone.md'],
          holdsNotCarried: ['notes/back.md'],
          notConnected: [],
          stranded: [],
        },
        {
          held: ['notes/back.md'],
          holdsNotCarried: ['notes/gone.md'],
          notConnected: [],
          stranded: [],
        },
      ],
    });
    const bindPrepared = rig.deps.bindPrepared;
    Object.assign(rig.deps, {
      bindPrepared: async () => ({ ok: false as const, reason: 'error' as const, message: 'no' }),
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({
      stage: 'needs-attention',
      problem: 'unexpected',
      canResume: true,
      waiting: [{ cause: 'file-changed', paths: ['notes/gone.md'] }],
    });

    Object.assign(rig.deps, { bindPrepared });
    await rig.coordinator.resume(rig.event);
    expect(await rig.settle()).toMatchObject({
      stage: 'ready',
      problem: null,
      waiting: [{ cause: 'file-changed', paths: ['notes/back.md'] }],
    });
    expect(rig.calls.filter((call) => call === 'host:seed')).toHaveLength(2);
  });

  test('a move with nothing waiting reaches ready with an empty list and logs no waiting outcome', async () => {
    const rig = createRig();
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null, waiting: [] });
    expect(rig.logs.map((log) => log.message)).not.toContain('cloud.convert.waiting-outcome');
  });

  test('the review and the export use the largest file the Cloud release document says the destination takes', async () => {
    const rig = createRig({
      cloudRelease: async () =>
        json({
          migrationHashes: LOCAL_MIGRATION_HASHES,
          uploadLimits: {
            maxSize: 6 * 1024 * 1024 * 1024,
            singlePartMaxSize: 20 * 1024 * 1024,
            basePartSize: 8 * 1024 * 1024,
            maxConcurrentParts: 2,
          },
        }),
    });

    expect(await rig.coordinator.preview(rig.event, false)).toMatchObject({
      ok: true,
      maxFileBytes: 6 * 1024 * 1024 * 1024,
    });
    await rig.coordinator.start(rig.event, { ...INPUT, maxFileBytes: 6 * 1024 * 1024 * 1024 });
    expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null });

    expect(
      rig.hostRequests.flatMap((request) =>
        request.kind === 'inventory' || request.kind === 'export'
          ? [[request.kind, request.maxFileBytes]]
          : [],
      ),
    ).toEqual([
      ['inventory', 6 * 1024 * 1024 * 1024],
      ['inventory', 6 * 1024 * 1024 * 1024],
      ['export', 6 * 1024 * 1024 * 1024],
    ]);
  });

  test.each([
    {
      release: 'a release document from a Worker that advertises no upload limits',
      cloudRelease: async () => json({ migrationHashes: LOCAL_MIGRATION_HASHES }),
    },
    {
      release: 'a release document whose largest file size is not a whole number of bytes',
      cloudRelease: async () =>
        json({ migrationHashes: LOCAL_MIGRATION_HASHES, uploadLimits: { maxSize: '100 MiB' } }),
    },
    { release: 'a release document that cannot be read', cloudRelease: async () => json({}, 503) },
  ])(
    'with $release, the review and the export keep files over 20 MiB on this computer',
    async ({ cloudRelease }) => {
      const rig = createRig({ cloudRelease });

      expect(await rig.coordinator.preview(rig.event, false)).toMatchObject({ ok: true });
      await rig.coordinator.start(rig.event, INPUT);
      expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null });

      expect(
        rig.hostRequests.flatMap((request) =>
          request.kind === 'inventory' || request.kind === 'export' ? [request.maxFileBytes] : [],
        ),
      ).toEqual([20 * 1024 * 1024, 20 * 1024 * 1024, 20 * 1024 * 1024]);
    },
  );

  const limitedRelease = (maxSize: number) =>
    json({
      migrationHashes: LOCAL_MIGRATION_HASHES,
      uploadLimits: {
        maxSize,
        singlePartMaxSize: 20 * 1024 * 1024,
        basePartSize: 8 * 1024 * 1024,
        maxConcurrentParts: 2,
      },
    });

  test.each([
    {
      change: 'the start read fails after the review read 100 MiB',
      atReview: () => limitedRelease(100 * 1024 * 1024),
      atStart: () => json({}, 503),
      reviewed: 100 * 1024 * 1024,
    },
    {
      change: 'the start read finds 100 MiB after the review fell back to 20 MiB',
      atReview: () => json({}, 503),
      atStart: () => limitedRelease(100 * 1024 * 1024),
      reviewed: 20 * 1024 * 1024,
    },
  ])(
    'when $change, start refuses before anything moves so the review can be shown again',
    async ({ atReview, atStart, reviewed }) => {
      let reviewing = true;
      const rig = createRig({ cloudRelease: async () => (reviewing ? atReview() : atStart()) });

      expect(await rig.coordinator.preview(rig.event, false)).toMatchObject({
        ok: true,
        maxFileBytes: reviewed,
      });
      reviewing = false;
      expect(await rig.coordinator.start(rig.event, { ...INPUT, maxFileBytes: reviewed })).toEqual({
        ok: false,
        reason: 'blocked',
      });
      expect(rig.hostRequests.map((request) => request.kind)).not.toContain('export');
      expect(rig.calls).not.toContain('retire');
      expect(rig.cloud.createKeys).toEqual([]);
    },
  );

  test('Cloud-ahead migration fingerprint blocks preview and start before side effects', async () => {
    const rig = createRig({
      cloudRelease: async () =>
        json({ migrationHashes: [...LOCAL_MIGRATION_HASHES, 'cloud-ahead-migration'] }),
    });

    expect(await rig.coordinator.preview(rig.event, false)).toMatchObject({
      ok: true,
      blockers: [{ reason: 'schema-mismatch', items: [] }],
    });
    expect(await rig.coordinator.start(rig.event, INPUT)).toEqual({
      ok: false,
      reason: 'blocked',
    });
    expect(rig.calls).not.toContain('retire');
    expect(rig.cloud.createKeys).toEqual([]);
  });

  test('equal Cloud migration fingerprint preserves conversion admission', async () => {
    const rig = createRig({
      cloudRelease: async () => json({ migrationHashes: LOCAL_MIGRATION_HASHES }),
    });

    expect(await rig.coordinator.preview(rig.event, false)).toMatchObject({
      ok: true,
      blockers: [],
    });
  });

  test.each([
    { outcome: 'a non-OK status', reason: 503, release: async () => json({}, 503) },
    {
      outcome: 'a release document without migration hashes',
      reason: 'no-fingerprint',
      release: async () => json({ buildSha: 'older-cloud', minAppVersion: '1.0.0', appMajor: 1 }),
    },
    {
      outcome: 'a body that is not JSON',
      reason: 'invalid-body',
      release: async () =>
        new Response('<html>Bad gateway</html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
    },
    {
      outcome: 'a rejected fetch',
      reason: 'network',
      release: async (): Promise<Response> => {
        throw new TypeError('fetch failed');
      },
    },
  ])(
    'an unreadable Cloud release ($outcome) leaves conversion admitted and logs its reason',
    async ({ reason, release }) => {
      const rig = createRig({ cloudRelease: release });

      expect(await rig.coordinator.preview(rig.event, false)).toMatchObject({
        ok: true,
        blockers: [],
      });
      expect(await rig.coordinator.start(rig.event, INPUT)).toEqual({
        ok: true,
        attemptId: '33333333-3333-4333-8333-333333333331',
      });
      expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null });
      expect(rig.logs).toContainEqual({
        level: 'warn',
        message: 'cloud.convert.release-fingerprint-unread',
        payload: expect.objectContaining({ reason }),
      });
    },
  );

  test('an unclean local shutdown fails safely without uploading', async () => {
    const rig = createRig({
      retire: { kind: 'retired', clean: false, phaseErrors: ['persistence'] },
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'local-busy' });
    expect(rig.calls).not.toContain('host:export');
    expect(rig.cloud.deleted).toBe(false);
    await rig.coordinator.dismiss(rig.event);
    expect(rig.cloud.deleted).toBe(true);
    expect(rig.calls).toContain(`reopen:/work/notes:${WINDOW}:folder`);
    expect(rig.calls).toContain('recipient:origin');
  });

  test('the brain is created with the access chosen in the dialog', async () => {
    const rig = createRig();
    await rig.coordinator.start(rig.event, { ...INPUT, audience: 'team' });
    expect(await rig.settle()).toMatchObject({ stage: 'ready' });
    expect(rig.cloud.createAudiences).toEqual(['team']);
  });

  test('a start with an access value the cloud does not know is refused before anything moves', async () => {
    const rig = createRig();
    const refused = await rig.coordinator.start(rig.event, {
      ...INPUT,
      audience: 'everyone' as CloudConvertStartInput['audience'],
    });
    expect(refused).toEqual({ ok: false, reason: 'invalid' });
    expect(rig.cloud.createKeys).toEqual([]);
  });

  test('the URL preview asks the cloud for a free address in the chosen workspace', async () => {
    const rig = createRig();
    expect(
      await rig.coordinator.aliasPreview(rig.event, { workspaceId: 'ws-1', name: ' Team notes ' }),
    ).toEqual({ ok: true, alias: 'team-notes-2' });
    expect(rig.cloud.aliasPreviews).toEqual(['Team notes']);
    expect(
      await rig.coordinator.aliasPreview(rig.event, { workspaceId: 'ws-1', name: '   ' }),
    ).toEqual({ ok: false, reason: 'failed' });
  });

  test.each([
    [
      'an ended sign-in asks to sign in again',
      401,
      { code: 'UNAUTHORIZED', message: 'Sign in again' },
      { ok: false, reason: 'sign-in-required' },
    ],
    [
      'a deleted account asks to sign in again so the preview can say so',
      403,
      {
        code: 'FORBIDDEN',
        message: 'deleted',
        data: { reason: 'account_deactivated' },
      },
      { ok: false, reason: 'sign-in-required' },
    ],
    [
      'a workspace that refuses new brains says so',
      403,
      { code: 'FORBIDDEN', message: 'Forbidden' },
      { ok: false, reason: 'forbidden' },
    ],
    [
      'a workspace that no longer lists you says it is no longer available',
      404,
      {
        code: 'NOT_FOUND',
        message: 'Workspace not found',
        data: { resource: 'workspace' },
      },
      { ok: false, reason: 'unavailable' },
    ],
    [
      'an outage is a failure and is logged',
      503,
      { code: 'SERVICE_UNAVAILABLE', message: 'down', data: { requestId: 'r' } },
      { ok: false, reason: 'failed' },
    ],
  ])('a refused URL preview: %s', async (_case, status, body, expected) => {
    const rig = createRig({ aliasPreviewRefusal: { status, body } });
    expect(
      await rig.coordinator.aliasPreview(rig.event, { workspaceId: 'ws-1', name: 'Team notes' }),
    ).toEqual(expected);
    expect(rig.logs.some((log) => log.message === 'cloud.convert.alias-preview-failed')).toBe(
      expected.reason === 'failed',
    );
  });

  test('a URL preview whose sign-in could not refresh is a failure to try again, not a request to sign in', async () => {
    const rig = createRig({ signedIn: new CloudAuthError('sign-in-failed', 'refresh failed') });
    expect(
      await rig.coordinator.aliasPreview(rig.event, { workspaceId: 'ws-1', name: 'Team notes' }),
    ).toEqual({ ok: false, reason: 'failed' });
    expect(rig.cloud.aliasPreviews).toEqual([]);
  });

  test('after a failed move, a name edited only in case or spacing keeps the closed brain address and renames it', async () => {
    const rig = createRig({
      retire: [
        { kind: 'retired', clean: false, phaseErrors: ['persistence'] },
        { kind: 'retired', clean: true, phaseErrors: [] },
      ],
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'local-busy' });
    const preview = await rig.coordinator.aliasPreview(rig.event, {
      workspaceId: 'ws-1',
      name: ' team  Notes ',
    });
    expect(preview).toEqual({ ok: true, alias: INPUT.alias });
    expect(rig.cloud.aliasPreviews).toEqual([]);
    await rig.coordinator.start(rig.event, { ...INPUT, name: 'team  Notes', alias: INPUT.alias });
    expect(await rig.settle()).toMatchObject({ stage: 'ready', projectUrl: BRAIN_URL });
    expect(rig.cloud.createKeys).toHaveLength(1);
    expect(rig.cloud.deleted).toBe(false);
    expect(rig.cloud.log).toContain(`PATCH /v1/brains/${BRAIN_ID}`);
  });

  test('after a failed move, a genuinely different name gets its own address from the cloud', async () => {
    const rig = createRig({
      retire: [
        { kind: 'retired', clean: false, phaseErrors: ['persistence'] },
        { kind: 'retired', clean: true, phaseErrors: [] },
      ],
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'local-busy' });
    expect(
      await rig.coordinator.aliasPreview(rig.event, { workspaceId: 'ws-1', name: 'Roadmap' }),
    ).toEqual({ ok: true, alias: 'roadmap-2' });
    expect(rig.cloud.aliasPreviews).toEqual(['Roadmap']);
  });

  test('after a failed move the URL preview keeps the closed brain address, so trying again reuses it', async () => {
    const rig = createRig({
      retire: [
        { kind: 'retired', clean: false, phaseErrors: ['persistence'] },
        { kind: 'retired', clean: true, phaseErrors: [] },
      ],
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'local-busy' });
    expect(
      await rig.coordinator.aliasPreview(rig.event, { workspaceId: 'ws-1', name: INPUT.name }),
    ).toEqual({ ok: true, alias: INPUT.alias });
    expect(rig.cloud.aliasPreviews).toEqual([]);
  });

  test('trying again with different access removes the closed brain and creates one with that access', async () => {
    const rig = createRig({
      retire: [
        { kind: 'retired', clean: false, phaseErrors: ['persistence'] },
        { kind: 'retired', clean: true, phaseErrors: [] },
      ],
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'local-busy' });
    await rig.coordinator.start(rig.event, { ...INPUT, audience: 'team' });
    expect(await rig.settle()).toMatchObject({ stage: 'ready' });
    expect(rig.cloud.deleted).toBe(true);
    expect(rig.cloud.createAudiences).toEqual(['restricted', 'team']);
  });

  test('trying again with the same address reuses the closed brain instead of burning the address', async () => {
    const rig = createRig({
      retire: [
        { kind: 'retired', clean: false, phaseErrors: ['persistence'] },
        { kind: 'retired', clean: true, phaseErrors: [] },
      ],
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'local-busy' });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready', projectUrl: BRAIN_URL });
    expect(rig.cloud.log.filter((line) => line === 'POST /v1/workspaces/ws-1/brains')).toHaveLength(
      1,
    );
    expect(rig.cloud.deleted).toBe(false);
    expect(rig.cloud.log).not.toContain(`PATCH /v1/brains/${BRAIN_ID}`);
  });

  test('trying again after the description changed on this computer leaves the closed brain with the new description', async () => {
    const shown = { description: 'Bird counts from the north ridge' };
    const rig = createRig({
      retire: [
        { kind: 'retired', clean: false, phaseErrors: ['persistence'] },
        { kind: 'retired', clean: true, phaseErrors: [] },
      ],
      get inventory() {
        return inventory({ projectDescription: shown.description });
      },
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'local-busy' });
    shown.description = '';
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready', projectUrl: BRAIN_URL });
    expect(rig.cloud.createKeys).toHaveLength(1);
    const read = await rig.cloud.fetch(`${ORIGIN}/v1/brains/${BRAIN_ID}`, { method: 'GET' });
    expect((await read.json()).description).toBe('');
  });

  test('retrying a stopped upload honors a brain name edited in case or spacing on the retained destination', async () => {
    const batch = Promise.withResolvers<void>();
    const rig = createRig({ batchDelay: () => batch.promise });
    onTestFinished(() => batch.resolve());
    await rig.coordinator.start(rig.event, { ...INPUT, name: 'First name' });
    await vi.waitFor(() => {
      expect(rig.cloud.log).toContainEqual(
        expect.stringMatching(new RegExp(`^PUT ${IMPORTS_PATH}[^/]+/batches/1$`)),
      );
    });
    await rig.coordinator.stop(rig.event);
    batch.resolve();
    expect(await rig.settle()).toMatchObject({ stage: 'stopped' });
    expect(rig.cloud.deleted).toBe(false);
    const readName = async () => {
      const response = await rig.cloud.fetch(`${ORIGIN}/v1/brains/${BRAIN_ID}`, {
        method: 'GET',
      });
      return (await response.json()).name;
    };
    expect(await readName()).toBe('First name');

    const preview = await rig.coordinator.aliasPreview(rig.event, {
      workspaceId: 'ws-1',
      name: ' First Name ',
    });
    expect(preview).toEqual({ ok: true, alias: INPUT.alias });
    await rig.coordinator.start(rig.event, { ...INPUT, name: ' First Name ', alias: INPUT.alias });
    expect(await rig.settle()).toMatchObject({ stage: 'ready', projectUrl: BRAIN_URL });
    expect(await readName()).toBe('First Name');
    expect(rig.cloud.createKeys).toHaveLength(1);
    expect(rig.cloud.deleted).toBe(false);
  });

  test('a refused retry rename preserves the destination for a later retry', async () => {
    const rig = createRig({
      retire: [
        { kind: 'retired', clean: false, phaseErrors: ['persistence'] },
        { kind: 'retired', clean: true, phaseErrors: [] },
      ],
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'local-busy' });
    const fetch = rig.deps.fetch;
    const refusal = vi
      .spyOn(rig.deps, 'fetch')
      .mockImplementation((url, init) =>
        init.method === 'PATCH' && new URL(url).pathname === `/v1/brains/${BRAIN_ID}`
          ? Promise.resolve(json({ code: 'FORBIDDEN', message: 'Forbidden' }, 403))
          : fetch(url, init),
      );
    onTestFinished(() => refusal.mockRestore());
    const retry = { ...INPUT, name: 'Second name' };
    await rig.coordinator.start(rig.event, retry);
    expect(await rig.settle()).toMatchObject({
      stage: 'failed',
      problem: 'unexpected',
      message: expect.stringContaining("You don't have permission to rename this cloud brain."),
    });
    expect(rig.calls.filter((call) => call === 'retire')).toHaveLength(1);
    expect(rig.cloud.deleted).toBe(false);
    refusal.mockRestore();

    await rig.coordinator.start(rig.event, retry);
    expect(await rig.settle()).toMatchObject({ stage: 'ready' });
    const response = await rig.cloud.fetch(`${ORIGIN}/v1/brains/${BRAIN_ID}`, {
      method: 'GET',
    });
    expect((await response.json()).name).toBe('Second name');
    expect(rig.cloud.createKeys).toHaveLength(1);
    expect(rig.cloud.deleted).toBe(false);
  });

  test('retrying an unanswered rename reads the applied name without recreating the destination', async () => {
    const rig = createRig({
      retire: [
        { kind: 'retired', clean: false, phaseErrors: ['persistence'] },
        { kind: 'retired', clean: true, phaseErrors: [] },
      ],
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'local-busy' });
    const fetch = rig.deps.fetch;
    const lostResponse = vi.spyOn(rig.deps, 'fetch').mockImplementation(async (url, init) => {
      const response = await fetch(url, init);
      if (init.method === 'PATCH' && new URL(url).pathname === `/v1/brains/${BRAIN_ID}`)
        throw new TypeError('Connection lost after the rename was applied');
      return response;
    });
    onTestFinished(() => lostResponse.mockRestore());

    await rig.coordinator.start(rig.event, { ...INPUT, name: 'Second name' });
    expect(await rig.settle()).toMatchObject({ stage: 'ready' });
    expect(rig.logs).toContainEqual(
      expect.objectContaining({
        message: 'cloud.convert.retry',
        payload: expect.objectContaining({ retry: 1 }),
      }),
    );
    const response = await rig.cloud.fetch(`${ORIGIN}/v1/brains/${BRAIN_ID}`, {
      method: 'GET',
    });
    expect((await response.json()).name).toBe('Second name');
    expect(rig.cloud.createKeys).toHaveLength(1);
    expect(rig.cloud.log.filter((line) => line === `PATCH /v1/brains/${BRAIN_ID}`)).toHaveLength(1);
    expect(rig.cloud.deleted).toBe(false);
  });

  test('a stale authorization check retries the retained destination rename', async () => {
    const rig = createRig({
      retire: [
        { kind: 'retired', clean: false, phaseErrors: ['persistence'] },
        { kind: 'retired', clean: true, phaseErrors: [] },
      ],
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'local-busy' });
    const fetch = rig.deps.fetch;
    let conflicts = 0;
    const stale = vi.spyOn(rig.deps, 'fetch').mockImplementation((url, init) => {
      if (
        init.method === 'PATCH' &&
        new URL(url).pathname === `/v1/brains/${BRAIN_ID}` &&
        conflicts === 0
      ) {
        conflicts++;
        return Promise.resolve(
          json({ code: 'CONCURRENT_OPERATION', message: 'Authorization changed' }, 409),
        );
      }
      return fetch(url, init);
    });
    onTestFinished(() => stale.mockRestore());

    await rig.coordinator.start(rig.event, { ...INPUT, name: 'Second name' });
    expect(await rig.settle()).toMatchObject({ stage: 'ready' });
    expect(conflicts).toBe(1);
    const response = await rig.cloud.fetch(`${ORIGIN}/v1/brains/${BRAIN_ID}`, {
      method: 'GET',
    });
    expect((await response.json()).name).toBe('Second name');
    expect(rig.cloud.createKeys).toHaveLength(1);
  });

  test('a read-only workspace refusal retains the destination and names the workspace limit', async () => {
    const rig = createRig({
      retire: [
        { kind: 'retired', clean: false, phaseErrors: ['persistence'] },
        { kind: 'retired', clean: true, phaseErrors: [] },
      ],
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'local-busy' });
    const fetch = rig.deps.fetch;
    const readOnly = vi.spyOn(rig.deps, 'fetch').mockImplementation((url, init) =>
      init.method === 'PATCH' && new URL(url).pathname === `/v1/brains/${BRAIN_ID}`
        ? Promise.resolve(
            json(
              {
                code: 'WORKSPACE_READ_ONLY',
                message:
                  'This workspace is read-only until a workspace owner subscribes in Billing.',
                data: { reasons: ['workspace_read_only'] },
              },
              409,
            ),
          )
        : fetch(url, init),
    );
    onTestFinished(() => readOnly.mockRestore());
    const retry = { ...INPUT, name: 'Second name' };
    await rig.coordinator.start(rig.event, retry);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'workspace-read-only' });
    expect(rig.calls.filter((call) => call === 'retire')).toHaveLength(1);
    expect(rig.cloud.deleted).toBe(false);
    readOnly.mockRestore();

    await rig.coordinator.start(rig.event, retry);
    expect(await rig.settle()).toMatchObject({ stage: 'ready' });
    expect(rig.cloud.createKeys).toHaveLength(1);
  });

  test('an unreadable retained destination reports a name check failure before local retirement', async () => {
    const rig = createRig({
      retire: { kind: 'retired', clean: false, phaseErrors: ['persistence'] },
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'local-busy' });
    const fetch = rig.deps.fetch;
    const unreadable = vi
      .spyOn(rig.deps, 'fetch')
      .mockImplementation((url, init) =>
        init.method === 'GET' && new URL(url).pathname === `/v1/brains/${BRAIN_ID}`
          ? Promise.resolve(json({ code: 'NOT_FOUND', message: 'Project not found' }, 404))
          : fetch(url, init),
      );
    onTestFinished(() => unreadable.mockRestore());

    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({
      stage: 'failed',
      problem: 'unexpected',
      message: 'Checking the cloud brain name failed with HTTP 404',
    });
    expect(rig.calls.filter((call) => call === 'retire')).toHaveLength(1);
    expect(rig.cloud.log).not.toContain(`PATCH /v1/brains/${BRAIN_ID}`);
    expect(rig.cloud.deleted).toBe(false);
  });

  test('trying again with a different address removes the closed brain first', async () => {
    const rig = createRig({
      retire: [
        { kind: 'retired', clean: false, phaseErrors: ['persistence'] },
        { kind: 'retired', clean: true, phaseErrors: [] },
      ],
    });
    await rig.coordinator.start(rig.event, INPUT);
    await rig.settle();
    await rig.coordinator.start(rig.event, { ...INPUT, alias: 'team-notes-2' });
    expect(await rig.settle()).toMatchObject({ stage: 'ready' });
    expect(rig.cloud.deleted).toBe(true);
    expect(rig.cloud.log.filter((line) => line === 'POST /v1/workspaces/ws-1/brains')).toHaveLength(
      2,
    );
  });

  test('trying again with a different address forgets the record of the closed brain it removes', async () => {
    const rig = createRig({
      retire: { kind: 'retired', clean: false, phaseErrors: ['persistence'] },
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'local-busy' });
    expect(rig.deps.journal.list()).toEqual([
      expect.objectContaining({ state: 'converting', cloudProjectId: BRAIN_ID }),
    ]);
    const fetch = rig.deps.fetch;
    const taken = vi.spyOn(rig.deps, 'fetch').mockImplementation((url, init) =>
      init.method === 'POST' && new URL(url).pathname === '/v1/workspaces/ws-1/brains'
        ? Promise.resolve(
            json(
              {
                code: 'CONFLICT',
                message: 'alias taken',
                data: { requestId: 'r' },
              },
              409,
            ),
          )
        : fetch(url, init),
    );
    onTestFinished(() => taken.mockRestore());
    await rig.coordinator.start(rig.event, { ...INPUT, alias: 'team-notes-2' });
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'create-conflict' });
    expect(rig.cloud.deleted).toBe(true);
    expect(rig.deps.journal.list()).toEqual([]);
  });

  test('a local brain stopped by an earlier attempt reopens even when the retry fails before stopping it', async () => {
    const rig = createRig({
      retire: [
        { kind: 'retired', clean: false, phaseErrors: ['persistence'] },
        { kind: 'retired', clean: true, phaseErrors: [] },
      ],
      accountStatusSequence: [200, 503, 503, 503, 503, 503],
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'local-busy' });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'cloud-unavailable' });
    expect(rig.calls.filter((call) => call === 'retire')).toHaveLength(1);
    await rig.coordinator.dismiss(rig.event);
    expect(rig.calls).toContain(`reopen:/work/notes:${WINDOW}:folder`);
    expect(rig.calls).toContain('recipient:origin');
  });

  test('after its cloud brain is deleted, a kept moved folder has its move markers cleared and is forgotten', async () => {
    const rig = createRig();
    await rig.coordinator.start(rig.event, INPUT);
    await rig.settle();
    await rig.coordinator.dismiss(rig.event);
    rig.calls.length = 0;
    expect(await rig.coordinator.release(BRAIN_URL)).toEqual({ ok: true, folder: '/work/notes' });
    expect(rig.calls).toEqual(['host:clear']);
    expect(rig.hostRequests.at(-1)).toEqual({ kind: 'clear', project: BRAIN });
    expect(rig.deps.journal.findConverted(BRAIN_URL)).toBeNull();
  });

  test('a moved folder that is not on this computer keeps its release recorded until a recovery finds it back and clears it', async () => {
    const rig = createRig({ missing: ['/work/notes'] });
    await rig.coordinator.start(rig.event, INPUT);
    await rig.settle();
    await rig.coordinator.dismiss(rig.event);
    rig.calls.length = 0;
    expect(await rig.coordinator.release(BRAIN_URL)).toEqual({ ok: true, folder: null });
    expect(rig.calls).toEqual([]);
    expect(rig.deps.journal.findConverted(BRAIN_URL)).toBeNull();
    const [released] = rig.deps.journal.list();
    if (released === undefined) throw new Error('the release was not recorded');

    const stillMissing = createRig({ missing: ['/work/notes'] });
    stillMissing.deps.journal.upsert(released);
    await stillMissing.coordinator.recover();
    expect(stillMissing.calls).toEqual([]);
    expect(stillMissing.deps.journal.list()).toEqual([released]);

    const restored = createRig({ markedBy: released.attemptId });
    restored.deps.journal.upsert(released);
    await restored.coordinator.recover();
    expect(restored.calls).toEqual(['host:read-conversion', 'host:clear']);
    expect(restored.hostRequests.at(-1)).toEqual({ kind: 'clear', project: BRAIN });
    expect(restored.deps.journal.list()).toEqual([]);
    expect(restored.showRecoveredBrain).not.toHaveBeenCalled();
  });

  test('a recorded release never clears a different moved folder that now sits at the same path', async () => {
    const rig = createRig({ missing: ['/work/notes'] });
    await rig.coordinator.start(rig.event, INPUT);
    await rig.settle();
    await rig.coordinator.dismiss(rig.event);
    await rig.coordinator.release(BRAIN_URL);
    const [released] = rig.deps.journal.list();
    if (released === undefined) throw new Error('the release was not recorded');

    const replaced = createRig({ markedBy: 'a-later-move' });
    replaced.deps.journal.upsert(released);
    await replaced.coordinator.recover();

    expect(replaced.calls).toEqual(['host:read-conversion']);
    expect(replaced.deps.journal.list()).toEqual([]);
  });

  test('recovery keeps a recorded release whose folder shows no marker', async () => {
    const rig = createRig({ missing: ['/work/notes'] });
    await rig.coordinator.start(rig.event, INPUT);
    await rig.settle();
    await rig.coordinator.dismiss(rig.event);
    await rig.coordinator.release(BRAIN_URL);
    const [released] = rig.deps.journal.list();
    if (released === undefined) throw new Error('the release was not recorded');

    const unmarked = createRig();
    unmarked.deps.journal.upsert(released);
    await unmarked.coordinator.recover();

    expect(unmarked.calls).toEqual(['host:read-conversion']);
    expect(unmarked.deps.journal.list()).toEqual([released]);
  });

  test('a brain this computer never moved has nothing to release', async () => {
    const rig = createRig();
    expect(await rig.coordinator.release(BRAIN_URL)).toEqual({ ok: true, folder: null });
    expect(rig.calls).toEqual([]);
  });

  test('a brain moved without a folder keeps its local data when its cloud brain is deleted', async () => {
    const rig = createRig();
    rig.deps.journal.upsert({
      attemptId: 'app-only',
      state: 'converted',
      projectPath: '/apps/ok/projects/notes',
      project: {
        kind: 'app-only',
        projectDir: '/apps/ok/projects/notes',
        contentDir: null,
        name: 'notes',
      },
      projectUrl: BRAIN_URL,
      cloudProjectId: BRAIN_ID,
      projectName: 'notes',
      at: 1,
    });
    expect(await rig.coordinator.release(BRAIN_URL)).toEqual({ ok: true, folder: null });
    expect(rig.calls).toEqual([]);
    expect(rig.deps.journal.findConverted(BRAIN_URL)?.attemptId).toBe('app-only');
  });

  test('a release that cannot clear the markers says so, and the next recovery clears them', async () => {
    const clearFails = new Error('locator is read-only');
    const rig = createRig({ clearFails });
    await rig.coordinator.start(rig.event, INPUT);
    await rig.settle();
    await rig.coordinator.dismiss(rig.event);
    expect(await rig.coordinator.release(BRAIN_URL)).toEqual({
      ok: false,
      reason: 'unavailable',
      message: 'locator is read-only',
    });
    expect(rig.deps.journal.findConverted(BRAIN_URL)).toBeNull();

    const [released] = rig.deps.journal.list();
    if (released === undefined) throw new Error('the release was not recorded');
    const later = createRig({ markedBy: released.attemptId });
    later.deps.journal.upsert(released);
    await later.coordinator.recover();
    expect(later.calls).toEqual(['host:read-conversion', 'host:clear']);
    expect(later.deps.journal.list()).toEqual([]);
  });

  test('a recorded release leaves the journal readable by builds that know only the states they shipped with', async () => {
    const shippedStates = ['converting', 'sealed', 'converted'];
    const rig = createRig({ clearFails: new Error('locator is read-only') });
    await rig.coordinator.start(rig.event, INPUT);
    await rig.settle();
    await rig.coordinator.dismiss(rig.event);
    await rig.coordinator.release(BRAIN_URL);

    const written = JSON.parse(rig.journalText ?? 'null') as {
      readonly entries: readonly { readonly state: string }[];
    };
    expect(written.entries).toHaveLength(1);
    for (const entry of written.entries) expect(shippedStates).toContain(entry.state);
  });

  const INTERRUPTED = {
    attemptId: 'interrupted',
    state: 'converting',
    projectPath: '/work/notes',
    project: BRAIN,
    projectUrl: BRAIN_URL,
    cloudProjectId: BRAIN_ID,
    projectName: 'notes',
    at: 1,
  } as const satisfies ConversionJournalEntry;

  test('recovery after a move the app quit during restores the folder and deletes the unfinished cloud brain', async () => {
    const rig = createRig({ markedBy: 'interrupted' });
    rig.deps.journal.upsert(INTERRUPTED);
    await rig.coordinator.recover();
    expect(rig.calls).toEqual(['host:read-conversion', 'host:clear']);
    expect(rig.cloud.deleted).toBe(true);
    expect(rig.deps.journal.list()).toEqual([]);
  });

  test('recovery restores the folder while signed out and deletes the unfinished cloud brain at a later recovery', async () => {
    const signedOut = createRig({ markedBy: 'interrupted', signedIn: false });
    signedOut.deps.journal.upsert(INTERRUPTED);
    await signedOut.coordinator.recover();
    expect(signedOut.calls).toEqual(['host:read-conversion', 'host:clear']);
    expect(signedOut.cloud.deleted).toBe(false);
    expect(signedOut.deps.journal.list()).toEqual([INTERRUPTED]);

    const later = createRig();
    later.deps.journal.upsert(INTERRUPTED);
    await later.coordinator.recover();
    expect(later.calls).toEqual(['host:read-conversion']);
    expect(later.cloud.deleted).toBe(true);
    expect(later.deps.journal.list()).toEqual([]);
  });

  test('recovery keeps an interrupted move recorded while the cloud refuses to delete its brain', async () => {
    const rig = createRig({ markedBy: 'interrupted', deleteStatus: 409 });
    rig.deps.journal.upsert(INTERRUPTED);
    await rig.coordinator.recover();
    expect(rig.cloud.deleted).toBe(false);
    expect(rig.deps.journal.list()).toEqual([INTERRUPTED]);
  });

  test('recovery keeps an interrupted move recorded while the cloud answers that its brain is not found', async () => {
    const rig = createRig({ brainGone: true });
    rig.deps.journal.upsert(INTERRUPTED);
    await rig.coordinator.recover();
    expect(rig.deps.journal.list()).toEqual([INTERRUPTED]);
  });

  test('recovery that deletes the cloud brain while the folder is missing forgets the move once the folder returns with its marker', async () => {
    const away = createRig({ markedBy: 'interrupted', missing: [BRAIN.projectDir] });
    away.deps.journal.upsert(INTERRUPTED);
    await away.coordinator.recover();
    expect(away.calls).toEqual([]);
    expect(away.cloud.deleted).toBe(true);
    const [kept] = away.deps.journal.list();
    if (kept === undefined) throw new Error('the move was forgotten before its folder returned');

    const back = createRig({ markedBy: 'interrupted', brainGone: true });
    back.deps.journal.upsert(kept);
    await back.coordinator.recover();
    expect(back.calls).toEqual(['host:read-conversion', 'host:clear']);
    expect(back.deps.journal.list()).toEqual([]);
    expect(back.showRecoveredBrain).not.toHaveBeenCalled();
  });

  test('recovery offers the original brain when Cloud sealed before Desktop recorded it', async () => {
    const rig = createRig({ markedBy: 'interrupted', importSealed: true });
    rig.deps.journal.upsert(INTERRUPTED);
    await rig.coordinator.recover();
    expect(rig.calls).toEqual(['host:read-conversion', 'host:clear']);
    expect(rig.cloud.deleted).toBe(false);
    expect(rig.showRecoveredBrain).toHaveBeenCalledExactlyOnceWith({
      projectUrl: BRAIN_URL,
      projectName: INPUT.name,
    });
    expect(rig.deps.journal.list()).toEqual([]);
  });

  const SEALED = { ...INTERRUPTED, state: 'sealed' } as const;

  test.each(['converting', 'converted'] as const)(
    'after a sealed move with a %s marker, relaunch restores local access and offers the same cloud brain once',
    async (markerState) => {
      const rig = createRig({ markedBy: SEALED.attemptId, markerState });
      rig.deps.journal.upsert(SEALED);
      await rig.coordinator.recover();
      await rig.coordinator.recover();
      expect(rig.calls).toEqual(['host:read-conversion', 'host:clear']);
      expect(rig.cloud.log).not.toContain(`DELETE /v1/brains/${BRAIN_ID}`);
      expect(rig.cloud.log).not.toContainEqual(IMPORT_CANCELLED);
      expect(rig.showRecoveredBrain).toHaveBeenCalledExactlyOnceWith({
        projectUrl: BRAIN_URL,
        projectName: INPUT.name,
      });
      expect(rig.deps.journal.list()).toEqual([]);
    },
  );

  test('a signed-out relaunch restores the folder and keeps the sealed destination for a later launch', async () => {
    const signedOut = createRig({ markedBy: SEALED.attemptId, signedIn: false });
    signedOut.deps.journal.upsert(SEALED);
    await signedOut.coordinator.recover();
    expect(signedOut.calls).toEqual(['host:read-conversion', 'host:clear']);
    expect(signedOut.showRecoveredBrain).not.toHaveBeenCalled();
    expect(signedOut.deps.journal.list()).toEqual([SEALED]);

    const later = createRig({ journalText: signedOut.journalText });
    await later.coordinator.recover();
    expect(later.showRecoveredBrain).toHaveBeenCalledExactlyOnceWith({
      projectUrl: BRAIN_URL,
      projectName: INPUT.name,
    });
    expect(later.deps.journal.list()).toEqual([]);
  });

  test('signing in after a signed-out relaunch offers the sealed brain before the same folder is moved again', async () => {
    const access: { markedBy: string; signedIn: boolean } = {
      markedBy: SEALED.attemptId,
      signedIn: false,
    };
    const rig = createRig(access);
    rig.deps.journal.upsert(SEALED);
    await rig.coordinator.recover();
    expect(rig.showRecoveredBrain).not.toHaveBeenCalled();

    access.signedIn = true;
    expect(await rig.coordinator.preview(rig.event, false)).toMatchObject({ ok: true });
    expect(rig.showRecoveredBrain).toHaveBeenCalledExactlyOnceWith({
      projectUrl: BRAIN_URL,
      projectName: INPUT.name,
    });
    expect(rig.deps.journal.list()).toEqual([]);

    await rig.coordinator.preview(rig.event, false);
    expect(rig.showRecoveredBrain).toHaveBeenCalledOnce();
  });

  test('a sealed brain the account cannot find stays recorded and leaves a new move of the folder open', async () => {
    const access: { markedBy: string; signedIn: boolean; brainGone: boolean } = {
      markedBy: SEALED.attemptId,
      signedIn: false,
      brainGone: true,
    };
    const rig = createRig(access);
    rig.deps.journal.upsert(SEALED);
    await rig.coordinator.recover();
    access.signedIn = true;
    expect(await rig.coordinator.preview(rig.event, false)).toMatchObject({ ok: true });
    expect(rig.showRecoveredBrain).not.toHaveBeenCalled();
    expect(rig.deps.journal.list()).toEqual([SEALED]);
  });

  function tracked<T>(promise: Promise<T>) {
    let settled = false;
    void promise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    return { promise, settled: () => settled };
  }

  async function expectStillWaiting(previewing: { settled: () => boolean }) {
    await expect(
      vi.waitFor(() => expect(previewing.settled()).toBe(true), { timeout: 250, interval: 10 }),
    ).rejects.toThrow();
  }

  const OFFERED = { projectUrl: BRAIN_URL, projectName: INPUT.name };

  test('signing in after a signed-out relaunch offers a brain Cloud sealed before Desktop recorded it, and the preview waits for the answer', async () => {
    const access: { markedBy: string; importSealed: boolean; signedIn: boolean } = {
      markedBy: INTERRUPTED.attemptId,
      importSealed: true,
      signedIn: false,
    };
    const rig = createRig(access);
    rig.deps.journal.upsert(INTERRUPTED);
    await rig.coordinator.recover();
    expect(rig.showRecoveredBrain).not.toHaveBeenCalled();
    expect(rig.deps.journal.list()).toEqual([INTERRUPTED]);

    access.signedIn = true;
    const notice = Promise.withResolvers<void>();
    rig.showRecoveredBrain.mockReturnValueOnce(notice.promise);
    const previewing = tracked(rig.coordinator.preview(rig.event, false));
    await vi.waitFor(() => expect(rig.showRecoveredBrain).toHaveBeenCalledExactlyOnceWith(OFFERED));
    expect(previewing.settled()).toBe(false);
    notice.resolve();
    expect(await previewing.promise).toMatchObject({ ok: true });
    expect(rig.cloud.deleted).toBe(false);
    expect(rig.deps.journal.list()).toEqual([]);
  });

  test('signing in after a signed-out relaunch deletes the unfinished brain once when two previews overlap', async () => {
    const lookup = Promise.withResolvers<void>();
    let hold: Promise<void> | undefined;
    const access: { markedBy: string; signedIn: boolean; brainReadDelay: () => Promise<void> } = {
      markedBy: INTERRUPTED.attemptId,
      signedIn: false,
      brainReadDelay: async () => {
        const held = hold;
        hold = undefined;
        await held;
      },
    };
    const rig = createRig(access);
    rig.deps.journal.upsert(INTERRUPTED);
    await rig.coordinator.recover();
    expect(rig.deps.journal.list()).toEqual([INTERRUPTED]);

    access.signedIn = true;
    hold = lookup.promise;
    const first = rig.coordinator.preview(rig.event, false);
    await vi.waitFor(() => expect(rig.cloud.log).toContain(`GET /v1/brains/${BRAIN_ID}`));
    const second = rig.coordinator.preview(rig.event, false);
    lookup.resolve();
    expect(await Promise.all([first, second])).toMatchObject([{ ok: true }, { ok: true }]);
    expect(rig.cloud.log.filter((entry) => entry === `DELETE /v1/brains/${BRAIN_ID}`)).toHaveLength(
      1,
    );
    expect(rig.showRecoveredBrain).not.toHaveBeenCalled();
    expect(rig.deps.journal.list()).toEqual([]);
  });

  test('a recovery notice that fails at launch is offered again when the folder is next moved', async () => {
    const rig = createRig({ markedBy: SEALED.attemptId });
    rig.deps.journal.upsert(SEALED);
    rig.showRecoveredBrain.mockRejectedValueOnce(new Error('window closed'));
    await rig.coordinator.recover();
    expect(rig.deps.journal.list()).toEqual([SEALED]);

    expect(await rig.coordinator.preview(rig.event, false)).toMatchObject({ ok: true });
    expect(rig.showRecoveredBrain).toHaveBeenCalledTimes(2);
    expect(rig.showRecoveredBrain).toHaveBeenLastCalledWith(OFFERED);
    expect(rig.deps.journal.list()).toEqual([]);
  });

  test('a preview opened while the launch check is still looking up the sealed brain waits for its one notice', async () => {
    const lookup = Promise.withResolvers<void>();
    const rig = createRig({ markedBy: SEALED.attemptId, brainReadDelay: () => lookup.promise });
    rig.deps.journal.upsert(SEALED);
    const notice = Promise.withResolvers<void>();
    rig.showRecoveredBrain.mockReturnValueOnce(notice.promise);
    const recovering = rig.coordinator.recover();
    await vi.waitFor(() => expect(rig.cloud.log).toContain(`GET /v1/brains/${BRAIN_ID}`));

    const previewing = tracked(rig.coordinator.preview(rig.event, false));
    lookup.resolve();
    await vi.waitFor(() => expect(rig.showRecoveredBrain).toHaveBeenCalledOnce());
    await expectStillWaiting(previewing);
    notice.resolve();
    expect(await previewing.promise).toMatchObject({ ok: true });
    await recovering;
    expect(rig.showRecoveredBrain).toHaveBeenCalledExactlyOnceWith(OFFERED);
    expect(rig.cloud.log.filter((entry) => entry === `GET /v1/brains/${BRAIN_ID}`)).toHaveLength(1);
    expect(rig.deps.journal.list()).toEqual([]);
  });

  test('a preview opened while the launch notice is waiting for an answer waits for it instead of moving on', async () => {
    const rig = createRig({ markedBy: SEALED.attemptId });
    rig.deps.journal.upsert(SEALED);
    const notice = Promise.withResolvers<void>();
    rig.showRecoveredBrain.mockReturnValueOnce(notice.promise);
    const recovering = rig.coordinator.recover();
    await vi.waitFor(() => expect(rig.showRecoveredBrain).toHaveBeenCalledOnce());

    const previewing = tracked(rig.coordinator.preview(rig.event, false));
    await expectStillWaiting(previewing);
    notice.resolve();
    expect(await previewing.promise).toMatchObject({ ok: true });
    await recovering;
    expect(rig.showRecoveredBrain).toHaveBeenCalledExactlyOnceWith(OFFERED);
    expect(rig.deps.journal.list()).toEqual([]);
  });

  test('two overlapping previews after sign-in show the recovered brain once', async () => {
    const lookup = Promise.withResolvers<void>();
    let hold: Promise<void> | undefined;
    const access: { markedBy: string; signedIn: boolean; brainReadDelay: () => Promise<void> } = {
      markedBy: SEALED.attemptId,
      signedIn: false,
      brainReadDelay: async () => {
        const held = hold;
        hold = undefined;
        await held;
      },
    };
    const rig = createRig(access);
    rig.deps.journal.upsert(SEALED);
    await rig.coordinator.recover();

    access.signedIn = true;
    hold = lookup.promise;
    const first = rig.coordinator.preview(rig.event, false);
    await vi.waitFor(() => expect(rig.cloud.log).toContain(`GET /v1/brains/${BRAIN_ID}`));
    const second = rig.coordinator.preview(rig.event, false);
    lookup.resolve();
    expect(await Promise.all([first, second])).toMatchObject([{ ok: true }, { ok: true }]);
    expect(rig.showRecoveredBrain).toHaveBeenCalledExactlyOnceWith(OFFERED);
    expect(rig.deps.journal.list()).toEqual([]);
  });

  test('an unanswered recovery notice does not hold up the cloud check of a later interrupted move', async () => {
    const laterBrainId = '33333333-3333-4333-8333-333333333333';
    const rig = createRig({ markedBy: SEALED.attemptId });
    rig.deps.journal.upsert(SEALED);
    rig.deps.journal.upsert({
      ...INTERRUPTED,
      attemptId: 'later',
      projectPath: '/work/other',
      project: { ...BRAIN, projectDir: '/work/other', contentDir: '/work/other' },
      projectUrl: `${ORIGIN}/brains/${laterBrainId}`,
      cloudProjectId: laterBrainId,
    });
    const notice = Promise.withResolvers<void>();
    rig.showRecoveredBrain.mockReturnValueOnce(notice.promise);
    const recovering = rig.coordinator.recover();
    await vi.waitFor(() => expect(rig.showRecoveredBrain).toHaveBeenCalledOnce());
    expect(rig.cloud.log).toContain(`GET /v1/brains/${laterBrainId}`);
    notice.resolve();
    await recovering;
    expect(rig.deps.journal.list().map((entry) => entry.attemptId)).toEqual(['later']);
  });

  const OTHER_BRAIN_ID = '44444444-4444-4444-8444-444444444444';
  const OTHER_OFFERED = {
    projectUrl: `${ORIGIN}/brains/${OTHER_BRAIN_ID}`,
    projectName: 'Other notes',
  };

  function sealedIn(folder: string, attemptId: string) {
    return {
      ...SEALED,
      attemptId,
      projectPath: folder,
      project: { ...BRAIN, projectDir: folder, contentDir: folder },
      projectUrl: OTHER_OFFERED.projectUrl,
      cloudProjectId: OTHER_BRAIN_ID,
    };
  }

  test("a preview gets its own folder's offer while launch recovery is still restoring another folder", async () => {
    const restoring = Promise.withResolvers<void>();
    const rig = createRig({
      markedBy: SEALED.attemptId,
      otherBrains: { [OTHER_BRAIN_ID]: { name: OTHER_OFFERED.projectName } },
      readConversionDelay: (project) =>
        project.projectDir === '/work/other' ? restoring.promise : undefined,
    });
    rig.deps.journal.upsert(sealedIn('/work/other', 'other'));
    rig.deps.journal.upsert(SEALED);
    const notice = Promise.withResolvers<void>();
    rig.showRecoveredBrain.mockImplementation((brain) =>
      brain.projectUrl === BRAIN_URL ? notice.promise : Promise.resolve(),
    );
    const recovering = rig.coordinator.recover();

    const previewing = tracked(rig.coordinator.preview(rig.event, false));
    await vi.waitFor(() => expect(rig.showRecoveredBrain).toHaveBeenCalledExactlyOnceWith(OFFERED));
    await expectStillWaiting(previewing);
    notice.resolve();
    expect(await previewing.promise).toMatchObject({ ok: true });
    expect(rig.showRecoveredBrain).toHaveBeenCalledOnce();

    restoring.resolve();
    await recovering;
    expect(rig.showRecoveredBrain).toHaveBeenCalledTimes(2);
    expect(rig.showRecoveredBrain).toHaveBeenLastCalledWith(OTHER_OFFERED);
    expect(rig.deps.journal.list()).toEqual([]);
  });

  test('a preview of a folder with no interrupted move does not wait for another folder that is still restoring', async () => {
    const restoring = Promise.withResolvers<void>();
    const rig = createRig({
      otherBrains: { [OTHER_BRAIN_ID]: { name: OTHER_OFFERED.projectName } },
      readConversionDelay: (project) =>
        project.projectDir === '/work/other' ? restoring.promise : undefined,
    });
    rig.deps.journal.upsert(sealedIn('/work/other', 'other'));
    const recovering = rig.coordinator.recover();
    await vi.waitFor(() => expect(rig.calls).toEqual(['host:read-conversion']));

    expect(await rig.coordinator.preview(rig.event, false)).toMatchObject({ ok: true });
    expect(rig.showRecoveredBrain).not.toHaveBeenCalled();

    restoring.resolve();
    await recovering;
    expect(rig.showRecoveredBrain).toHaveBeenCalledExactlyOnceWith(OTHER_OFFERED);
    expect(rig.deps.journal.list()).toEqual([]);
  });

  test('a preview waits for every interrupted move of its own folder to finish restoring', async () => {
    const restoring = Promise.withResolvers<void>();
    let reads = 0;
    const rig = createRig({
      markedBy: SEALED.attemptId,
      otherBrains: { [OTHER_BRAIN_ID]: { name: OTHER_OFFERED.projectName } },
      readConversionDelay: () => (++reads === 2 ? restoring.promise : undefined),
    });
    rig.deps.journal.upsert(SEALED);
    rig.deps.journal.upsert(sealedIn('/work/notes', 'later'));
    const recovering = rig.coordinator.recover();
    await vi.waitFor(() =>
      expect(rig.calls).toEqual(['host:read-conversion', 'host:clear', 'host:read-conversion']),
    );

    const previewing = tracked(rig.coordinator.preview(rig.event, false));
    await expectStillWaiting(previewing);
    expect(rig.showRecoveredBrain).not.toHaveBeenCalled();
    restoring.resolve();
    expect(await previewing.promise).toMatchObject({ ok: true });
    await recovering;
    expect(rig.showRecoveredBrain).toHaveBeenCalledTimes(2);
    expect(rig.showRecoveredBrain).toHaveBeenCalledWith(OFFERED);
    expect(rig.showRecoveredBrain).toHaveBeenCalledWith(OTHER_OFFERED);
    expect(rig.deps.journal.list()).toEqual([]);
  });

  test("a preview gets its folder's offer while the cloud check of a missing folder's move is still running", async () => {
    const lookup = Promise.withResolvers<void>();
    const rig = createRig({
      markedBy: 'notes',
      missing: ['/work/away'],
      brainReadDelay: () => lookup.promise,
      otherBrains: { [OTHER_BRAIN_ID]: { name: OTHER_OFFERED.projectName } },
    });
    rig.deps.journal.upsert({
      ...INTERRUPTED,
      attemptId: 'away',
      projectPath: '/work/away',
      project: { ...BRAIN, projectDir: '/work/away', contentDir: '/work/away' },
    });
    rig.deps.journal.upsert(sealedIn('/work/notes', 'notes'));
    const notice = Promise.withResolvers<void>();
    rig.showRecoveredBrain.mockReturnValueOnce(notice.promise);
    const recovering = rig.coordinator.recover();
    await vi.waitFor(() => expect(rig.cloud.log).toContain(`GET /v1/brains/${BRAIN_ID}`));

    const previewing = tracked(rig.coordinator.preview(rig.event, false));
    await vi.waitFor(() =>
      expect(rig.showRecoveredBrain).toHaveBeenCalledExactlyOnceWith(OTHER_OFFERED),
    );
    expect(previewing.settled()).toBe(false);
    notice.resolve();
    expect(await previewing.promise).toMatchObject({ ok: true });
    lookup.resolve();
    await recovering;
    expect(rig.showRecoveredBrain).toHaveBeenCalledExactlyOnceWith(OTHER_OFFERED);
    expect(rig.deps.journal.list().map((entry) => entry.attemptId)).toEqual(['away']);
  });

  test('two restored moves with sealed brains each offer their brain, one notice at a time', async () => {
    const rig = createRig({
      markedBy: SEALED.attemptId,
      otherBrains: { [OTHER_BRAIN_ID]: { name: OTHER_OFFERED.projectName } },
    });
    rig.deps.journal.upsert(SEALED);
    rig.deps.journal.upsert(sealedIn('/work/other', 'other'));
    const first = Promise.withResolvers<void>();
    rig.showRecoveredBrain.mockReturnValueOnce(first.promise);
    const recovering = rig.coordinator.recover();
    await vi.waitFor(() => expect(rig.showRecoveredBrain).toHaveBeenCalledOnce());
    await vi.waitFor(() => {
      expect(rig.cloud.log).toContain(`GET /v1/brains/${BRAIN_ID}`);
      expect(rig.cloud.log).toContain(`GET /v1/brains/${OTHER_BRAIN_ID}`);
    });
    await expect(
      vi.waitFor(() => expect(rig.showRecoveredBrain).toHaveBeenCalledTimes(2), {
        timeout: 250,
        interval: 10,
      }),
    ).rejects.toThrow();

    first.resolve();
    await recovering;
    expect(rig.showRecoveredBrain).toHaveBeenCalledTimes(2);
    expect(rig.showRecoveredBrain).toHaveBeenCalledWith(OFFERED);
    expect(rig.showRecoveredBrain).toHaveBeenCalledWith(OTHER_OFFERED);
    expect(rig.deps.journal.list()).toEqual([]);
  });

  test('a preview still runs after launch recovery fails while restoring folders', async () => {
    const rig = createRig();
    rig.deps.journal.upsert(SEALED);
    vi.spyOn(rig.deps, 'pathExists').mockImplementationOnce(() => {
      throw new Error('disk gone');
    });
    await expect(rig.coordinator.recover()).rejects.toThrow('disk gone');
    expect(await rig.coordinator.preview(rig.event, false)).toMatchObject({ ok: true });
    expect(rig.deps.journal.list()).toEqual([SEALED]);
  });

  test('recovery deletes an unfinished import on its own server after the launcher switches servers', async () => {
    const rig = createRig({ markedBy: 'interrupted', launcherOrigin: 'https://other.example' });
    rig.deps.journal.upsert(INTERRUPTED);
    await rig.coordinator.recover();
    expect(rig.cloud.deleted).toBe(true);
    expect(rig.deps.journal.list()).toEqual([]);
  });

  test('closing a later move of the same folder leaves a sealed destination on another server recoverable', async () => {
    const rig = createRig({ markedBy: SEALED.attemptId, convertedMarkFails: FOLDER_HELD });
    const earlier = { ...SEALED, projectUrl: `https://other.example/brains/${BRAIN_ID}` };
    rig.deps.journal.upsert(earlier);
    await rig.coordinator.recover();
    expect(rig.showRecoveredBrain).not.toHaveBeenCalled();
    expect(rig.cloud.log).toEqual([]);

    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'needs-attention' });
    await rig.coordinator.dismiss(rig.event);
    expect(rig.deps.journal.list()).toEqual([earlier]);
  });

  test('a sealed move stays recorded until the recovery notice completes', async () => {
    const rig = createRig({ markedBy: SEALED.attemptId });
    rig.deps.journal.upsert(SEALED);
    rig.showRecoveredBrain.mockRejectedValueOnce(new Error('window closed'));
    await rig.coordinator.recover();
    expect(rig.deps.journal.list()).toEqual([SEALED]);
    await rig.coordinator.recover();
    expect(rig.showRecoveredBrain).toHaveBeenCalledTimes(2);
    expect(rig.deps.journal.list()).toEqual([]);
  });

  test('recovery after the app quit mid-upload cancels the open import and deletes the cloud brain', async () => {
    const uploading = Promise.withResolvers<void>();
    const quit = createRig({
      batchDelay: () => {
        uploading.resolve();
        return new Promise<void>(() => {});
      },
    });
    await quit.coordinator.start(quit.event, INPUT);
    await uploading.promise;
    expect(quit.cloud.log).toContainEqual(
      expect.stringMatching(new RegExp(`^PUT ${IMPORTS_PATH}[^/]+$`)),
    );
    const [recorded] = quit.deps.journal.list();
    if (recorded === undefined) throw new Error('the interrupted move was not recorded');

    const relaunched = createRig({ cloud: quit.cloud, markedBy: recorded.attemptId });
    relaunched.deps.journal.upsert(recorded);
    await relaunched.coordinator.recover();
    expect(relaunched.calls).toEqual(['host:read-conversion', 'host:clear']);
    expect(relaunched.cloud.deleted).toBe(true);
    expect(relaunched.deps.journal.list()).toEqual([]);
  });

  test('recovery keeps the cloud brain and its record when the open import cannot be cancelled', async () => {
    const rig = createRig({ markedBy: 'interrupted' });
    const fetch = rig.deps.fetch;
    const busy = vi.spyOn(rig.deps, 'fetch').mockImplementation((url, init) =>
      init.method === 'DELETE' && new URL(url).pathname.startsWith(IMPORTS_PATH)
        ? Promise.resolve(
            importRefusal(503, 'SERVICE_UNAVAILABLE', 'Cloud is busy', {
              type: 'urn:openknowledge:error:api-unavailable',
            }),
          )
        : fetch(url, init),
    );
    onTestFinished(() => busy.mockRestore());
    rig.deps.journal.upsert(INTERRUPTED);
    await rig.coordinator.recover();
    expect(rig.calls).toEqual(['host:read-conversion', 'host:clear']);
    expect(rig.cloud.deleted).toBe(false);
    expect(rig.deps.journal.list()).toEqual([INTERRUPTED]);
  });

  test('recovery retries a 503 STORAGE_ERROR with Retry-After when cancelling an open import', async () => {
    const rig = createRig({ markedBy: 'interrupted' });
    const fetch = rig.deps.fetch;
    let deletes = 0;
    const transient = vi.spyOn(rig.deps, 'fetch').mockImplementation((url, init) => {
      if (init.method === 'DELETE' && new URL(url).pathname.startsWith(IMPORTS_PATH)) {
        deletes += 1;
        if (deletes === 1)
          return Promise.resolve(
            Response.json(
              { code: 'STORAGE_ERROR', message: 'Uploaded attachments could not be removed' },
              { status: 503, headers: { 'retry-after': '1' } },
            ),
          );
      }
      return fetch(url, init);
    });
    onTestFinished(() => transient.mockRestore());
    rig.deps.journal.upsert(INTERRUPTED);
    await rig.coordinator.recover();
    expect(deletes).toBe(2);
    expect(rig.cloud.deleted).toBe(true);
    expect(rig.deps.journal.list()).toEqual([]);
  });

  test('register retries 409 IMPORT_CLEANUP_PENDING with Retry-After and completes the move', async () => {
    const rig = createRig();
    const fetch = rig.deps.fetch;
    let registers = 0;
    const cleanupPending = vi.spyOn(rig.deps, 'fetch').mockImplementation((url, init) => {
      const path = new URL(url).pathname;
      if (
        init.method === 'PUT' &&
        path.startsWith(IMPORTS_PATH) &&
        !path.includes('/batches/') &&
        !path.endsWith('/asset')
      ) {
        registers += 1;
        if (registers === 1)
          return Promise.resolve(
            Response.json(
              { code: 'IMPORT_CLEANUP_PENDING', message: 'Previous import cleanup is running.' },
              { status: 409, headers: { 'retry-after': '1' } },
            ),
          );
      }
      return fetch(url, init);
    });
    onTestFinished(() => cleanupPending.mockRestore());
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready' });
    expect(registers).toBe(2);
  });

  test('recovery restores the folder without waiting on the cloud', async () => {
    const cloudAnswers = Promise.withResolvers<void>();
    const rig = createRig({ markedBy: 'interrupted', brainReadDelay: () => cloudAnswers.promise });
    onTestFinished(() => cloudAnswers.resolve());
    rig.deps.journal.upsert(INTERRUPTED);
    const recovering = rig.coordinator.recover();
    await vi.waitFor(() => expect(rig.calls).toEqual(['host:read-conversion', 'host:clear']));
    cloudAnswers.resolve();
    await recovering;
    expect(rig.cloud.deleted).toBe(true);
  });

  test('a move the app quits during while the local brain stops is recorded, and recovery deletes its cloud brain', async () => {
    const rig = createRig();
    const stopping = vi
      .spyOn(rig.deps, 'retire')
      .mockImplementation(() => new Promise<RetireOutcome>(() => {}));
    onTestFinished(() => stopping.mockRestore());
    await rig.coordinator.start(rig.event, INPUT);
    await vi.waitFor(() => expect(stopping).toHaveBeenCalled());
    const [recorded] = rig.deps.journal.list();
    expect(recorded).toMatchObject({ state: 'converting', cloudProjectId: BRAIN_ID });
    if (recorded === undefined) throw new Error('the move was not recorded');

    const relaunched = createRig();
    relaunched.deps.journal.upsert(recorded);
    await relaunched.coordinator.recover();
    expect(relaunched.cloud.deleted).toBe(true);
    expect(relaunched.deps.journal.list()).toEqual([]);
  });

  test('a failed move keeps its cancelled cloud brain recorded, and recovery after a quit deletes it', async () => {
    const rig = createRig({ sealMismatch: true });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'receipt-mismatch' });
    expect(rig.cloud.deleted).toBe(false);
    const [recorded] = rig.deps.journal.list();
    expect(recorded).toMatchObject({ state: 'converting', cloudProjectId: BRAIN_ID });
    if (recorded === undefined) throw new Error('the kept cloud brain was not recorded');

    const relaunched = createRig();
    relaunched.deps.journal.upsert(recorded);
    await relaunched.coordinator.recover();
    expect(relaunched.cloud.deleted).toBe(true);
    expect(relaunched.deps.journal.list()).toEqual([]);
  });

  test('closing a failed move deletes its cancelled cloud brain and its record', async () => {
    const rig = createRig({ sealMismatch: true });
    await rig.coordinator.start(rig.event, INPUT);
    await rig.settle();
    await rig.coordinator.dismiss(rig.event);
    expect(rig.cloud.deleted).toBe(true);
    expect(rig.deps.journal.list()).toEqual([]);
  });

  test('closing a failed move keeps its record while the cloud refuses to delete its brain', async () => {
    const rig = createRig({ sealMismatch: true, deleteStatus: 409 });
    await rig.coordinator.start(rig.event, INPUT);
    await rig.settle();
    await rig.coordinator.dismiss(rig.event);
    expect(rig.cloud.log).toContain(`DELETE /v1/brains/${BRAIN_ID}`);
    expect(rig.cloud.deleted).toBe(false);
    expect(rig.deps.journal.list()).toEqual([
      expect.objectContaining({ state: 'converting', cloudProjectId: BRAIN_ID }),
    ]);
  });

  test('a failed move whose import cannot be cancelled keeps its record while the cloud refuses to delete its brain', async () => {
    const rig = createRig({ sealMismatch: true, deleteStatus: 409 });
    const fetch = rig.deps.fetch;
    const busy = vi.spyOn(rig.deps, 'fetch').mockImplementation((url, init) =>
      init.method === 'DELETE' && new URL(url).pathname.startsWith(IMPORTS_PATH)
        ? Promise.resolve(
            importRefusal(503, 'SERVICE_UNAVAILABLE', 'Cloud is busy', {
              type: 'urn:openknowledge:error:api-unavailable',
            }),
          )
        : fetch(url, init),
    );
    onTestFinished(() => busy.mockRestore());
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'receipt-mismatch' });
    expect(rig.cloud.log).toContain(`DELETE /v1/brains/${BRAIN_ID}`);
    expect(rig.cloud.deleted).toBe(false);
    expect(rig.deps.journal.list()).toEqual([
      expect.objectContaining({ state: 'converting', cloudProjectId: BRAIN_ID }),
    ]);
  });

  test('a retry that reuses the cancelled cloud brain leaves one record for that brain', async () => {
    const rig = createRig({
      retire: [
        { kind: 'retired', clean: false, phaseErrors: ['persistence'] },
        { kind: 'retired', clean: true, phaseErrors: [] },
      ],
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'local-busy' });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready', projectUrl: BRAIN_URL });
    expect(rig.cloud.createKeys).toHaveLength(1);
    expect(rig.deps.journal.list()).toEqual([
      expect.objectContaining({ state: 'converted', projectUrl: BRAIN_URL }),
    ]);
  });

  test('closing a retry that failed renaming the reused cloud brain deletes the brain and forgets every record of it', async () => {
    const rig = createRig({
      retire: { kind: 'retired', clean: false, phaseErrors: ['persistence'] },
    });
    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'local-busy' });
    const fetch = rig.deps.fetch;
    const readOnly = vi.spyOn(rig.deps, 'fetch').mockImplementation((url, init) =>
      init.method === 'PATCH' && new URL(url).pathname === `/v1/brains/${BRAIN_ID}`
        ? Promise.resolve(
            json(
              {
                code: 'WORKSPACE_READ_ONLY',
                message: 'This workspace is read-only.',
                data: { reasons: ['workspace_read_only'] },
              },
              409,
            ),
          )
        : fetch(url, init),
    );
    onTestFinished(() => readOnly.mockRestore());
    await rig.coordinator.start(rig.event, { ...INPUT, name: 'Second name' });
    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'workspace-read-only' });
    await rig.coordinator.dismiss(rig.event);
    expect(rig.cloud.deleted).toBe(true);
    expect(rig.deps.journal.list()).toEqual([]);
  });
});

function exportedAttachment(
  relPath: string,
  size: number,
  content: string = relPath,
): ConvertExportSummary['attachments'][number] {
  return {
    relPath,
    absPath: `/work/notes/${relPath}`,
    size,
    sha256: createHash('sha256').update(content).digest('hex'),
    contentType: 'image/png',
  };
}

function rateLimited(): Response {
  return importRefusal(
    429,
    'TOO_MANY_REQUESTS',
    'Too many attachments are uploading; retry shortly',
    { type: 'urn:openknowledge:error:rate-limited' },
    { 'retry-after': '1' },
  );
}

function slotExpired(): Response {
  return importRefusal(408, 'REQUEST_TIMEOUT', 'The asset body did not arrive in time', undefined, {
    'retry-after': '5',
  });
}

function pathTaken(path: string): Response {
  return importRefusal(409, 'ASSET_NAME_REFUSED', 'Another attachment already uses this path', {
    nameReason: 'name_taken',
    clashesWith: path,
  });
}

function createAssetGate() {
  const held = new Map<
    string,
    {
      readonly sha256: string;
      readonly answer: (response: Response | undefined) => void;
      readonly overlaps: Set<string>;
    }
  >();
  const overlaps = new Map<string, ReadonlySet<string>>();
  const sameBytesInFlight: (readonly [string, string])[] = [];
  const arrived: string[] = [];
  const waiters: { readonly count: number; readonly resolve: () => void }[] = [];
  let peak = 0;
  let opened = false;
  function release(relPath: string, response?: Response): void {
    const entry = held.get(relPath);
    if (entry === undefined) throw new Error(`${relPath} is not in flight`);
    held.delete(relPath);
    entry.answer(response);
  }
  function releaseAll(): void {
    for (const relPath of held.keys()) release(relPath);
  }
  return {
    arrived,
    sameBytesInFlight,
    get held(): readonly string[] {
      return [...held.keys()];
    },
    get peak(): number {
      return peak;
    },
    overlapsWith(relPath: string): readonly string[] {
      const seen = overlaps.get(relPath);
      if (seen === undefined) throw new Error(`${relPath} never arrived`);
      return [...seen];
    },
    answer({
      relPath,
      sha256,
    }: {
      readonly relPath: string;
      readonly sha256: string;
    }): Promise<Response | undefined> {
      const turn = Promise.withResolvers<Response | undefined>();
      const entry = { sha256, answer: turn.resolve, overlaps: new Set(held.keys()) };
      for (const [other, inFlight] of held) {
        inFlight.overlaps.add(relPath);
        if (inFlight.sha256 === sha256) sameBytesInFlight.push([other, relPath]);
      }
      held.set(relPath, entry);
      overlaps.set(relPath, entry.overlaps);
      arrived.push(relPath);
      peak = Math.max(peak, held.size);
      for (const waiter of waiters) if (arrived.length >= waiter.count) waiter.resolve();
      if (opened) release(relPath);
      return turn.promise;
    },
    arrivals(count: number): Promise<void> {
      const reached = Promise.withResolvers<void>();
      if (arrived.length >= count) reached.resolve();
      else waiters.push({ count, resolve: reached.resolve });
      return reached.promise;
    },
    release,
    releaseAll,
    open(): void {
      opened = true;
      releaseAll();
    },
  };
}

describe('attachments moving to the cloud', () => {
  test('small attachments upload as many at once as the client allows itself, and each one that lands lets the next start', async () => {
    const smalls = Array.from({ length: 2 * CLOUD_IMPORT_MAX_CONCURRENT_UPLOADS + 1 }, (_, index) =>
      exportedAttachment(`media/small-${index}.png`, CLOUD_IMPORT_SHARED_UPLOAD_MAX_BYTES),
    );
    const batches = EXPORTED.batchFiles.length;
    const total = batches + smalls.length;
    const gate = createAssetGate();
    const rig = createRig({
      exported: { ...EXPORTED, attachments: smalls },
      assetGate: gate.answer,
    });
    await rig.coordinator.start(rig.event, INPUT);

    for (let landed = 0; landed <= smalls.length - CLOUD_IMPORT_MAX_CONCURRENT_UPLOADS; landed++) {
      await gate.arrivals(CLOUD_IMPORT_MAX_CONCURRENT_UPLOADS + landed);
      expect(gate.held).toHaveLength(CLOUD_IMPORT_MAX_CONCURRENT_UPLOADS);
      expect(rig.coordinator.status(rig.event)?.progress).toEqual({
        done: batches + landed,
        total,
      });
      gate.release(gate.held[0]);
    }
    gate.releaseAll();
    await rig.exportRemoved;

    expect(rig.coordinator.status(rig.event)).toMatchObject({ stage: 'ready', problem: null });
    expect(gate.peak).toBe(CLOUD_IMPORT_MAX_CONCURRENT_UPLOADS);
    expect(gate.arrived.toSorted()).toEqual(smalls.map((small) => small.relPath).toSorted());
  });

  test('an attachment too large to share the uplink inside the upload window uploads with nothing else in flight', async () => {
    const tooLarge = CLOUD_IMPORT_SHARED_UPLOAD_MAX_BYTES + 1;
    const largeFirst = exportedAttachment('media/large-first.mov', tooLarge);
    const largeMiddle = exportedAttachment('media/large-middle.mov', tooLarge);
    const atLimit = exportedAttachment('media/at-limit.png', CLOUD_IMPORT_SHARED_UPLOAD_MAX_BYTES);
    const smalls = Array.from({ length: CLOUD_IMPORT_MAX_CONCURRENT_UPLOADS - 1 }, (_, index) =>
      exportedAttachment(`media/small-${index}.png`, 3),
    );
    const attachments = [largeFirst, atLimit, largeMiddle, ...smalls];
    const gate = createAssetGate();
    const rig = createRig({
      exported: { ...EXPORTED, attachments },
      assetGate: gate.answer,
    });
    await rig.coordinator.start(rig.event, INPUT);

    await gate.arrivals(CLOUD_IMPORT_MAX_CONCURRENT_UPLOADS);
    expect(gate.held.toSorted()).toEqual(
      [atLimit, ...smalls].map((attachment) => attachment.relPath).toSorted(),
    );
    gate.releaseAll();
    await gate.arrivals(CLOUD_IMPORT_MAX_CONCURRENT_UPLOADS + 1);
    expect(gate.held).toHaveLength(1);
    gate.releaseAll();
    await gate.arrivals(CLOUD_IMPORT_MAX_CONCURRENT_UPLOADS + 2);
    expect(gate.held).toHaveLength(1);
    gate.releaseAll();
    await rig.exportRemoved;

    expect(rig.coordinator.status(rig.event)).toMatchObject({ stage: 'ready', problem: null });
    expect(gate.overlapsWith(largeFirst.relPath)).toEqual([]);
    expect(gate.overlapsWith(largeMiddle.relPath)).toEqual([]);
    expect(gate.overlapsWith(atLimit.relPath)).not.toEqual([]);
    expect(gate.arrived.toSorted()).toEqual(
      attachments.map((attachment) => attachment.relPath).toSorted(),
    );
  });

  test('attachments with the same bytes never upload at the same time, and each one still arrives', async () => {
    const attachments = [
      exportedAttachment('media/logo.png', 3, 'logo'),
      exportedAttachment('media/one.png', 3),
      exportedAttachment('docs/logo.png', 3, 'logo'),
      exportedAttachment('media/two.png', 3),
      exportedAttachment('notes/logo.png', 3, 'logo'),
      exportedAttachment('media/three.png', 3),
    ];
    const gate = createAssetGate();
    const rig = createRig({
      exported: { ...EXPORTED, attachments },
      assetGate: gate.answer,
    });
    await rig.coordinator.start(rig.event, INPUT);

    await gate.arrivals(CLOUD_IMPORT_MAX_CONCURRENT_UPLOADS);
    while (gate.arrived.length < attachments.length) {
      const sent = gate.arrived.length;
      gate.releaseAll();
      await gate.arrivals(sent + 1);
    }
    gate.releaseAll();
    await rig.exportRemoved;

    expect(rig.coordinator.status(rig.event)).toMatchObject({ stage: 'ready', problem: null });
    expect(gate.overlapsWith('media/logo.png')).not.toEqual([]);
    expect(gate.sameBytesInFlight).toEqual([]);
    expect(gate.arrived.toSorted()).toEqual(
      attachments.map((attachment) => attachment.relPath).toSorted(),
    );
  });

  test('uploads the cloud turns away while a dropped connection still holds its slots keep waiting past the usual retries and land once the slots free', async () => {
    const attachments = Array.from({ length: CLOUD_IMPORT_MAX_CONCURRENT_UPLOADS }, (_, index) =>
      exportedAttachment(`media/small-${index}.png`, 3),
    );
    const [admitted, ...turnedAway] = attachments.map((attachment) => attachment.relPath);
    const slotsHeldMs = 60_000;
    let slotsFreeAt = Number.POSITIVE_INFINITY;
    const refusals = new Map<string, number>();
    const landedAt = new Map<string, number>();
    const rig = createRig({
      exported: { ...EXPORTED, attachments },
      assetGate: async ({ relPath }) => {
        const now = rig.deps.now();
        if (slotsFreeAt === Number.POSITIVE_INFINITY) slotsFreeAt = now + slotsHeldMs;
        if (relPath !== admitted && now < slotsFreeAt) {
          refusals.set(relPath, (refusals.get(relPath) ?? 0) + 1);
          return rateLimited();
        }
        landedAt.set(relPath, now);
        return undefined;
      },
    });
    await rig.coordinator.start(rig.event, INPUT);

    expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null });
    expect([...landedAt.keys()].toSorted()).toEqual(
      attachments.map((attachment) => attachment.relPath).toSorted(),
    );
    for (const relPath of turnedAway) {
      expect(refusals.get(relPath), relPath).toBeGreaterThan(0);
      expect(landedAt.get(relPath), relPath).toBeGreaterThanOrEqual(slotsFreeAt);
    }
  });

  test("an upload the cloud keeps rate-limiting for longer than one slot hold fails the move with the cloud's message", async () => {
    const attachment = exportedAttachment('media/busy.png', 3);
    const refusalCap = 500;
    let refusals = 0;
    let firstRefusalAt: number | undefined;
    const rig = createRig({
      exported: { ...EXPORTED, attachments: [attachment] },
      assetGate: async () => {
        if (refusals >= refusalCap) return undefined;
        refusals++;
        firstRefusalAt ??= rig.deps.now();
        return rateLimited();
      },
    });
    await rig.coordinator.start(rig.event, INPUT);

    expect(await rig.settle()).toMatchObject({
      stage: 'failed',
      message: 'Too many attachments are uploading; retry shortly',
    });
    expect(refusals).toBeLessThan(refusalCap);
    expect(rig.deps.now() - (firstRefusalAt ?? 0)).toBeGreaterThanOrEqual(
      CLOUD_UPLOAD_SLOT_HOLD_SECONDS * 1000,
    );
    expect(rig.cloud.log).not.toContainEqual(expect.stringMatching(/\/seal$/));
    expect(rig.cloud.log).toContainEqual(IMPORT_CANCELLED);
  });

  test('an attachment whose upload slot expired before its bytes arrived is sent again and the move finishes', async () => {
    const attachment = exportedAttachment('media/stalled.png', 3);
    let sends = 0;
    const rig = createRig({
      exported: { ...EXPORTED, attachments: [attachment] },
      assetGate: async () => {
        sends++;
        if (sends > 1) return undefined;
        return slotExpired();
      },
    });
    await rig.coordinator.start(rig.event, INPUT);

    expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null });
    expect(sends).toBe(2);
  });

  test.each([
    { waitingOut: 'rate limits', answer: rateLimited },
    { waitingOut: 'an expired upload slot', answer: slotExpired },
  ])(
    'a lane waiting out $waitingOut sends nothing more once another attachment is refused, and the move fails with that refusal',
    async ({ answer }) => {
      const waiting = exportedAttachment('media/waiting.png', 3);
      const refused = exportedAttachment('media/refused.png', 3);
      const backoffEntered = Promise.withResolvers<void>();
      const backoffEnds = Promise.withResolvers<void>();
      onTestFinished(() => backoffEnds.resolve());
      let inBackoff = false;
      let waitingSends = 0;
      const rig = createRig({
        exported: { ...EXPORTED, attachments: [waiting, refused] },
        assetGate: async ({ relPath }) => {
          if (relPath === waiting.relPath) {
            waitingSends++;
            return answer();
          }
          await backoffEntered.promise;
          return pathTaken(refused.relPath);
        },
      });
      const advanceClock = rig.deps.sleep;
      rig.deps.sleep = async (ms) => {
        inBackoff = true;
        backoffEntered.resolve();
        await backoffEnds.promise;
        inBackoff = false;
        await advanceClock(ms);
      };
      await rig.coordinator.start(rig.event, INPUT);

      await vi.waitFor(() => {
        expect(rig.logs).toContainEqual(
          expect.objectContaining({ message: 'cloud.convert.attachment-upload-failed' }),
        );
      });
      expect(inBackoff).toBe(true);
      expect(waitingSends).toBe(1);
      backoffEnds.resolve();

      expect(await rig.settle()).toMatchObject({
        stage: 'failed',
        problem: 'unexpected',
        message: 'Another attachment already uses this path',
      });
      expect(waitingSends).toBe(1);
      expect(rig.cloud.log).toContainEqual(IMPORT_CANCELLED);
    },
  );

  test('the move fails with the first attachment refusal when an upload already in flight is refused after it', async () => {
    const inFlight = exportedAttachment('media/in-flight.png', 3);
    const refused = exportedAttachment('media/refused.png', 3);
    const inFlightArrived = Promise.withResolvers<void>();
    const inFlightAnswer = Promise.withResolvers<Response>();
    const contentMismatch = () =>
      importRefusal(400, 'CONTENT_MISMATCH', 'The asset bytes do not match openknowledge-sha256');
    onTestFinished(() => inFlightAnswer.resolve(contentMismatch()));
    const rig = createRig({
      exported: { ...EXPORTED, attachments: [inFlight, refused] },
      assetGate: async ({ relPath }) => {
        if (relPath === inFlight.relPath) {
          inFlightArrived.resolve();
          return inFlightAnswer.promise;
        }
        await inFlightArrived.promise;
        return pathTaken(refused.relPath);
      },
    });
    await rig.coordinator.start(rig.event, INPUT);

    await vi.waitFor(() => {
      expect(rig.logs).toContainEqual(
        expect.objectContaining({
          message: 'cloud.convert.attachment-upload-failed',
          payload: expect.objectContaining({ sha256: refused.sha256 }),
        }),
      );
    });
    inFlightAnswer.resolve(contentMismatch());

    expect(await rig.settle()).toMatchObject({
      stage: 'failed',
      problem: 'unexpected',
      message: 'Another attachment already uses this path',
    });
  });

  test('an attachment refused for the asset storage limit cancels the import only after the upload beside it has landed', async () => {
    const inFlight = exportedAttachment('media/in-flight.png', 3);
    const refused = exportedAttachment('media/refused.png', 3);
    const inFlightArrived = Promise.withResolvers<void>();
    const inFlightAnswer = Promise.withResolvers<Response | undefined>();
    onTestFinished(() => inFlightAnswer.resolve(undefined));
    let uploading = false;
    let cancelledWhileUploading = false;
    const rig = createRig({
      exported: { ...EXPORTED, attachments: [inFlight, refused] },
      assetGate: async ({ relPath }) => {
        if (relPath === inFlight.relPath) {
          uploading = true;
          inFlightArrived.resolve();
          const answer = await inFlightAnswer.promise;
          uploading = false;
          return answer;
        }
        await inFlightArrived.promise;
        return importRefusal(507, 'STORAGE_LIMIT_REACHED', 'The workspace is over its limit.');
      },
      abortDelay: async () => {
        cancelledWhileUploading ||= uploading;
      },
    });
    await rig.coordinator.start(rig.event, INPUT);

    await vi.waitFor(() => {
      expect(rig.logs).toContainEqual(
        expect.objectContaining({
          message: 'cloud.convert.attachment-upload-failed',
          payload: expect.objectContaining({ sha256: refused.sha256 }),
        }),
      );
    });
    inFlightAnswer.resolve(undefined);

    expect(await rig.settle()).toMatchObject({ stage: 'failed', problem: 'plan-limit' });
    expect(rig.cloud.log).toContainEqual(IMPORT_CANCELLED);
    expect(cancelledWhileUploading).toBe(false);
    expect(rig.cloud.log.filter((entry) => entry.endsWith('/seal'))).toEqual([]);
  });

  test('an attachment the cloud refuses fails the move once the uploads beside it finish, sends nothing more and cleans up', async () => {
    const refused = exportedAttachment('media/refused.png', 3);
    const sameBytes = ['media/logo.png', 'docs/logo.png', 'notes/logo.png'].map((relPath) =>
      exportedAttachment(relPath, 3, 'logo'),
    );
    const beside = exportedAttachment('media/beside.png', 3);
    const attachments = [
      refused,
      ...sameBytes,
      beside,
      exportedAttachment('media/large.mov', CLOUD_IMPORT_SHARED_UPLOAD_MAX_BYTES + 1),
    ];
    const inFlight = [refused, sameBytes[0], beside].map((attachment) => attachment.relPath);
    const gate = createAssetGate();
    const rig = createRig({
      exported: { ...EXPORTED, attachments },
      assetGate: gate.answer,
    });
    await rig.coordinator.start(rig.event, INPUT);

    await gate.arrivals(inFlight.length);
    expect(gate.held.toSorted()).toEqual(inFlight.toSorted());
    gate.release(refused.relPath, pathTaken(refused.relPath));
    await vi.waitFor(() => {
      expect(
        rig.logs.filter((record) => record.message === 'cloud.convert.attachment-upload-failed'),
      ).toEqual([
        {
          level: 'warn',
          message: 'cloud.convert.attachment-upload-failed',
          payload: expect.objectContaining({
            sha256: refused.sha256,
            err: 'Another attachment already uses this path',
          }),
        },
      ]);
    });
    expect(rig.coordinator.status(rig.event)?.stage).toBe('uploading');
    gate.open();
    await rig.exportRemoved;

    expect(rig.coordinator.status(rig.event)).toMatchObject({
      stage: 'failed',
      problem: 'unexpected',
      message: 'Another attachment already uses this path',
    });
    expect(gate.arrived.toSorted()).toEqual(inFlight.toSorted());
    expect(rig.cloud.log).not.toContainEqual(expect.stringMatching(/\/seal$/));
    expect(rig.cloud.log).toContainEqual(IMPORT_CANCELLED);
    expect(rig.calls).toContain('host:clear');
    expect(rig.deps.journal.list()).toEqual([
      expect.objectContaining({ state: 'converting', cloudProjectId: BRAIN_ID }),
    ]);
  });
});

describe('Git branches in the Move to cloud review', () => {
  const BRANCHES = {
    confirmable: true,
    repositories: [
      {
        coverageRoot: '',
        relation: 'root' as const,
        layout: 'main' as const,
        worktreeRoot: '/work/notes',
        head: { kind: 'branch' as const, ref: 'refs/heads/work', resolved: true },
        suggestedRef: 'refs/heads/work',
        chosenRef: null,
        selectableRefs: ['refs/heads/work'],
        omittedRefs: 0,
      },
    ],
    blockers: [],
  };
  const SELECTIONS = [{ coverageRoot: '', branchRef: 'refs/heads/work' }];

  test('the preview of a folder brain carries the branch proposal for its content folder', async () => {
    const rig = createRig();
    const asked: string[] = [];
    Object.assign(rig.deps, {
      branchProposal: async (folder: string) => {
        asked.push(folder);
        return BRANCHES;
      },
    });

    const preview = await rig.coordinator.preview(rig.event, false);

    expect(preview).toMatchObject({ ok: true, branches: BRANCHES });
    expect(asked).toEqual(['/work/notes']);
  });

  test('an app-only brain or a failed proposal previews no branches', async () => {
    const appOnly = createRig({
      window: {
        windowId: WINDOW,
        brainId: localBrain(1).brainId,
        projectPath: '/work/notes',
        lockDir: '/work/notes/.openknowledge/local',
        project: { kind: 'app-only', projectDir: '/work/notes', contentDir: null, name: 'notes' },
      },
    });
    const asked: string[] = [];
    Object.assign(appOnly.deps, {
      branchProposal: async (folder: string) => {
        asked.push(folder);
        return BRANCHES;
      },
    });
    expect(await appOnly.coordinator.preview(appOnly.event, false)).toMatchObject({
      ok: true,
      branches: null,
    });
    expect(asked).toEqual([]);

    const failing = createRig();
    Object.assign(failing.deps, {
      branchProposal: async () => {
        throw new Error('git is gone');
      },
    });
    expect(await failing.coordinator.preview(failing.event, false)).toMatchObject({
      ok: true,
      branches: null,
    });
  });

  test('chosen branches reach the prepared bind of the converted folder', async () => {
    const rig = createRig();
    const bound: unknown[] = [];
    Object.assign(rig.deps, {
      bindPrepared: async (input: { folder: string; branches?: unknown }) => {
        bound.push(input.branches);
        return { ok: true, folder: input.folder };
      },
    });

    expect(
      await rig.coordinator.start(rig.event, { ...INPUT, branches: SELECTIONS }),
    ).toMatchObject({ ok: true });
    expect(await rig.settle()).toMatchObject({ stage: 'ready', problem: null });
    expect(bound).toEqual([SELECTIONS]);
  });

  test('a start without branches binds without them', async () => {
    const rig = createRig();
    const bound: unknown[] = [];
    Object.assign(rig.deps, {
      bindPrepared: async (input: { folder: string; branches?: unknown }) => {
        bound.push('branches' in input ? input.branches : 'absent');
        return { ok: true, folder: input.folder };
      },
    });

    await rig.coordinator.start(rig.event, INPUT);
    expect(await rig.settle()).toMatchObject({ stage: 'ready' });
    expect(bound).toEqual(['absent']);
  });

  test('a Git operation in progress in the folder refuses a start before the local brain is stopped or anything reaches the cloud, while pages waiting for their files never do', async () => {
    const rig = createRig({
      inventory: inventory({ waiting: [{ cause: 'file-changed', paths: ['notes/plan.md'] }] }),
    });
    let merging = true;
    Object.assign(rig.deps, {
      branchProposal: async () =>
        merging
          ? {
              confirmable: false,
              repositories: BRANCHES.repositories,
              blockers: [
                {
                  kind: 'unverified' as const,
                  cause: 'operation-in-progress',
                  coverageRoot: '',
                  path: '/work/notes/.git/MERGE_HEAD',
                },
              ],
            }
          : BRANCHES,
    });

    expect(await rig.coordinator.start(rig.event, { ...INPUT, branches: SELECTIONS })).toEqual({
      ok: false,
      reason: 'blocked',
    });
    expect(rig.calls).not.toContain('retire');
    expect(rig.cloud.log.filter((line) => line.startsWith('POST'))).toEqual([]);
    expect(rig.coordinator.status(rig.event)).toBeNull();

    merging = false;
    expect(
      await rig.coordinator.start(rig.event, { ...INPUT, branches: SELECTIONS }),
    ).toMatchObject({ ok: true });
    expect(await rig.settle()).toMatchObject({ stage: 'ready' });
  });

  test('malformed branches are refused before anything starts', async () => {
    const rig = createRig();

    expect(
      await rig.coordinator.start(rig.event, {
        ...INPUT,
        branches: [{ coverageRoot: '', branchRef: '' }],
      }),
    ).toEqual({ ok: false, reason: 'invalid' });
    expect(rig.calls.filter((call) => call !== 'host:inventory')).toEqual([]);
    expect(rig.coordinator.status(rig.event)).toBeNull();
  });
});

const CONVERTED_BRAIN = {
  state: 'converted',
  projectUrl: 'https://cloud.example/brains/b1',
  cloudProjectId: BRAIN_ID,
  attemptId: 'attempt-1',
  at: '2026-12-01T00:00:00.000Z',
} as const;

describe('convert error classification and receipts', () => {
  test('maps transport and schema failures to problems', () => {
    expect(classifyConvertError(new TypeError('fetch failed')).problem).toBe('network');
    expect(
      classifyConvertError(Object.assign(new Error('x'), { code: 'source-schema-newer' })).problem,
    ).toBe('schema-mismatch');
    expect(
      classifyConvertError(
        new CloudImportHttpError(
          422,
          'IMPORT_VERSION_INCOMPATIBLE',
          'This import is in format version 1, but OpenKnowledge Cloud reads format version 2. Update OpenKnowledge and try again.',
          { incompatibility: 'format_version' },
        ),
      ),
    ).toEqual({
      problem: 'schema-mismatch',
      message:
        'This import is in format version 1, but OpenKnowledge Cloud reads format version 2. Update OpenKnowledge and try again.',
    });
    expect(
      classifyConvertError(Object.assign(new Error('x'), { name: 'FolderLockedError' })).problem,
    ).toBe('local-busy');
    for (const produced of [
      new BrainConvertedError('/work/notes', CONVERTED_BRAIN),
      new NamedBrainConvertedError('notes', '/brains/notes', CONVERTED_BRAIN),
    ])
      expect(
        classifyConvertError(
          Object.assign(new Error(produced.message), {
            name: produced.name,
            code: produced.code,
          }),
        ).problem,
      ).toBe('local-busy');
    expect(classifyConvertError(Object.assign(new Error('x'), { status: 503 })).problem).toBe(
      'cloud-unavailable',
    );
    expect(classifyConvertError(Object.assign(new Error('x'), { status: 429 })).problem).toBe(
      'cloud-unavailable',
    );
    expect(
      classifyConvertError(Object.assign(new Error('x'), { code: 'ECONNRESET' })).problem,
    ).toBe('network');
    expect(classifyConvertError(Object.assign(new Error('x'), { status: 401 })).problem).toBe(
      'sign-in-required',
    );
    expect(classifyConvertError(Object.assign(new Error('x'), { status: 403 })).problem).toBe(
      'permission-denied',
    );
    expect(classifyConvertError(Object.assign(new Error('x'), { status: 422 })).problem).toBe(
      'unexpected',
    );
  });

  test('names the documents that differ', () => {
    expect(compareConvertReceipts(RECEIPT, RECEIPT)).toEqual([]);
    expect(
      compareConvertReceipts(RECEIPT, {
        ...RECEIPT,
        digest: 'e'.repeat(64),
        documents: [{ documentId: 'd1', digest: 'x' }],
      }),
    ).toEqual(['document d1 differs', 'document d2 is missing']);
  });
});
