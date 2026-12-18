import { APP_SHELL_ORIGIN } from '@inkeep/openknowledge-core';
import { CONNECTION_TYPE_HEADER } from '@inkeep/openknowledge-core/client-version';
import {
  CLOUD_AUTH_ERROR,
  CLOUD_REQUEST_HEADER,
  CLOUD_RESPONSE_HEADER,
} from '@inkeep/openknowledge-core/cloud-request-headers';
import {
  LOCAL_CLOUD_SLIDE_SOURCE_PATH,
  LOCAL_ENDPOINT_HOST,
} from '@inkeep/openknowledge-core/local-api';
import { BRAIN_ID_HEADER } from '@inkeep/openknowledge-core/public-api';
import {
  type LocalSlidePreviewResult,
  SLIDE_ASSET_TAG_HEADER,
  SlidePreviewCommandSchema,
  type SlidePreviewDiagnostic,
  SlidePreviewDiagnosticSchema,
  SlidePreviewError,
  type SlidePreviewSource,
  SlideSourceSnapshotSchema,
  slidePreviewFailure,
} from '@inkeep/openknowledge-core/slides-preview';
import { z } from 'zod';
import type { DeviceBrainIdentity } from '../brain-opening/brain-opener.ts';
import { getLogger } from '../desktop-logger.ts';
import { type AccountRead, accountIdFor } from '../endpoint-client/account-read.ts';
import type { DeckAdmission } from '../slides-preview/admission.ts';
import { createPreviewGateway } from '../slides-preview/gateway.ts';
import { localPreviewFailure } from '../slides-preview/local-failure.ts';
import { PreviewManager } from '../slides-preview/manager.ts';
import { findFreePort } from '../slidev-server.ts';
import { LocalSlidesRuntime, type LocalSlidevStarter } from './local-deck.ts';
import { type ShownCloudBrain, showsUnder } from './shown-cloud-windows.ts';
import type { SlideRefusalEpisode } from './slide-refusal-episode.ts';
import { initializeSlidesWorkspace } from './slides-workspace.ts';
import type { CloudWindowSpec } from './types.ts';

export type SlideAccountRefusalCause =
  | 'account-mismatch'
  | 'account-changed'
  | 'no-account'
  | 'account-unknown';

export class SlideAccountRefusal extends SlidePreviewError {
  readonly accountCause: SlideAccountRefusalCause;
  constructor(
    diagnostic: SlidePreviewDiagnostic,
    retryable: boolean,
    accountCause: SlideAccountRefusalCause,
  ) {
    super(diagnostic, retryable);
    this.accountCause = accountCause;
  }
}

export function accountForSlideSource(read: AccountRead | null, brainUrl: string): string | null {
  const account = read?.current();
  if (!account || account.status === 'unknown') {
    read?.readAgain();
    throw new SlideAccountRefusal({ code: 'runtime' }, true, 'account-unknown');
  }
  return accountIdFor(account, brainUrl);
}

export type CloudDeckBrain = CloudWindowSpec & { readonly host: 'cloud' };
export type SlideDeckBrain = CloudDeckBrain | DeviceBrainIdentity;

export function cloudDeckBrain(spec: CloudWindowSpec): CloudDeckBrain {
  return { ...spec, host: 'cloud' };
}

const DEVICE_READER = 'device';

function brainKey(brain: SlideDeckBrain): string {
  return brain.host === 'cloud' ? brain.projectUrl : `device:${brain.brainId}`;
}

function brainIdOf(brain: SlideDeckBrain): string {
  return brain.host === 'cloud' ? brain.projectId : brain.brainId;
}

function sourceKey(brain: SlideDeckBrain, documentId: string): string {
  return JSON.stringify([brainKey(brain), documentId]);
}

export function slideDeckLogFields(brain: SlideDeckBrain): {
  host: 'cloud' | 'device';
  brainId: string;
} {
  return { host: brain.host, brainId: brainIdOf(brain) };
}

export interface SlideRequestContext {
  readonly windowReport?: Pick<ShownCloudBrain, 'reportedAccountId'> | null;
  readonly refusals?: SlideRefusalEpisode;
}

interface LocalSlidesOptions {
  workspaceRoot?: () => string;
  account(brainUrl: string): string | null;
  deviceOrigin(brain: DeviceBrainIdentity): string | null;
  deviceUnreachable(brain: DeviceBrainIdentity): void;
  start: LocalSlidevStarter;
  endpoint: (url: URL, init: RequestInit) => Promise<Response>;
  admission?: DeckAdmission;
}
interface SourceSnapshot {
  source: SlidePreviewSource;
  subject: string;
  assetTag?: string;
  etag: string | null;
  checkedAt: number;
  account: string;
  published?: boolean;
  stale?: boolean;
}
interface Viewer {
  owner: string;
  spec: SlideDeckBrain;
  documentId: string;
  subject: string;
  projectId: string;
  expiresAt: number;
}
interface LocalGateway {
  manager: PreviewManager;
  gateway: ReturnType<typeof createPreviewGateway>;
  sweeper: ReturnType<typeof setInterval>;
}
interface AssetSet {
  tag: string;
  account: string;
  assets: SlidePreviewSource['assets'];
  readAt: number;
}
const SourceRefusalSchema = z.object({
  data: z.object({
    type: z.unknown().optional(),
    resource: z.unknown().optional(),
    diagnostic: z.unknown().optional(),
  }),
});
const log = getLogger('cloud-local-slides');
const SOURCE_READ_INTERVAL_MS = 1_000;
const SOURCE_LEASE_MS = 30_000;
const SOURCE_RECHECK_MS = 25_000;
const ROUTE_NOT_FOUND = 'urn:openknowledge:error:not-found';

export class LocalCloudSlides {
  private workspaceReady?: Promise<void>;
  private readonly options: LocalSlidesOptions;
  private readonly viewers = new Map<string, Viewer>();
  private readonly sources = new Map<string, SourceSnapshot>();
  private readonly reads = new Map<string, Promise<SourceSnapshot>>();
  private readonly readStarts = new Map<string, number>();
  private readonly assetSets = new Map<string, AssetSet>();
  private readonly opening = new Map<string, { owner: string; spec: SlideDeckBrain }>();
  private readonly cancelled = new Map<string, { owner: string; until: number }>();
  private readonly requests = new Set<Promise<LocalSlidePreviewResult>>();
  private local: Promise<LocalGateway> | undefined;
  private stopping = false;
  private closing: Promise<void> | undefined;

  constructor(options: LocalSlidesOptions) {
    this.options = options;
  }

  private evictSource(brain: SlideDeckBrain, documentId: string): void {
    if (
      ![...this.viewers.values()].some(
        (viewer) => brainKey(viewer.spec) === brainKey(brain) && viewer.documentId === documentId,
      )
    )
      this.sources.delete(sourceKey(brain, documentId));
  }

  private forgetViewer(id: string): Viewer | undefined {
    const viewer = this.viewers.get(id);
    this.viewers.delete(id);
    if (viewer) this.evictSource(viewer.spec, viewer.documentId);
    return viewer;
  }

  private readerOf(brain: SlideDeckBrain): string | null {
    return brain.host === 'cloud' ? this.options.account(brain.projectUrl) : DEVICE_READER;
  }

  private async fetchSource(
    brain: SlideDeckBrain,
    documentId: string,
    account: string,
    validators: { etag: string | null | undefined; assetTag: string | undefined },
  ): Promise<Response> {
    const sent = {
      [CONNECTION_TYPE_HEADER]: 'desktop',
      ...(validators.etag ? { 'if-none-match': validators.etag } : {}),
      ...(validators.assetTag ? { [SLIDE_ASSET_TAG_HEADER]: validators.assetTag } : {}),
    };
    const signal = AbortSignal.timeout(15_000);
    if (brain.host === 'device') {
      const origin = this.options.deviceOrigin(brain);
      if (origin === null) {
        this.options.deviceUnreachable(brain);
        throw new Error('The device brain server is not running');
      }
      const url = new URL(
        `/v1/brains/${encodeURIComponent(brain.brainId)}/documents/${encodeURIComponent(documentId)}/slide-source`,
        origin,
      );
      return fetch(url, {
        method: 'GET',
        headers: { [BRAIN_ID_HEADER]: brain.brainId, ...sent },
        signal,
      }).catch((cause: unknown) => {
        this.options.deviceUnreachable(brain);
        throw cause;
      });
    }
    const url = new URL(LOCAL_CLOUD_SLIDE_SOURCE_PATH, `https://${LOCAL_ENDPOINT_HOST}`);
    url.searchParams.set('brainId', brain.projectId);
    url.searchParams.set('documentId', documentId);
    return this.options.endpoint(url, {
      method: 'GET',
      headers: { [CLOUD_REQUEST_HEADER.expectedPrincipalId]: account, ...sent },
      signal,
    });
  }

  private expire(manager: PreviewManager): void {
    void manager.sweep();
    for (const [id, cancellation] of this.cancelled)
      if (cancellation.until <= Date.now() && !this.opening.has(id)) this.cancelled.delete(id);
    for (const [key, set] of this.assetSets)
      if (!this.sources.has(key) && Date.now() - set.readAt > 30_000) this.assetSets.delete(key);
    for (const [id, viewer] of this.viewers)
      if (viewer.expiresAt <= Date.now()) {
        this.forgetViewer(id);
        manager.release(id, viewer.projectId, viewer.subject).catch((err: unknown) =>
          log.error(
            {
              event: 'cloud.slides.viewer.expiry.failed',
              err,
              ...slideDeckLogFields(viewer.spec),
            },
            'Expired preview cleanup failed',
          ),
        );
      }
  }

  private gateway(): Promise<LocalGateway> {
    this.local ??= (async () => {
      await this.initializeWorkspace();
      const port = await findFreePort();
      const manager = new PreviewManager(
        `preview.localhost:${port}`,
        Date.now,
        SOURCE_LEASE_MS,
        2,
        (source) =>
          LocalSlidesRuntime.start(
            source,
            this.options.start,
            this.options.workspaceRoot?.(),
            this.options.admission,
          ),
        this.options.admission,
      );
      const gateway = createPreviewGateway({
        manager,
        parentOrigin: APP_SHELL_ORIGIN,
      });
      try {
        await new Promise<void>((resolve, reject) => {
          gateway.server.once('error', reject);
          gateway.server.listen(port, '127.0.0.1', resolve);
        });
        const sweeper = setInterval(() => this.expire(manager), 1_000);
        sweeper.unref();
        return { manager, gateway, sweeper };
      } catch (error) {
        await manager.stop();
        throw error;
      }
    })().catch((error: unknown) => {
      this.local = undefined;
      throw localPreviewFailure(error, 'gateway');
    });
    return this.local;
  }

  initializeWorkspace(): Promise<void> {
    this.workspaceReady ??= this.options.workspaceRoot
      ? initializeSlidesWorkspace(this.options.workspaceRoot()).catch((error) => {
          this.workspaceReady = undefined;
          throw error;
        })
      : Promise.resolve();
    return this.workspaceReady;
  }

  private checkAccount(brain: SlideDeckBrain, documentId: string, expected: string): void {
    const current = this.readerOf(brain);
    if (current === expected) return;
    const key = sourceKey(brain, documentId);
    if (this.sources.get(key)?.account === expected) this.sources.delete(key);
    if (this.assetSets.get(key)?.account === expected) this.assetSets.delete(key);
    throw current === null
      ? new SlideAccountRefusal({ code: 'access' }, false, 'no-account')
      : new SlideAccountRefusal({ code: 'runtime' }, true, 'account-changed');
  }

  private source(
    spec: SlideDeckBrain,
    documentId: string,
    operation: 'open' | 'state' | 'renew',
    account: string,
  ): Promise<SourceSnapshot> {
    const key = sourceKey(spec, documentId);
    const label = spec.host === 'cloud' ? 'Cloud slide source' : 'Device slide source';
    const pending = this.reads.get(key);
    if (pending) return pending;
    const task = (async () => {
      const cached = this.sources.get(key);
      if (
        cached &&
        cached.account === account &&
        Date.now() - cached.checkedAt <
          (operation === 'renew' ? SOURCE_RECHECK_MS : SOURCE_READ_INTERVAL_MS)
      )
        return cached;
      const spacing = (this.readStarts.get(key) ?? 0) + SOURCE_READ_INTERVAL_MS - Date.now();
      if (spacing > 0) await new Promise((resolve) => setTimeout(resolve, spacing));
      if (this.stopping) throw new SlidePreviewError({ code: 'runtime' }, false);
      for (const [read, startedAt] of this.readStarts)
        if (Date.now() - startedAt >= SOURCE_READ_INTERVAL_MS) this.readStarts.delete(read);
      this.readStarts.set(key, Date.now());
      const known = this.assetSets.get(key);
      const reusable = known?.account === account ? known : undefined;
      const response = await this.fetchSource(spec, documentId, account, {
        etag: cached?.account === account ? cached.etag : undefined,
        assetTag: reusable?.tag,
      }).catch((cause: unknown) => {
        const error = new SlidePreviewError({ code: 'runtime' }, true);
        error.cause = cause;
        throw error;
      });
      if (this.stopping) throw new SlidePreviewError({ code: 'runtime' }, false);
      this.checkAccount(spec, documentId, account);
      if (response.status === 304 && cached?.account === account) {
        cached.checkedAt = Date.now();
        cached.stale = false;
        return cached;
      }
      const principalMismatch =
        response.headers.get(CLOUD_RESPONSE_HEADER.authError) ===
        CLOUD_AUTH_ERROR.principalMismatch;
      const refusal = response.ok
        ? undefined
        : SourceRefusalSchema.safeParse(await response.json().catch(() => null)).data?.data;
      const brainNotFound =
        spec.host === 'cloud' && response.status === 404 && refusal?.resource === 'brain';
      if (
        response.status === 401 ||
        response.status === 403 ||
        principalMismatch ||
        brainNotFound
      ) {
        this.sources.delete(key);
        this.assetSets.delete(key);
        const error = new SlidePreviewError({ code: 'access' }, false);
        error.message = `${label} read refused: HTTP ${response.status}${
          principalMismatch ? ', principal mismatch' : ''
        }`;
        throw error;
      }
      if (!response.ok) {
        const diagnostic = SlidePreviewDiagnosticSchema.safeParse(refusal?.diagnostic);
        const outdated =
          spec.host === 'device' && response.status === 404 && refusal?.type === ROUTE_NOT_FOUND;
        const error = new SlidePreviewError(
          outdated
            ? { code: 'outdated' }
            : diagnostic.success
              ? diagnostic.data
              : { code: 'runtime' },
          response.status >= 500 || response.status === 408 || response.status === 429,
        );
        error.message = `${label} read failed: HTTP ${response.status}`;
        throw error;
      }
      const body: unknown = await response.json().catch((cause: unknown) => {
        const error = new SlidePreviewError({ code: 'runtime' }, true);
        error.cause = cause;
        throw error;
      });
      this.checkAccount(spec, documentId, account);
      if (this.stopping) throw new SlidePreviewError({ code: 'runtime' }, false);
      const parsed = SlideSourceSnapshotSchema.safeParse(body);
      if (!parsed.success) {
        const error = new SlidePreviewError({ code: 'runtime' }, false);
        error.message = `${label} snapshot contract failed`;
        error.cause = parsed.error;
        throw error;
      }
      const { assetsReused, ...snapshot } = parsed.data;
      if (snapshot.source.projectId !== brainIdOf(spec))
        throw new SlidePreviewError({ code: 'runtime' }, false);
      if (assetsReused) {
        if (!reusable || snapshot.assetTag !== reusable.tag || snapshot.source.assets.length)
          throw new SlidePreviewError({ code: 'runtime' }, true);
        snapshot.source.assets = reusable.assets;
      }
      const value = {
        ...snapshot,
        etag: response.headers.get('etag'),
        checkedAt: Date.now(),
        account,
      };
      if (!this.sources.has(key) && this.sources.size >= 2)
        throw new SlidePreviewError({ code: 'capacity' }, true);
      this.sources.set(key, value);
      this.assetSets.delete(key);
      if (value.assetTag)
        this.assetSets.set(key, {
          tag: value.assetTag,
          account: value.account,
          assets: value.source.assets,
          readAt: value.checkedAt,
        });
      for (const stored of this.assetSets.keys())
        if (this.assetSets.size > 2) this.assetSets.delete(stored);
      return value;
    })()
      .catch((error: unknown) => {
        const cached = this.sources.get(key);
        const failure = slidePreviewFailure(error);
        if (
          failure.retryable &&
          failure.diagnostic.code === 'runtime' &&
          cached?.published &&
          cached.account === account &&
          this.readerOf(spec) === account &&
          Date.now() - cached.checkedAt < SOURCE_LEASE_MS
        ) {
          log.warn(
            {
              event: 'cloud.slides.snapshot.stale',
              ...slideDeckLogFields(spec),
              err: error,
              operation,
              docId: cached.source.docId,
              ageMs: Date.now() - cached.checkedAt,
            },
            'Serving the last verified preview snapshot after a source read failure',
          );
          cached.stale = true;
          return cached;
        }
        throw error;
      })
      .finally(() => {
        this.reads.delete(key);
      });
    this.reads.set(key, task);
    return task;
  }

  request(
    spec: SlideDeckBrain | null,
    input: unknown,
    owner: string,
    context: SlideRequestContext = {},
  ): Promise<LocalSlidePreviewResult> {
    const task = this.handle(spec, input, owner, context).finally(() => this.requests.delete(task));
    this.requests.add(task);
    return task;
  }

  private async handle(
    shown: SlideDeckBrain | null,
    input: unknown,
    owner: string,
    { windowReport = null, refusals }: SlideRequestContext,
  ): Promise<LocalSlidePreviewResult> {
    const parsed = SlidePreviewCommandSchema.safeParse(input);
    if (!parsed.success || this.stopping)
      return { ok: false, diagnostic: { code: 'runtime' }, retryable: false };
    const command = parsed.data;
    const id = command.operation === 'open' ? command.viewerId : command.leaseId;
    const previous = this.viewers.get(id);
    const reservation = this.opening.get(id);
    const spec =
      command.operation === 'release' ? (previous?.spec ?? reservation?.spec ?? shown) : shown;
    if (spec === null)
      return command.operation === 'release'
        ? { ok: true, kind: 'released' }
        : { ok: false, diagnostic: { code: 'runtime' }, retryable: false };
    if (
      reservation &&
      (reservation.owner !== owner || brainKey(reservation.spec) !== brainKey(spec))
    )
      return { ok: false, diagnostic: { code: 'runtime' }, retryable: false };
    if (previous && previous.owner !== owner)
      return { ok: false, diagnostic: { code: 'runtime' }, retryable: false };
    if (command.operation === 'open') {
      if (reservation) return { ok: false, diagnostic: { code: 'runtime' }, retryable: false };
      if (this.cancelled.has(id))
        return { ok: false, diagnostic: { code: 'runtime' }, retryable: false };
      const now = Date.now();
      const activeViewers = [...this.viewers.values()].filter(
        (viewer) => viewer.expiresAt > now,
      ).length;
      const pendingViewers = [...this.opening.keys()].filter(
        (viewerId) => (this.viewers.get(viewerId)?.expiresAt ?? 0) <= now,
      ).length;
      if ((previous?.expiresAt ?? 0) <= now && activeViewers + pendingViewers >= 32)
        return { ok: false, diagnostic: { code: 'capacity' }, retryable: true };
      this.opening.set(id, { owner, spec });
    }
    try {
      const account = command.operation === 'release' ? null : this.readerOf(spec);
      if (windowReport !== null && account !== null && !showsUnder(windowReport, account))
        throw new SlideAccountRefusal({ code: 'runtime' }, false, 'account-mismatch');
      const { manager } = await this.gateway();
      this.expire(manager);
      if (command.operation === 'release') {
        if (reservation) this.cancelled.set(id, { owner, until: Date.now() + 30_000 });
        if (previous) {
          this.forgetViewer(id);
          await manager.release(id, previous.projectId, previous.subject);
        }
        return { ok: true, kind: 'released' };
      }
      if (previous && brainKey(previous.spec) !== brainKey(spec))
        throw new SlidePreviewError({ code: 'runtime' }, false);
      const documentId = command.operation === 'open' ? command.documentId : previous?.documentId;
      if (!documentId) throw new SlidePreviewError({ code: 'runtime' }, false);
      if (account === null) throw new SlideAccountRefusal({ code: 'access' }, false, 'no-account');
      if (this.cancelled.has(id) || this.stopping)
        throw new SlidePreviewError({ code: 'runtime' }, false);
      this.checkAccount(spec, documentId, account);
      const snapshot = await this.source(spec, documentId, command.operation, account);
      this.checkAccount(spec, documentId, account);
      if (snapshot.account !== account) throw new SlidePreviewError({ code: 'runtime' }, true);
      if (this.cancelled.has(id) || this.stopping)
        throw new SlidePreviewError({ code: 'runtime' }, false);
      if (previous && previous.subject !== snapshot.subject) {
        await manager.release(id, previous.projectId, previous.subject);
        this.forgetViewer(id);
        throw new SlidePreviewError({ code: 'runtime' }, false);
      }
      try {
        if (!snapshot.published) {
          await manager.publish(snapshot.source);
          snapshot.published = true;
        }
      } catch (error) {
        const failure = slidePreviewFailure(error);
        if (!failure.retryable)
          manager.reject(snapshot.source.projectId, snapshot.source.docId, failure.diagnostic);
        throw error;
      }
      if (command.operation === 'state') {
        this.checkAccount(spec, documentId, account);
        const state = manager.state(id, brainIdOf(spec), snapshot.subject);
        if (!state) throw new SlidePreviewError({ code: 'runtime' }, false);
        this.recovered(spec, refusals);
        return { ok: true, kind: 'state', state: { ...state, stale: snapshot.stale ?? false } };
      }
      let lease =
        command.operation === 'open'
          ? await manager.open(brainIdOf(spec), snapshot.source.docId, snapshot.subject, id)
          : undefined;
      try {
        const recheck = !snapshot.stale && Date.now() - snapshot.checkedAt >= SOURCE_RECHECK_MS;
        const fresh = recheck
          ? await this.source(spec, documentId, command.operation, account)
          : snapshot;
        this.checkAccount(spec, documentId, account);
        if (this.cancelled.has(id) || this.stopping)
          throw new SlidePreviewError({ code: 'runtime' }, false);
        if (fresh.account !== account || fresh.subject !== snapshot.subject)
          throw new SlidePreviewError({ code: 'access' }, false);
        if (!lease || recheck) lease = manager.renew(id, brainIdOf(spec), snapshot.subject);
        if (!lease) throw new SlidePreviewError({ code: 'runtime' }, recheck);
        if (
          fresh.source.docId !== lease.docId ||
          fresh.source.epoch !== lease.epoch ||
          !manager.boundLease(id, fresh.checkedAt + SOURCE_LEASE_MS)
        )
          throw new SlidePreviewError({ code: 'runtime' }, true);
      } catch (error) {
        await manager.release(id, brainIdOf(spec), snapshot.subject);
        throw error;
      }
      this.viewers.set(id, {
        owner,
        spec,
        documentId,
        subject: snapshot.subject,
        projectId: brainIdOf(spec),
        expiresAt: lease.expiresAt,
      });
      this.recovered(spec, refusals);
      return {
        ok: true,
        kind: 'session',
        session: {
          leaseId: lease.id,
          docId: lease.docId,
          previewUrl: `http://${lease.hostname}/`,
          expiresAt: lease.expiresAt,
          heartbeatMs: 2_000,
        },
      };
    } catch (error) {
      const failure = slidePreviewFailure(error);
      if (refusals?.failed(failure.diagnostic) ?? true)
        log.warn(
          {
            event: 'cloud.slides.request.failed',
            ...slideDeckLogFields(spec),
            err: error,
            operation: command.operation,
            ...(error instanceof SlideAccountRefusal ? { cause: error.accountCause } : {}),
          },
          'Local preview request failed',
        );
      if (previous && this.local) {
        this.forgetViewer(id);
        const { manager } = await this.local;
        await manager.release(id, previous.projectId, previous.subject).catch((err: unknown) =>
          log.error(
            {
              event: 'cloud.slides.viewer.cleanup.failed',
              err,
              ...slideDeckLogFields(previous.spec),
            },
            'Failed preview cleanup remains pending',
          ),
        );
      }
      const failedDoc =
        previous?.documentId ?? (command.operation === 'open' ? command.documentId : undefined);
      if (failedDoc) {
        this.evictSource(spec, failedDoc);
        const key = sourceKey(spec, failedDoc);
        if (!this.sources.has(key)) this.assetSets.delete(key);
      }
      return { ok: false, ...failure };
    } finally {
      if (command.operation === 'open') this.opening.delete(id);
    }
  }

  private recovered(spec: SlideDeckBrain, refusals: SlideRefusalEpisode | undefined): void {
    if (refusals?.succeeded())
      log.info(
        { event: 'cloud.slides.request.recovered', ...slideDeckLogFields(spec) },
        'Local preview request recovered',
      );
  }

  async releaseOwner(owner: string): Promise<void> {
    for (const [id, pending] of this.opening)
      if (pending.owner === owner) this.cancelled.set(id, { owner, until: Date.now() + 30_000 });
    await Promise.all(
      [...this.viewers]
        .filter(([, viewer]) => viewer.owner === owner)
        .map(([id, viewer]) =>
          this.request(viewer.spec, { operation: 'release', leaseId: id }, owner),
        ),
    );
  }

  close(): Promise<void> {
    this.closing ??= (async () => {
      this.stopping = true;
      await Promise.allSettled(this.requests);
      await Promise.allSettled(this.reads.values());
      try {
        if (this.local) {
          const { gateway, sweeper } = await this.local;
          clearInterval(sweeper);
          await gateway.close();
        }
      } finally {
        this.options.admission?.dispose();
        this.viewers.clear();
        this.sources.clear();
        this.assetSets.clear();
      }
    })().catch((err: unknown) => {
      this.closing = undefined;
      log.error(
        { event: 'cloud.slides.shutdown.failed', err },
        'Preview shutdown cleanup remains pending',
      );
      throw err;
    });
    return this.closing;
  }
}
