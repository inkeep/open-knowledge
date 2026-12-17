import {
  ASSET_LINK_REMOVE_PATH_CEILING,
  ASSET_RENAME_REFERENCE_CEILING,
} from '@inkeep/openknowledge-core';
import {
  assetCollisionCandidates,
  foldAssetName,
  proposeAssetName,
} from '@inkeep/openknowledge-core/asset-naming';
import type { AssetCustody } from './asset-custody.ts';
import type { AssetHttp, AssetLinkRemoveOutcome, AssetLinkRewriteOutcome } from './asset-http.ts';
import {
  type AssetLink,
  cloudEquivalent,
  type LinkFix,
  type LinkFixTrigger,
  type PathAdmission,
  type PathFold,
  pathFold,
  type RelPath,
  type Sha256Hex,
  type SyncMode,
  sameStatHints,
  splitRelPath,
} from './asset-model.ts';
import {
  crossWith,
  type EffectGate,
  isSafetyRefusal,
  type SafetyPermit,
} from './binding-safety/safety-model.ts';
import type { DaemonLogger } from './logger.ts';
import { jitterAbove, jitterBackoff } from './stuck-registry.ts';
import { countAssetLinkFix, type LinkFixOutcome, type LinkWorkTrigger } from './telemetry.ts';

interface AssetLinkFixerConfig {
  readonly workspaceId: string;
  readonly custody: AssetCustody;
  readonly http: Pick<AssetHttp, 'rewriteAssetLinks' | 'removeAssetLinks' | 'pageNames'>;
  readonly schedule: (fn: () => Promise<void>) => Promise<void>;
  readonly now: () => number;
  readonly ladder: readonly number[];
  readonly random: () => number;
  readonly logger: DaemonLogger;
  readonly mode: SyncMode;
  readonly assetAdmission: (path: RelPath) => PathAdmission;
  readonly isAssetBusy: (fold: PathFold) => boolean;
  readonly onCommitted?: () => void;
  readonly safety?: EffectGate;
}

interface Retry {
  readonly untilMs: number;
  readonly rung: number;
  readonly unreachable: boolean;
  readonly unlinked: number;
  readonly serverUntilMs: number;
}

type PendingLink = AssetLink & { readonly fix: LinkFix };

interface DropBytes {
  readonly fold: PathFold;
  readonly sha256: Sha256Hex | null;
}

type LinkCall =
  | {
      readonly kind: 'fix';
      readonly from: RelPath;
      readonly to: RelPath;
      readonly links: PendingLink[];
    }
  | { readonly kind: 'remove'; readonly paths: readonly RelPath[]; readonly links: AssetLink[] };

const MAX_CALLS_IN_FLIGHT = 2;

const NOT_LINKED_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

type PageWhereabouts =
  | { readonly kind: 'named'; readonly documentPath: string }
  | { readonly kind: 'gone' }
  | { readonly kind: 'unlocated' };

const PAGE_GONE: PageWhereabouts = { kind: 'gone' };

const PAGE_UNLOCATED: PageWhereabouts = { kind: 'unlocated' };

type PageLocator = (link: AssetLink) => PageWhereabouts;

type Unanswered = { readonly kind: 'unanswered' };

function linkFixTrigger(from: RelPath, to: RelPath): Exclude<LinkFixTrigger, 'kept-both'> {
  const source = splitRelPath(from);
  const target = splitRelPath(to);
  if (!cloudEquivalent(source.folder, target.folder)) return 'naming';
  const targetFold = foldAssetName(target.name);
  const walked = assetCollisionCandidates(
    proposeAssetName({ filename: source.name, now: new Date(0) }),
  )
    .slice(1)
    .some((candidate) => foldAssetName(candidate) === targetFold);
  return walked ? 'suffix-walk' : 'naming';
}

function inRequestSizedCalls(call: LinkCall): LinkCall[] {
  if (call.kind === 'fix') return requestSized(call.links).map((links) => ({ ...call, links }));
  return requestSized([...new Set(call.links.map((link) => link.documentPath))]).map(
    (documents) => ({
      ...call,
      links: call.links.filter((link) => documents.includes(link.documentPath)),
    }),
  );
}

function requestSized<T>(links: readonly T[]): T[][] {
  const chunks: T[][] = [];
  for (let start = 0; start < links.length; start += ASSET_RENAME_REFERENCE_CEILING) {
    chunks.push(links.slice(start, start + ASSET_RENAME_REFERENCE_CEILING));
  }
  return chunks;
}

function inDropLineage(link: AssetLink, bytes: DropBytes): boolean {
  return link.localFold === bytes.fold && link.localHints !== null;
}

function linkKey(link: Pick<AssetLink, 'relPathFold' | 'documentPath'>): string {
  return `${link.relPathFold}\u0000${link.documentPath}`;
}

function sameLinkIdentity(first: AssetLink, second: AssetLink): boolean {
  return first.sha256 === second.sha256 && first.pageId === second.pageId;
}

function sameLinkOwnership(first: AssetLink, second: AssetLink): boolean {
  return first.localFold === second.localFold && sameLinkIdentity(first, second);
}

function leaseKey(localFold: PathFold, documentPath: string): string {
  return `${localFold}\u0000${documentPath}`;
}

function leaseFold(key: string): PathFold {
  return key.slice(0, key.indexOf('\u0000')) as PathFold;
}

function removalPaths(link: AssetLink): readonly RelPath[] {
  return link.fix === null || cloudEquivalent(link.fix.to, link.relPath)
    ? [link.relPath]
    : [link.relPath, link.fix.to];
}

type CallResult = 'not-linked' | 'refused' | 'page-gone' | 'retry' | 'retry-unreachable';

function fixResult(
  documentPath: string,
  outcome: AssetLinkRewriteOutcome | Unanswered,
): CallResult | 'rewritten' | 'already-linked' {
  switch (outcome.kind) {
    case 'answered': {
      if (outcome.rewritten.includes(documentPath)) return 'rewritten';
      const skip = outcome.skipped.find((skipped) => skipped.path === documentPath)?.reason;
      if (skip === 'already_linked') return 'already-linked';
      if (skip === 'not_found') return 'page-gone';
      return skip === 'not_linked' || skip === 'conflict' ? 'not-linked' : 'retry';
    }
    case 'interrupted':
      if (outcome.refusedDocs?.includes(documentPath)) return 'refused';
      return outcome.rewritten.includes(documentPath) ? 'rewritten' : 'retry';
    case 'refused':
      return 'refused';
    case 'transient':
      return outcome.unreachable === true ? 'retry-unreachable' : 'retry';
    case 'unanswered':
      return 'retry';
  }
}

function retryFloorMs(
  outcome: AssetLinkRewriteOutcome | AssetLinkRemoveOutcome | Unanswered,
): number {
  return outcome.kind === 'transient' || outcome.kind === 'interrupted'
    ? (outcome.retryAfterMs ?? 0)
    : 0;
}

function removeResult(
  documentPath: string,
  outcome: AssetLinkRemoveOutcome | Unanswered,
): CallResult | 'removed' {
  switch (outcome.kind) {
    case 'answered': {
      if (outcome.removed.includes(documentPath)) return 'removed';
      const skip = outcome.skipped.find((skipped) => skipped.path === documentPath)?.reason;
      if (skip === 'not_found') return 'page-gone';
      if (skip === 'conflict') return 'refused';
      return skip === 'not_linked' ? 'not-linked' : 'retry';
    }
    case 'interrupted':
      if (outcome.refusedDocs?.includes(documentPath)) return 'refused';
      return outcome.removed.includes(documentPath) ? 'removed' : 'retry';
    case 'refused':
      return 'refused';
    case 'transient':
      return outcome.unreachable === true ? 'retry-unreachable' : 'retry';
    case 'unanswered':
      return 'retry';
  }
}

export class AssetLinkFixer {
  readonly #ws: string;
  readonly #custody: AssetCustody;
  readonly #http: AssetLinkFixerConfig['http'];
  readonly #schedule: AssetLinkFixerConfig['schedule'];
  readonly #now: () => number;
  readonly #ladder: readonly number[];
  readonly #random: () => number;
  readonly #log: DaemonLogger;
  readonly #mode: SyncMode;
  readonly #assetAdmission: AssetLinkFixerConfig['assetAdmission'];
  readonly #isAssetBusy: AssetLinkFixerConfig['isAssetBusy'];
  readonly #onCommitted: () => void;
  readonly #safety: EffectGate | undefined;
  readonly #retries = new Map<string, Retry>();
  readonly #calling = new Set<string>();
  readonly #callingPages = new Set<string>();
  readonly #leases = new Set<string>();
  readonly #running = new Set<Promise<void>>();
  readonly #abort = new AbortController();
  #timer: ReturnType<typeof setTimeout> | null = null;
  #timerAtMs = Number.POSITIVE_INFINITY;
  #stopped = false;

  constructor(config: AssetLinkFixerConfig) {
    this.#ws = config.workspaceId;
    this.#custody = config.custody;
    this.#http = config.http;
    this.#schedule = config.schedule;
    this.#now = config.now;
    this.#ladder = config.ladder;
    this.#random = config.random;
    this.#log = config.logger;
    this.#mode = config.mode;
    this.#assetAdmission = config.assetAdmission;
    this.#isAssetBusy = config.isAssetBusy;
    this.#onCommitted = config.onCommitted ?? ((): void => {});
    this.#safety = config.safety;
  }

  retarget(
    links: readonly AssetLink[],
    to: RelPath,
    trigger: LinkFixTrigger | null,
    bytes: DropBytes,
  ): AssetLink[] {
    const owned = this.#linksAssignableToBytes(links, bytes);
    for (const link of owned) {
      if (cloudEquivalent(link.relPath, to)) {
        if (link.fix !== null)
          this.#custody.planLinkFix(this.#ws, link.relPathFold, link.documentPath, null);
        continue;
      }
      if (link.fix !== null && cloudEquivalent(link.fix.to, to)) continue;
      this.#custody.planLinkFix(this.#ws, link.relPathFold, link.documentPath, {
        to,
        trigger: trigger ?? linkFixTrigger(link.relPath, to),
      });
      this.#retries.delete(linkKey(link));
    }
    return owned;
  }

  settled(folds: readonly PathFold[], finalPath: RelPath, bytes: DropBytes): void {
    for (const fold of new Set(folds)) {
      for (const link of this.#linksAssignableToBytes(
        this.#custody.linksOf(this.#ws, fold),
        bytes,
      )) {
        if (link.removing) continue;
        if (link.fix === null && cloudEquivalent(link.relPath, finalPath)) {
          this.#custody.dropLink(this.#ws, link.relPathFold, link.documentPath);
          this.#retries.delete(linkKey(link));
        } else {
          this.retarget([link], finalPath, null, bytes);
        }
      }
    }
  }

  remove(localFold: PathFold, sha256: Sha256Hex): number {
    const marked = this.#custody.markLinksRemoved(this.#ws, localFold, sha256);
    for (const link of this.#custody.linksOf(this.#ws, localFold))
      this.#retries.delete(linkKey(link));
    this.pump();
    return marked;
  }

  lease(localFold: PathFold, documentPath: string): void {
    this.#leases.add(leaseKey(localFold, documentPath));
  }

  leasedFolds(): Set<PathFold> {
    return new Set([...this.#leases].map(leaseFold));
  }

  release(localFold: PathFold, documentPath: string): void {
    if (!this.#leases.delete(leaseKey(localFold, documentPath))) return;
    for (const link of this.#custody.linksOf(this.#ws, localFold)) {
      if (link.documentPath === documentPath) this.#resetBackoff(linkKey(link));
    }
    this.pump();
  }

  discarded(localFold: PathFold): void {
    for (const link of this.#custody.linksOf(this.#ws, localFold)) {
      if (!link.removing && link.fix !== null) this.#retries.delete(linkKey(link));
    }
    this.#custody.cancelLinkFixes(this.#ws, localFold);
  }

  excluded(localFold: PathFold): void {
    for (const link of this.#custody.linksOf(this.#ws, localFold)) {
      if (link.localFold !== localFold) continue;
      this.#custody.dropLink(this.#ws, link.relPathFold, link.documentPath);
      this.#retries.delete(linkKey(link));
      this.#log.info(
        { event: 'asset.link-record.excluded' },
        'A link record whose dropped path is excluded was forgotten',
      );
    }
  }

  fileGone(localFold: PathFold): void {
    for (const link of this.#custody.linksOf(this.#ws, localFold)) {
      if (link.removing || link.localFold !== localFold) continue;
      this.#custody.dropLink(this.#ws, link.relPathFold, link.documentPath);
      this.#retries.delete(linkKey(link));
      this.#log.info(
        { event: 'asset.link-record.gone' },
        'A link record whose dropped file left before its upload settled was forgotten',
      );
    }
  }

  expire(link: AssetLink): void {
    this.#custody.dropLink(this.#ws, link.relPathFold, link.documentPath);
    this.#retries.delete(linkKey(link));
    this.#log.info(
      { event: 'asset.link-record.expired' },
      'A link record whose dropped file stayed gone was forgotten',
    );
  }

  get inFlight(): number {
    return this.#running.size;
  }

  reconnected(): void {
    for (const [key, retry] of this.#retries) {
      if (retry.unreachable) this.#retries.set(key, { ...retry, untilMs: 0 });
    }
    this.pump();
  }

  async flushRemovals(): Promise<void> {
    for (;;) {
      this.pump();
      if (this.#running.size === 0) return;
      await Promise.allSettled(this.#running);
    }
  }

  pump(): void {
    if (this.#stopped || this.#safety?.isOpen() === false) return;
    const admissions = new Map<RelPath, PathAdmission>();
    const admissionOf = (path: RelPath): PathAdmission => {
      const known = admissions.get(path);
      if (known !== undefined) return known;
      const admission = this.#assetAdmission(path);
      admissions.set(path, admission);
      return admission;
    };
    for (const link of [
      ...this.#custody.pendingLinkRemovals(this.#ws),
      ...this.#custody.pendingLinkFixes(this.#ws),
    ]) {
      if (admissionOf(link.localPath).kind === 'excluded') this.excluded(link.localFold);
    }
    const now = this.#now();
    const calls = new Map<string, LinkCall>();
    let wakeAtMs = Number.POSITIVE_INFINITY;
    const due = (link: AssetLink): boolean => {
      if (admissionOf(link.localPath).kind !== 'admitted') return false;
      const key = linkKey(link);
      if (this.#calling.has(key)) return false;
      const retry = this.#retries.get(key);
      if (retry === undefined || retry.untilMs <= now) return true;
      wakeAtMs = Math.min(wakeAtMs, retry.untilMs);
      return false;
    };
    const removalLineages: AssetLink[][] = [];
    for (const link of this.#custody.pendingLinkRemovals(this.#ws)) {
      const lineage = removalLineages.find((links) =>
        links.some(
          (prior) => prior.documentPath === link.documentPath && sameLinkOwnership(prior, link),
        ),
      );
      if (lineage === undefined) removalLineages.push([link]);
      else lineage.push(link);
    }
    for (const links of removalLineages) {
      if (links.map(due).some((ready) => !ready)) continue;
      const paths = [
        ...new Set(
          links
            .toSorted((a, b) => Number(a.fix === null) - Number(b.fix === null))
            .flatMap(removalPaths),
        ),
      ].slice(0, ASSET_LINK_REMOVE_PATH_CEILING);
      const callKey = `remove\u0000${paths.join('\u0000')}`;
      const call = calls.get(callKey) ?? { kind: 'remove', paths, links: [] };
      if (call.kind === 'remove') call.links.push(...links);
      calls.set(callKey, call);
    }
    for (const pending of this.#custody.pendingLinkFixes(this.#ws)) {
      const { fix } = pending;
      if (fix === null || this.#leases.has(leaseKey(pending.localFold, pending.documentPath)))
        continue;
      if (!due(pending)) continue;
      const link: PendingLink = { ...pending, fix };
      const callKey = `fix\u0000${link.relPath}\u0000${link.fix.to}`;
      const call = calls.get(callKey) ?? {
        kind: 'fix',
        from: link.relPath,
        to: link.fix.to,
        links: [],
      };
      if (call.kind === 'fix') call.links.push(link);
      calls.set(callKey, call);
    }
    for (const call of [...calls.values()].flatMap(inRequestSizedCalls)) {
      if (this.#running.size >= MAX_CALLS_IN_FLIGHT) break;
      if (
        call.links.some((link) =>
          this.#callingPages.has(`${link.documentPath}\u0000${link.sha256}`),
        )
      )
        continue;
      const admission = this.#safety?.admit('derived-write', {});
      if (admission?.kind === 'refused') break;
      this.#launch(call, admission?.permit);
    }
    this.#wakeAt(wakeAtMs);
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    this.#abort.abort(new Error('asset link fixer stopped'));
    await Promise.allSettled(this.#running);
  }

  #linksAssignableToBytes(links: readonly AssetLink[], bytes: DropBytes): AssetLink[] {
    const owned: AssetLink[] = [];
    for (const link of links) {
      if (link.sha256 === bytes.sha256) {
        owned.push(link);
        continue;
      }
      if (link.fix !== null) continue;
      if (inDropLineage(link, bytes)) owned.push(link);
      else if (!link.removing && link.localFold === bytes.fold) {
        this.#custody.dropLink(this.#ws, link.relPathFold, link.documentPath);
        this.#retries.delete(linkKey(link));
        this.#log.info(
          { event: 'asset.link-record.stale' },
          'A link record for bytes no longer at its dropped name was forgotten',
        );
      }
    }
    return owned;
  }

  #wakeAt(atMs: number): void {
    if (!Number.isFinite(atMs) || atMs >= this.#timerAtMs) return;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timerAtMs = atMs;
    this.#timer = setTimeout(
      () => {
        this.#timer = null;
        this.#timerAtMs = Number.POSITIVE_INFINITY;
        this.pump();
      },
      Math.max(0, atMs - this.#now()),
    );
    this.#timer.unref?.();
  }

  #answer<T>(request: Promise<T>, signal: AbortSignal): Promise<T | Unanswered> {
    return request.catch((err: unknown): Unanswered => {
      if (!signal.aborted) {
        this.#log.warn(
          { event: 'asset.link-fix.threw', error: err instanceof Error ? err.name : 'unknown' },
          'A link fix request threw before the cloud answered',
        );
      }
      return { kind: 'unanswered' };
    });
  }

  #rememberRewriteTargets(call: Extract<LinkCall, { readonly kind: 'fix' }>): PendingLink[] {
    const admitted: PendingLink[] = [];
    for (const link of call.links) {
      const existing = this.#custody.linkAt(this.#ws, pathFold(call.to), link.documentPath);
      if (existing !== null && !sameLinkOwnership(existing, link)) continue;
      if (existing === null) {
        const target = this.#custody.recordLink(this.#ws, {
          relPath: call.to,
          documentPath: link.documentPath,
          sha256: link.sha256,
          createdMs: link.createdMs,
          ...(link.pageId === undefined ? {} : { pageId: link.pageId }),
          ...(link.localHints === null ? {} : { localHints: link.localHints }),
        });
        this.#custody.relocateLinks(this.#ws, [target], link.localPath);
      }
      admitted.push(link);
    }
    return admitted;
  }

  #launch(call: LinkCall, permit: SafetyPermit | undefined): void {
    const keys = call.links.map(linkKey);
    const pages = call.links.map((link) => `${link.documentPath}\u0000${link.sha256}`);
    for (const key of keys) this.#calling.add(key);
    for (const page of pages) this.#callingPages.add(page);
    const signal = this.#abort.signal;
    const documentPaths = [...new Set(call.links.map((link) => link.documentPath))];
    let attempted: PendingLink[] = [];
    const send = (): Promise<() => void> =>
      call.kind === 'fix'
        ? this.#answer(
            crossWith(permit, () => {
              attempted = this.#rememberRewriteTargets(call);
              for (const link of call.links) {
                if (!attempted.includes(link)) this.#backoff(link, false);
              }
              return attempted.length === 0
                ? Promise.resolve<AssetLinkRewriteOutcome>({ kind: 'transient' })
                : this.#http.rewriteAssetLinks(
                    call.from,
                    call.to,
                    attempted.map((link) => link.documentPath),
                    signal,
                  );
            }),
            signal,
          ).then(async (outcome) => {
            const located = await this.#locatePages(attempted, outcome, signal);
            return () => this.#commitFix(attempted, call.to, outcome, located);
          })
        : this.#answer(
            crossWith(permit, () => this.#http.removeAssetLinks(call.paths, documentPaths, signal)),
            signal,
          ).then((outcome) => () => this.#commitRemove(call.links, call.paths, outcome));
    const run = (async (): Promise<void> => {
      let commit: () => void;
      try {
        commit = await send();
      } catch (err) {
        for (const key of keys) this.#calling.delete(key);
        for (const page of pages) this.#callingPages.delete(page);
        if (isSafetyRefusal(err)) return;
        throw err;
      }
      if (this.#stopped) return;
      await this.#schedule(async () => {
        try {
          if (!this.#stopped) commit();
        } finally {
          for (const key of keys) this.#calling.delete(key);
          for (const page of pages) this.#callingPages.delete(page);
        }
        if (!this.#stopped) this.#onCommitted();
      });
    })();
    this.#running.add(run);
    void run.finally(() => {
      this.#running.delete(run);
      this.pump();
    });
  }

  async #locatePages(
    links: readonly AssetLink[],
    outcome: AssetLinkRewriteOutcome | Unanswered,
    signal: AbortSignal,
  ): Promise<PageLocator> {
    const pageIds = new Set<string>();
    for (const link of links) {
      if (link.pageId !== undefined && fixResult(link.documentPath, outcome) === 'page-gone')
        pageIds.add(link.pageId);
    }
    if (pageIds.size === 0) return () => PAGE_GONE;
    const listed = await this.#answer(this.#http.pageNames(pageIds, signal), signal);
    return (link) => {
      if (link.pageId === undefined) return PAGE_GONE;
      if (listed.kind !== 'listed') return PAGE_UNLOCATED;
      const documentPath = listed.names.get(link.pageId);
      if (documentPath !== undefined) return { kind: 'named', documentPath };
      return listed.complete ? PAGE_GONE : PAGE_UNLOCATED;
    };
  }

  #commitFix(
    links: readonly PendingLink[],
    to: RelPath,
    outcome: AssetLinkRewriteOutcome | Unanswered,
    located: PageLocator,
  ): void {
    for (const link of links) {
      const current = this.#custody.linkAt(this.#ws, link.relPathFold, link.documentPath);
      if (current === null || !sameLinkIdentity(current, link)) {
        this.#releaseReservedTarget(link, to);
        continue;
      }
      const removing = current.removing;
      const result = fixResult(link.documentPath, outcome);
      if (
        result !== 'rewritten' &&
        result !== 'already-linked' &&
        current.fix !== null &&
        !cloudEquivalent(current.fix.to, to)
      )
        continue;
      if (result === 'not-linked' || result === 'refused' || result === 'page-gone')
        this.#releaseReservedTarget(current, to);
      switch (result) {
        case 'rewritten':
        case 'already-linked':
          this.#fixed(link, to, result);
          break;
        case 'page-gone':
          this.#pageGone(link, located(link), removing === true);
          break;
        case 'refused':
          if (!removing) this.#finish(link, link.fix.trigger, result);
          break;
        case 'not-linked':
          if (!removing) this.#notLinked(link);
          break;
        case 'retry':
        case 'retry-unreachable':
          if (!removing)
            this.#backoff(link, result === 'retry-unreachable', undefined, retryFloorMs(outcome));
          break;
      }
    }
  }

  #releaseReservedTarget(link: AssetLink, to: RelPath): void {
    const target = this.#custody.linkAt(this.#ws, pathFold(to), link.documentPath);
    if (
      target !== null &&
      target.relPathFold !== link.relPathFold &&
      target.fix === null &&
      sameLinkOwnership(target, link)
    )
      this.#custody.dropLink(this.#ws, target.relPathFold, target.documentPath);
  }

  #commitRemove(
    links: readonly AssetLink[],
    paths: readonly RelPath[],
    outcome: AssetLinkRemoveOutcome | Unanswered,
  ): void {
    const done: [AssetLink, LinkFixOutcome][] = [];
    for (const link of links) {
      const result = removeResult(link.documentPath, outcome);
      switch (result) {
        case 'removed':
        case 'page-gone':
        case 'refused':
          done.push([link, result]);
          break;
        case 'not-linked':
          if (this.#removalUnlinked(link)) done.push([link, 'not-linked']);
          break;
        case 'retry':
        case 'retry-unreachable':
          this.#backoff(link, result === 'retry-unreachable', undefined, retryFloorMs(outcome));
          break;
      }
    }
    const byFold = new Map<PathFold, string[]>();
    const completed: AssetLink[] = [];
    for (const [link, result] of done) {
      this.#retries.delete(linkKey(link));
      const current = this.#custody.linkAt(this.#ws, link.relPathFold, link.documentPath);
      if (current === null || !current.removing || !sameLinkIdentity(current, link)) continue;
      if (
        !completed.some(
          (prior) =>
            prior.documentPath === current.documentPath && sameLinkOwnership(prior, current),
        )
      ) {
        this.#count('remove', result);
        completed.push(current);
      }
      for (const sibling of this.#custody.linksOf(this.#ws, current.localFold)) {
        if (
          sibling.removing &&
          sibling.documentPath === current.documentPath &&
          sameLinkOwnership(sibling, current) &&
          removalPaths(sibling).every((path) => paths.some((sent) => cloudEquivalent(sent, path)))
        ) {
          this.#retries.delete(linkKey(sibling));
          byFold.set(sibling.relPathFold, [
            ...(byFold.get(sibling.relPathFold) ?? []),
            sibling.documentPath,
          ]);
        }
      }
    }
    for (const [fold, documentPaths] of byFold)
      this.#custody.dropLinks(this.#ws, fold, documentPaths);
  }

  #fixed(link: PendingLink, to: RelPath, outcome: LinkFixOutcome): void {
    this.#count(link.fix.trigger, outcome);
    this.#retries.delete(linkKey(link));
    const current = this.#custody.linkAt(this.#ws, link.relPathFold, link.documentPath);
    if (current === null || !sameLinkIdentity(current, link)) {
      const attempted = this.#custody.linkAt(this.#ws, pathFold(to), link.documentPath);
      if (attempted !== null && attempted.fix === null && sameLinkOwnership(attempted, link))
        this.#custody.dropLink(this.#ws, attempted.relPathFold, attempted.documentPath);
      return;
    }
    const remaining =
      current.fix !== null && !cloudEquivalent(current.fix.to, to) ? current.fix : null;
    if (!current.removing && remaining === null && this.#bytesSettled(current, to)) {
      for (const sibling of this.#custody.linksOf(this.#ws, current.localFold)) {
        if (
          !sibling.removing &&
          sibling.documentPath === current.documentPath &&
          sameLinkOwnership(sibling, current) &&
          (sibling.relPathFold === current.relPathFold || sibling.fix === null)
        )
          this.#custody.dropLink(this.#ws, sibling.relPathFold, sibling.documentPath);
      }
      return;
    }
    this.#custody.moveLink(this.#ws, link.relPathFold, link.documentPath, to, remaining);
  }

  #bytesSettled(link: AssetLink, to: RelPath): boolean {
    if (this.#isAssetBusy(link.localFold)) return false;
    if (this.#custody.byFold(this.#ws, pathFold(to)) !== null) return true;
    if (this.#custody.uploadAt(this.#ws, link.localFold) !== null) return false;
    const settled = this.#custody.byFold(this.#ws, link.localFold);
    return (
      settled !== null &&
      (settled.sha256 === link.sha256 || sameStatHints(settled.hints, link.localHints))
    );
  }

  #finish(link: AssetLink, trigger: LinkWorkTrigger, outcome: LinkFixOutcome): void {
    this.#count(trigger, outcome);
    this.#retries.delete(linkKey(link));
    this.#custody.dropLink(this.#ws, link.relPathFold, link.documentPath);
  }

  #notLinked(link: PendingLink): void {
    const now = this.#now();
    const since = this.#custody.markNotLinked(this.#ws, link.relPathFold, link.documentPath, now);
    if (since === null) {
      this.#retries.delete(linkKey(link));
      return;
    }
    if (now - since >= NOT_LINKED_RETENTION_MS) {
      this.#finish(link, link.fix.trigger, 'not-linked');
      return;
    }
    this.#backoff(link, false);
  }

  #pageGone(link: PendingLink, page: PageWhereabouts, removing: boolean): void {
    if (page.kind === 'gone') {
      for (const sibling of this.#custody.linksOf(this.#ws, link.localFold)) {
        if (sibling.documentPath === link.documentPath && sameLinkOwnership(sibling, link))
          this.#custody.dropLink(this.#ws, sibling.relPathFold, sibling.documentPath);
      }
      this.#finish(link, link.fix.trigger, 'page-gone');
      return;
    }
    if (removing) return;
    if (page.kind === 'named' && page.documentPath !== link.documentPath)
      this.#followPage(link, page.documentPath);
    else this.#notLinked(link);
  }

  #followPage(link: PendingLink, documentPath: string): void {
    const prior = this.#retries.get(linkKey(link));
    this.#retries.delete(linkKey(link));
    this.#custody.movePageLink(this.#ws, link.relPathFold, link.documentPath, documentPath);
    const moved = { ...link, documentPath };
    if (prior !== undefined) this.#retries.set(linkKey(moved), prior);
    this.#backoff(moved, false);
    this.#log.info(
      { event: 'asset.link-record.page-moved' },
      'A link record followed its page to the name the page has now',
    );
  }

  #removalUnlinked(link: AssetLink): boolean {
    const unlinked = (this.#retries.get(linkKey(link))?.unlinked ?? 0) + 1;
    if (unlinked > this.#ladder.length) return true;
    this.#backoff(link, false, unlinked);
    return false;
  }

  #resetBackoff(key: string): void {
    const serverUntilMs = this.#retries.get(key)?.serverUntilMs ?? 0;
    if (serverUntilMs <= this.#now()) {
      this.#retries.delete(key);
      return;
    }
    this.#retries.set(key, {
      untilMs: serverUntilMs,
      rung: 0,
      unreachable: false,
      unlinked: 0,
      serverUntilMs,
    });
  }

  #backoff(link: AssetLink, unreachable: boolean, unlinked?: number, floorMs = 0): void {
    const key = linkKey(link);
    const prior = this.#retries.get(key);
    const rung = prior?.rung ?? 0;
    const nowMs = this.#now();
    const wait = Math.max(
      floorMs > 0 ? jitterAbove(floorMs, this.#random) : 0,
      jitterBackoff(this.#ladder[Math.min(rung, this.#ladder.length - 1)] ?? 0, this.#random),
    );
    this.#retries.set(key, {
      untilMs: nowMs + wait,
      rung: rung + 1,
      unreachable,
      unlinked: unlinked ?? prior?.unlinked ?? 0,
      serverUntilMs: floorMs > 0 ? nowMs + floorMs : 0,
    });
  }

  #count(trigger: LinkWorkTrigger, outcome: LinkFixOutcome): void {
    countAssetLinkFix(trigger, outcome, this.#mode);
    this.#log.info(
      { event: 'asset.link-fix', trigger, outcome },
      'A link fix for a dropped file finished',
    );
  }
}
