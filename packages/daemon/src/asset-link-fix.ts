import { ASSET_RENAME_REFERENCE_CEILING } from '@inkeep/openknowledge-core';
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
  | { readonly kind: 'named'; readonly docName: string }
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
  return call.kind === 'fix'
    ? requestSized(call.links).map((links) => ({ ...call, links }))
    : requestSized(call.links).map((links) => ({ ...call, links }));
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

function linkKey(link: Pick<AssetLink, 'relPathFold' | 'docName'>): string {
  return `${link.relPathFold}\u0000${link.docName}`;
}

function leaseKey(localFold: PathFold, docName: string): string {
  return `${localFold}\u0000${docName}`;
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
  docName: string,
  outcome: AssetLinkRewriteOutcome | Unanswered,
): CallResult | 'rewritten' | 'already-linked' {
  switch (outcome.kind) {
    case 'answered': {
      if (outcome.rewritten.includes(docName)) return 'rewritten';
      const skip = outcome.skipped.find((skipped) => skipped.docName === docName)?.reason;
      if (skip === 'already_linked') return 'already-linked';
      if (skip === 'not_found') return 'page-gone';
      return skip === 'not_linked' || skip === 'conflict' ? 'not-linked' : 'retry';
    }
    case 'interrupted':
      if (outcome.refusedDocs?.includes(docName)) return 'refused';
      return outcome.rewritten.includes(docName) ? 'rewritten' : 'retry';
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
  docName: string,
  outcome: AssetLinkRemoveOutcome | Unanswered,
): CallResult | 'removed' {
  switch (outcome.kind) {
    case 'answered': {
      if (outcome.removed.includes(docName)) return 'removed';
      const skip = outcome.skipped.find((skipped) => skipped.docName === docName)?.reason;
      if (skip === 'not_found') return 'page-gone';
      if (skip === 'conflict') return 'refused';
      return skip === 'not_linked' ? 'not-linked' : 'retry';
    }
    case 'interrupted':
      if (outcome.refusedDocs?.includes(docName)) return 'refused';
      return outcome.removed.includes(docName) ? 'removed' : 'retry';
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
  readonly #onCommitted: () => void;
  readonly #safety: EffectGate | undefined;
  readonly #retries = new Map<string, Retry>();
  readonly #calling = new Set<string>();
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
          this.#custody.planLinkFix(this.#ws, link.relPathFold, link.docName, null);
        continue;
      }
      if (link.fix !== null && cloudEquivalent(link.fix.to, to)) continue;
      this.#custody.planLinkFix(this.#ws, link.relPathFold, link.docName, {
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
          this.#custody.dropLink(this.#ws, link.relPathFold, link.docName);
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

  lease(localFold: PathFold, docName: string): void {
    this.#leases.add(leaseKey(localFold, docName));
  }

  leasedFolds(): Set<PathFold> {
    return new Set([...this.#leases].map(leaseFold));
  }

  release(localFold: PathFold, docName: string): void {
    if (!this.#leases.delete(leaseKey(localFold, docName))) return;
    for (const link of this.#custody.linksOf(this.#ws, localFold)) {
      if (link.docName === docName) this.#resetBackoff(linkKey(link));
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
      this.#custody.dropLink(this.#ws, link.relPathFold, link.docName);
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
      this.#custody.dropLink(this.#ws, link.relPathFold, link.docName);
      this.#retries.delete(linkKey(link));
      this.#log.info(
        { event: 'asset.link-record.gone' },
        'A link record whose dropped file left before its upload settled was forgotten',
      );
    }
  }

  expire(link: AssetLink): void {
    this.#custody.dropLink(this.#ws, link.relPathFold, link.docName);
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
    for (const link of this.#custody.pendingLinkRemovals(this.#ws)) {
      if (!due(link)) continue;
      const paths = removalPaths(link);
      const callKey = `remove\u0000${paths.join('\u0000')}`;
      const call = calls.get(callKey) ?? { kind: 'remove', paths, links: [] };
      if (call.kind === 'remove') call.links.push(link);
      calls.set(callKey, call);
    }
    for (const pending of this.#custody.pendingLinkFixes(this.#ws)) {
      const { fix } = pending;
      if (fix === null || this.#leases.has(leaseKey(pending.localFold, pending.docName))) continue;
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
        this.#custody.dropLink(this.#ws, link.relPathFold, link.docName);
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

  #launch(call: LinkCall, permit: SafetyPermit | undefined): void {
    const keys = call.links.map(linkKey);
    for (const key of keys) this.#calling.add(key);
    const signal = this.#abort.signal;
    const docNames = call.links.map((link) => link.docName);
    const send = (): Promise<() => void> =>
      call.kind === 'fix'
        ? this.#answer(
            crossWith(permit, () =>
              this.#http.rewriteAssetLinks(call.from, call.to, docNames, signal),
            ),
            signal,
          ).then(async (outcome) => {
            const located = await this.#locatePages(call.links, outcome, signal);
            return () => this.#commitFix(call.links, call.to, outcome, located);
          })
        : this.#answer(
            crossWith(permit, () => this.#http.removeAssetLinks(call.paths, docNames, signal)),
            signal,
          ).then((outcome) => () => this.#commitRemove(call.links, outcome));
    const run = (async (): Promise<void> => {
      let commit: () => void;
      try {
        commit = await send();
      } catch (err) {
        for (const key of keys) this.#calling.delete(key);
        if (isSafetyRefusal(err)) return;
        throw err;
      }
      if (this.#stopped) return;
      await this.#schedule(async () => {
        try {
          if (!this.#stopped) commit();
        } finally {
          for (const key of keys) this.#calling.delete(key);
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
      if (link.pageId !== undefined && fixResult(link.docName, outcome) === 'page-gone')
        pageIds.add(link.pageId);
    }
    if (pageIds.size === 0) return () => PAGE_GONE;
    const listed = await this.#answer(this.#http.pageNames(pageIds, signal), signal);
    return (link) => {
      if (link.pageId === undefined) return PAGE_GONE;
      if (listed.kind !== 'listed') return PAGE_UNLOCATED;
      const docName = listed.names.get(link.pageId);
      if (docName !== undefined) return { kind: 'named', docName };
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
      const removing = this.#custody.linkAt(this.#ws, link.relPathFold, link.docName)?.removing;
      const result = fixResult(link.docName, outcome);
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

  #commitRemove(links: readonly AssetLink[], outcome: AssetLinkRemoveOutcome | Unanswered): void {
    const done: [AssetLink, LinkFixOutcome][] = [];
    for (const link of links) {
      const result = removeResult(link.docName, outcome);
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
    for (const [link, result] of done) {
      this.#count('remove', result);
      this.#retries.delete(linkKey(link));
      if (this.#custody.linkAt(this.#ws, link.relPathFold, link.docName)?.removing !== true)
        continue;
      byFold.set(link.relPathFold, [...(byFold.get(link.relPathFold) ?? []), link.docName]);
    }
    for (const [fold, docNames] of byFold) this.#custody.dropLinks(this.#ws, fold, docNames);
  }

  #fixed(link: PendingLink, to: RelPath, outcome: LinkFixOutcome): void {
    this.#count(link.fix.trigger, outcome);
    this.#retries.delete(linkKey(link));
    const current = this.#custody.linkAt(this.#ws, link.relPathFold, link.docName);
    if (current === null) return;
    const remaining =
      current.fix !== null && !cloudEquivalent(current.fix.to, to) ? current.fix : null;
    if (!current.removing && remaining === null && this.#bytesSettled(current, to)) {
      this.#custody.dropLink(this.#ws, link.relPathFold, link.docName);
      return;
    }
    this.#custody.moveLink(this.#ws, link.relPathFold, link.docName, to, remaining);
  }

  #bytesSettled(link: AssetLink, to: RelPath): boolean {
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
    this.#custody.dropLink(this.#ws, link.relPathFold, link.docName);
  }

  #notLinked(link: PendingLink): void {
    const now = this.#now();
    const since = this.#custody.markNotLinked(this.#ws, link.relPathFold, link.docName, now);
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
      this.#finish(link, link.fix.trigger, 'page-gone');
      return;
    }
    if (removing) return;
    if (page.kind === 'named' && page.docName !== link.docName)
      this.#followPage(link, page.docName);
    else this.#notLinked(link);
  }

  #followPage(link: PendingLink, docName: string): void {
    const prior = this.#retries.get(linkKey(link));
    this.#retries.delete(linkKey(link));
    this.#custody.movePageLink(this.#ws, link.relPathFold, link.docName, docName);
    const moved = { ...link, docName };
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
