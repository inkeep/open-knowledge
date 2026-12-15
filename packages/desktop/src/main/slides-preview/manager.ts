import { randomBytes } from 'node:crypto';
import {
  type SlidePreviewDiagnostic,
  SlidePreviewError,
  slidePreviewFailure,
} from '@inkeep/openknowledge-core/slides-preview';
import type { WebSocket } from 'ws';
import { getLogger } from '../desktop-logger.ts';
import {
  type DeckAdmission,
  type DeckSource,
  deckPreset,
  inProcessDeckAdmission,
} from './admission.ts';

export interface PreviewLease {
  id: string;
  hostname: string;
  projectId: string;
  docId: string;
  epoch: string;
  subject: string;
  expiresAt: number;
}
export interface PreviewRuntime {
  readonly sourceName?: string;
  readonly port: number;
  readonly id: string;
  readonly preset: 'default' | 'none';
  readonly upstreamToken: string;
  isAlive(): boolean;
  update(source: DeckSource): Promise<void>;
  stop(): Promise<void>;
}
export type PreviewRuntimeStarter = (source: DeckSource) => Promise<PreviewRuntime>;
export interface PreviewRuntimeCleanup {
  isAlive(): boolean;
  stop(): Promise<void>;
}
export class PreviewRuntimeStartError extends SlidePreviewError {
  readonly cleanup: PreviewRuntimeCleanup;
  constructor(cleanup: PreviewRuntimeCleanup, cause: unknown) {
    const original =
      cause instanceof SlidePreviewError
        ? cause
        : cause instanceof AggregateError
          ? (cause.errors as unknown[]).find(
              (error): error is SlidePreviewError => error instanceof SlidePreviewError,
            )
          : undefined;
    super(original?.diagnostic ?? { code: 'runtime' }, original?.retryable ?? true);
    this.message = 'Compiler startup cleanup is pending';
    this.cause = cause;
    this.cleanup = cleanup;
  }
}
interface ActiveDeck {
  source: DeckSource;
  status: 'starting' | 'ready' | 'rejected' | 'failed';
  runtime?: PreviewRuntime;
  cleanup?: PreviewRuntimeCleanup;
  starting?: Promise<PreviewRuntime>;
  update: Promise<void>;
  leases: Set<string>;
  idleUntil: number;
  diagnostic?: SlidePreviewDiagnostic;
  retryable?: boolean;
  retiring?: boolean;
  removing?: Promise<void>;
  cleanupFailures?: number;
  retryCleanupAt?: number;
}
const deckKey = (brain: string, doc: string) => JSON.stringify([brain, doc]);

export class PreviewManager {
  private readonly decks = new Map<string, ActiveDeck>();
  private readonly leases = new Map<string, PreviewLease>();
  private readonly hosts = new Map<string, string>();
  private readonly sockets = new Map<string, Set<WebSocket>>();
  private readonly reservations = new Map<
    string,
    { projectId: string; docId: string; subject: string; task: Promise<PreviewLease> }
  >();
  private readonly deadlines = new Map<string, ReturnType<typeof setTimeout>>();
  private stopping = false;
  readonly suffix: string;
  private readonly now: () => number;
  private readonly leaseMs: number;
  private readonly maxDecks: number;
  private readonly startRuntime: PreviewRuntimeStarter;
  private readonly admission: DeckAdmission;

  constructor(
    suffix: string,
    now: () => number = Date.now,
    leaseMs = 30_000,
    maxDecks = 2,
    startRuntime: PreviewRuntimeStarter,
    admission: DeckAdmission = inProcessDeckAdmission,
  ) {
    if (!/^[a-z0-9]+(?:[.-][a-z0-9]+)+(?::\d+)?$/.test(suffix))
      throw new Error('Invalid preview hostname suffix');
    this.suffix = suffix;
    this.now = now;
    this.leaseMs = leaseMs;
    this.maxDecks = maxDecks;
    this.startRuntime = startRuntime;
    this.admission = admission;
  }

  async publish(input: unknown): Promise<void> {
    if (this.stopping) throw new Error('Preview service is stopping');
    const parsed = await this.admission.admit(input);
    if (this.stopping) throw new Error('Preview service is stopping');
    const key = deckKey(parsed.projectId, parsed.docId);
    let deck = this.decks.get(key);
    if (deck?.removing && !deck.diagnostic && !deck.cleanupFailures) {
      await deck.removing.catch(() => undefined);
      if (this.stopping) throw new Error('Preview service is stopping');
      deck = this.decks.get(key);
    }
    if (deck?.retiring) throw new SlidePreviewError({ code: 'runtime' }, true);
    if (deck && deck.source.epoch !== parsed.epoch) {
      await this.remove(parsed.projectId, parsed.docId);
      deck = undefined;
    }
    if (!deck) {
      if (this.decks.size >= this.maxDecks) {
        const prompt = [...this.decks.values()].flatMap((candidate) =>
          candidate.removing && !candidate.diagnostic && !candidate.cleanupFailures
            ? [candidate.removing]
            : [],
        );
        if (prompt.length) await Promise.any(prompt).catch(() => undefined);
        if (this.stopping) throw new Error('Preview service is stopping');
        if (this.decks.has(key)) return this.publish(parsed);
      }
      if (this.decks.size >= this.maxDecks) throw new SlidePreviewError({ code: 'capacity' }, true);
      this.decks.set(key, {
        source: parsed,
        status: 'starting',
        leases: new Set(),
        update: Promise.resolve(),
        idleUntil: this.now() + this.leaseMs,
      });
      return;
    }
    if (parsed.seq < deck.source.seq) return;
    const changed =
      deck.source.name !== parsed.name ||
      deck.source.content !== parsed.content ||
      JSON.stringify(deck.source.assets) !== JSON.stringify(parsed.assets);
    deck.source = parsed;
    deck.diagnostic = undefined;
    deck.retryable = undefined;
    const active = deck;
    active.update = active.update
      .catch(() => undefined)
      .then(async () => {
        try {
          if (active.starting) await active.starting;
          if (!active.runtime) {
            active.status = 'starting';
            return;
          }
          if (!changed) {
            active.status = 'ready';
            return;
          }
          if (
            active.runtime.preset !== deckPreset(active.source.content) ||
            (active.runtime.sourceName !== undefined &&
              active.runtime.sourceName !== active.source.name)
          ) {
            active.status = 'starting';
            await active.runtime?.stop();
            active.starting = this.startRuntime(active.source);
            try {
              active.runtime = await active.starting;
            } finally {
              active.starting = undefined;
            }
          } else await active.runtime.update(active.source);
          active.status = 'ready';
        } catch (err) {
          getLogger('cloud-slides').error(
            {
              event: 'cloud.slides.update.failed',
              err,
              brainId: parsed.projectId,
              docId: parsed.docId,
            },
            'Preview update failed',
          );
          active.status = 'failed';
          ({ diagnostic: active.diagnostic, retryable: active.retryable } =
            slidePreviewFailure(err));
          if (err instanceof PreviewRuntimeStartError) {
            active.cleanup = err.cleanup;
            active.retiring = true;
          }
          try {
            await active.runtime?.stop();
            active.runtime = undefined;
          } catch (cleanupError) {
            active.retiring = true;
            getLogger('cloud-slides').error(
              {
                event: 'cloud.slides.cleanup.failed',
                err: cleanupError,
                brainId: parsed.projectId,
              },
              'Preview update cleanup failed',
            );
          }
        }
      });
    await active.update;
  }

  reject(brainId: string, docId: string, diagnostic: SlidePreviewDiagnostic): void {
    const deck = this.decks.get(deckKey(brainId, docId));
    if (deck) {
      deck.status = 'rejected';
      deck.diagnostic = diagnostic;
      deck.retryable = false;
    }
  }

  async open(
    brainId: string,
    docId: string,
    subject: string,
    requestedId?: string,
  ): Promise<PreviewLease> {
    if (this.stopping) throw new Error('Preview service is stopping');
    const id = requestedId ?? randomBytes(24).toString('hex');
    const existing = this.leases.get(id);
    if (existing) {
      if (
        existing.projectId !== brainId ||
        existing.docId !== docId ||
        existing.subject !== subject ||
        existing.expiresAt <= this.now()
      )
        throw new Error('Preview lease identity mismatch');
      const deck = this.decks.get(deckKey(brainId, docId));
      if (
        !deck ||
        deck.retiring ||
        deck.source.epoch !== existing.epoch ||
        deck.status === 'rejected'
      )
        throw new Error('Deck source unavailable');
      await this.readyRuntime(deck, brainId, docId);
      existing.expiresAt = this.now() + this.leaseMs;
      this.armDeadline(existing);
      return existing;
    }
    const reservation = this.reservations.get(id);
    if (reservation) {
      if (
        reservation.projectId !== brainId ||
        reservation.docId !== docId ||
        reservation.subject !== subject
      )
        throw new Error('Preview lease identity mismatch');
      return reservation.task;
    }
    const task = this.startLease(brainId, docId, subject, id);
    this.reservations.set(id, { projectId: brainId, docId, subject, task });
    try {
      return await task;
    } finally {
      this.reservations.delete(id);
    }
  }

  private async startLease(
    brainId: string,
    docId: string,
    subject: string,
    id: string,
  ): Promise<PreviewLease> {
    const deck = this.decks.get(deckKey(brainId, docId));
    if (!deck || deck.retiring || deck.status === 'rejected')
      throw new Error('Deck source unavailable');
    await this.readyRuntime(deck, brainId, docId);
    if (deck.retiring || this.decks.get(deckKey(brainId, docId)) !== deck)
      throw new Error('Deck source unavailable');
    const capability = randomBytes(24).toString('hex');
    const hostname = `${capability}.${this.suffix}`;
    const lease = {
      id,
      hostname,
      projectId: brainId,
      docId,
      epoch: deck.source.epoch,
      subject,
      expiresAt: this.now() + this.leaseMs,
    };
    this.leases.set(id, lease);
    this.hosts.set(hostname, id);
    deck.leases.add(id);
    this.armDeadline(lease);
    return lease;
  }

  renew(id: string, brainId: string, subject: string): PreviewLease | undefined {
    const lease = this.leases.get(id);
    if (
      !lease ||
      lease.projectId !== brainId ||
      lease.subject !== subject ||
      lease.expiresAt <= this.now()
    )
      return;
    lease.expiresAt = this.now() + this.leaseMs;
    this.armDeadline(lease);
    return lease;
  }
  boundLease(id: string, until: number): PreviewLease | undefined {
    const lease = this.leases.get(id);
    if (!lease || until <= this.now()) return;
    lease.expiresAt = Math.min(lease.expiresAt, until);
    this.armDeadline(lease);
    return lease;
  }
  private async readyRuntime(deck: ActiveDeck, brainId: string, docId: string): Promise<void> {
    if (deck.retiring) throw new SlidePreviewError({ code: 'runtime' }, true);
    if (deck.runtime?.isAlive()) return;
    try {
      if (deck.runtime) {
        try {
          await deck.runtime.stop();
          deck.runtime = undefined;
        } catch (err) {
          deck.retiring = true;
          throw err;
        }
      }
      deck.starting ??= this.startRuntime(deck.source);
      deck.runtime = await deck.starting;
      const current = this.decks.get(deckKey(brainId, docId));
      if (this.stopping || current !== deck || current.retiring || current.status === 'rejected') {
        await deck.runtime.stop();
        deck.runtime = undefined;
        throw new Error('Deck source unavailable');
      }
      deck.status = 'ready';
      deck.diagnostic = undefined;
      deck.retryable = undefined;
    } catch (error) {
      deck.status = 'failed';
      ({ diagnostic: deck.diagnostic, retryable: deck.retryable } = slidePreviewFailure(error));
      if (error instanceof PreviewRuntimeStartError) {
        deck.cleanup = error.cleanup;
        deck.retiring = true;
      }
      throw error;
    } finally {
      deck.starting = undefined;
    }
  }
  private armDeadline(lease: PreviewLease): void {
    clearTimeout(this.deadlines.get(lease.id));
    this.deadlines.set(
      lease.id,
      setTimeout(
        () => {
          if (lease.expiresAt <= this.now())
            void this.release(lease.id, lease.projectId, lease.subject).catch((error) =>
              getLogger('cloud-slides').error(
                { event: 'cloud.slides.expiry.failed', err: error, brainId: lease.projectId },
                'Preview expiry cleanup failed',
              ),
            );
          else this.armDeadline(lease);
        },
        Math.max(1, lease.expiresAt - this.now()),
      ),
    );
  }

  admit(hostname: string): { lease: PreviewLease; port: number; token: string } | undefined {
    const id = this.hosts.get(hostname);
    const lease = id ? this.leases.get(id) : undefined;
    if (!lease || lease.hostname !== hostname || lease.expiresAt <= this.now()) return;
    const deck = this.decks.get(deckKey(lease.projectId, lease.docId));
    if (
      !deck ||
      deck.retiring ||
      deck.source.epoch !== lease.epoch ||
      deck.status !== 'ready' ||
      !deck.runtime?.isAlive()
    )
      return;
    return { lease, port: deck.runtime.port, token: deck.runtime.upstreamToken };
  }

  state(id: string, brainId: string, subject: string) {
    const lease = this.leases.get(id);
    if (
      !lease ||
      lease.projectId !== brainId ||
      lease.subject !== subject ||
      lease.expiresAt <= this.now()
    )
      return;
    const deck = this.decks.get(deckKey(lease.projectId, lease.docId));
    return deck
      ? {
          ...(deck.runtime ? { runtimeId: deck.runtime.id } : {}),
          status: deck.runtime && !deck.runtime.isAlive() ? 'failed' : deck.status,
          requested: { epoch: deck.source.epoch, seq: deck.source.seq },
          rendered: 'unknown' as const,
          retryable: deck.runtime && !deck.runtime.isAlive() ? true : deck.retryable,
          ...(deck.diagnostic ? { diagnostic: deck.diagnostic } : {}),
        }
      : undefined;
  }
  trackSocket(id: string, socket: WebSocket): void {
    let sockets = this.sockets.get(id);
    if (!sockets) {
      sockets = new Set();
      this.sockets.set(id, sockets);
    }
    sockets.add(socket);
    socket.once('close', () => sockets?.delete(socket));
  }

  async release(id: string, brainId: string, subject: string): Promise<void> {
    const lease = this.leases.get(id);
    if (!lease || lease.projectId !== brainId || lease.subject !== subject) return;
    this.leases.delete(id);
    clearTimeout(this.deadlines.get(id));
    this.deadlines.delete(id);
    this.hosts.delete(lease.hostname);
    for (const socket of this.sockets.get(id) ?? []) socket.terminate();
    this.sockets.delete(id);
    const deck = this.decks.get(deckKey(brainId, lease.docId));
    deck?.leases.delete(id);
    if (deck?.leases.size === 0) await this.remove(brainId, lease.docId);
  }

  async revoke(brainId: string, subject?: string): Promise<void> {
    const results = await Promise.allSettled(
      [...this.leases.values()]
        .filter(
          (lease) =>
            lease.projectId === brainId && (subject === undefined || lease.subject === subject),
        )
        .map((lease) => this.release(lease.id, brainId, lease.subject)),
    );
    const failures = results.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : [],
    );
    if (failures.length) throw new AggregateError(failures, 'Preview revocation cleanup failed');
  }

  async sweep(): Promise<void> {
    for (const lease of this.leases.values())
      if (lease.expiresAt <= this.now())
        void this.release(lease.id, lease.projectId, lease.subject).catch((err) =>
          getLogger('cloud-slides').error(
            { event: 'cloud.slides.expiry.failed', err, brainId: lease.projectId },
            'Preview expiry cleanup failed',
          ),
        );
    const retiringDecks = [...this.decks.values()].filter(
      (deck) =>
        deck.retiring || (deck.leases.size === 0 && !deck.starting && deck.idleUntil <= this.now()),
    );
    for (const deck of retiringDecks) {
      if (deck.removing || (deck.retryCleanupAt ?? 0) > this.now()) continue;
      void this.remove(deck.source.projectId, deck.source.docId).catch((err) =>
        getLogger('cloud-slides').error(
          { event: 'cloud.slides.cleanup.failed', err, brainId: deck.source.projectId },
          'Retiring preview cleanup failed',
        ),
      );
    }
  }

  async remove(brainId: string, docId: string): Promise<void> {
    const key = deckKey(brainId, docId);
    const deck = this.decks.get(key);
    if (!deck) return;
    if (deck.removing) return deck.removing;
    deck.retiring = true;
    deck.status = 'failed';
    for (const id of deck.leases) {
      const lease = this.leases.get(id);
      if (lease) {
        this.leases.delete(id);
        clearTimeout(this.deadlines.get(id));
        this.deadlines.delete(id);
        this.hosts.delete(lease.hostname);
        for (const socket of this.sockets.get(id) ?? []) socket.terminate();
        this.sockets.delete(id);
      }
    }
    deck.leases.clear();
    deck.removing = (async () => {
      await deck.update.catch(() => undefined);
      if (deck.starting) await deck.starting.catch(() => undefined);
      await deck.runtime?.stop();
      await deck.cleanup?.stop();
      if (this.decks.get(key) === deck) this.decks.delete(key);
    })();
    try {
      await deck.removing;
    } catch (error) {
      deck.cleanupFailures = (deck.cleanupFailures ?? 0) + 1;
      deck.retryCleanupAt =
        this.now() + Math.min(30_000, 1000 * 2 ** Math.min(5, deck.cleanupFailures - 1));
      throw error;
    } finally {
      deck.removing = undefined;
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    const results = await Promise.allSettled(
      [...this.decks.values()].map((deck) => this.remove(deck.source.projectId, deck.source.docId)),
    );
    const failures = results.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : [],
    );
    if (failures.length) throw new AggregateError(failures, 'Preview shutdown cleanup failed');
  }
}
