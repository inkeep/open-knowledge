import type { ResolvedNewChatSettings } from '@inkeep/openknowledge-core/acp/new-chat-settings';
import type { PinoLogger } from '../logger.ts';
import type { AgentRef } from './launch-preparation.ts';
import { ThreadOpError } from './thread-op-error.ts';

export { UNCLAIMED_AGENT_LIFETIME_MS } from '@inkeep/openknowledge-core/acp/thread-protocol';

export interface AgentIntent {
  readonly agent: AgentRef;
  readonly newChatSettings?: ResolvedNewChatSettings;
  readonly attachmentDraftId?: string;
}

export type UnclaimedStopReason =
  | 'expired'
  | 'withdrawn'
  | 'owner-gone'
  | 'missed'
  | 'replaced'
  | 'capacity'
  | 'failed'
  | 'shutdown';

export function settingsKey(settings: ResolvedNewChatSettings | undefined): string {
  const options = settings?.configOptions ?? {};
  const optionsByName = Object.keys(options)
    .sort()
    .map((name) => [name, options[name]]);
  return JSON.stringify([settings?.mode ?? null, settings?.contextWindow ?? null, optionsByName]);
}

export function sameLaunch(held: AgentIntent, wanted: AgentIntent): boolean {
  return (
    sameAgent(held, wanted) &&
    held.attachmentDraftId === wanted.attachmentDraftId &&
    held.newChatSettings?.contextWindow === wanted.newChatSettings?.contextWindow
  );
}

function settingsCover(
  held: ResolvedNewChatSettings | undefined,
  wanted: ResolvedNewChatSettings | undefined,
): boolean {
  if (held === undefined) return true;
  if (held.mode !== undefined && wanted?.mode === undefined) return false;
  const wantedOptions = wanted?.configOptions ?? {};
  return Object.keys(held.configOptions).every((name) => Object.hasOwn(wantedOptions, name));
}

function sameAgent(held: AgentIntent, wanted: AgentIntent): boolean {
  return held.agent.source === wanted.agent.source && held.agent.id === wanted.agent.id;
}

export function canClaim(held: AgentIntent, wanted: AgentIntent): boolean {
  return sameLaunch(held, wanted) && settingsCover(held.newChatSettings, wanted.newChatSettings);
}

export interface EarlyAgentHost<R extends object> {
  open(intent: AgentIntent, threadId: string, opened: (record: R) => void): Promise<R>;
  discard(record: R, reason: UnclaimedStopReason, placeFreed: () => void): Promise<void>;
  applySettings(record: R, settings: ResolvedNewChatSettings): Promise<void>;
  live(record: R): boolean;
  outdated(record: R): boolean;
  placeFree(excludingThreadId: string | undefined): boolean;
  roomChanged(): void;
  readonly log: PinoLogger;
}

export interface EarlyStartMiss {
  readonly reason: UnclaimedStopReason;
  readonly ageMs: number;
}

export type EarlyAgentClaim<R extends object> =
  | { readonly kind: 'claimed'; readonly record: R; adopt(): boolean }
  | { readonly kind: 'missed'; readonly miss?: EarlyStartMiss };

export const FAILED_EARLY_START: EarlyStartMiss = { reason: 'failed', ageMs: 0 };

const FAILED_AT_CLAIM: EarlyAgentClaim<never> = { kind: 'missed', miss: FAILED_EARLY_START };

interface HeldAgent<R extends object> {
  readonly threadId: string;
  intent: AgentIntent;
  owner: object;
  timer: ReturnType<typeof setTimeout> | null;
  record: R | null;
  opened: Promise<R | null>;
  applied: ResolvedNewChatSettings | undefined;
  settings: Promise<void>;
}

interface LastStop {
  readonly reason: UnclaimedStopReason;
  readonly at: number;
}

export class EarlyAgent<R extends object> {
  private readonly lifetimeMs: number;
  private readonly host: EarlyAgentHost<R>;
  private held: HeldAgent<R> | null = null;
  private failed: { readonly intent: AgentIntent; readonly at: number } | null = null;
  private readonly lastStops = new WeakMap<object, LastStop>();
  private readonly places = new Set<string>();
  private readonly stoppedStarts = new Set<string>();
  private readonly stopping = new Set<Promise<void>>();
  private readonly givenUp = new WeakSet<object>();

  constructor(opts: { readonly lifetimeMs: number; readonly host: EarlyAgentHost<R> }) {
    this.lifetimeMs = opts.lifetimeMs;
    this.host = opts.host;
  }

  offer(intent: AgentIntent, owner: object): void {
    const held = this.held;
    const serves = held !== null && canClaim(held.intent, intent);
    if (!serves && !this.host.placeFree(held?.threadId)) {
      this.stop('capacity');
      return;
    }
    if (this.failedLately(intent)) return;
    this.failed = null;
    if (held !== null && serves) {
      held.owner = owner;
      this.arm(held);
      this.takeSettings(held, intent);
      return;
    }
    this.stop('replaced');
    this.start(intent, owner);
  }

  withdraw(owner: object, reason: 'withdrawn' | 'owner-gone'): void {
    if (this.held?.owner === owner) this.stop(reason);
  }

  async claim(intent: AgentIntent, owner: object | undefined): Promise<EarlyAgentClaim<R>> {
    if (this.failed !== null && sameAgent(this.failed.intent, intent)) this.failed = null;
    const held = this.held;
    if (held !== null && !canClaim(held.intent, intent)) this.stop('missed');
    const miss = this.missFor(owner);
    if (held === null || this.held !== held) {
      return miss === undefined ? { kind: 'missed' } : { kind: 'missed', miss };
    }
    this.release(held);
    const record = await held.opened;
    await held.settings;
    if (record === null) return FAILED_AT_CLAIM;
    if (this.host.live(record) && this.host.outdated(record)) {
      this.track(
        held.threadId,
        this.host.discard(record, 'replaced', () => this.freePlace(held.threadId)),
      );
      return { kind: 'missed', miss: { reason: 'replaced', ageMs: 0 } };
    }
    const wanted = intent.newChatSettings;
    if (
      this.host.live(record) &&
      wanted !== undefined &&
      settingsKey(wanted) !== settingsKey(held.applied)
    ) {
      await this.host.applySettings(record, wanted);
    }
    return { kind: 'claimed', record, adopt: () => this.adopted(held, record) };
  }

  placesHeld(excludingThreadId?: string): number {
    let count = 0;
    for (const threadId of this.places) if (threadId !== excludingThreadId) count += 1;
    return count;
  }

  stoppedBeforeOpen(threadId: string | undefined): boolean {
    return threadId !== undefined && this.stoppedStarts.has(threadId);
  }

  stopsInFlight(): Promise<unknown> | null {
    return this.stopping.size === 0 ? null : Promise.allSettled(this.stopping);
  }

  yieldPlace(): void {
    this.stop('capacity');
  }

  giveUp(threadId: string, record: R): boolean {
    if (this.givenUp.has(record)) return false;
    this.givenUp.add(record);
    if (this.held?.threadId === threadId) this.stop('failed');
    else
      this.track(
        threadId,
        this.host.discard(record, 'failed', () => this.freePlace(threadId)),
      );
    return true;
  }

  async shutdown(): Promise<void> {
    this.stop('shutdown');
    await Promise.allSettled(this.stopping);
  }

  private start(intent: AgentIntent, owner: object): void {
    const threadId = crypto.randomUUID();
    this.places.add(threadId);
    const held: HeldAgent<R> = {
      threadId,
      intent,
      owner,
      timer: null,
      record: null,
      opened: Promise.resolve(null),
      applied: intent.newChatSettings,
      settings: Promise.resolve(),
    };
    held.opened = this.host
      .open(intent, threadId, (record) => {
        held.record = record;
      })
      .catch((err: unknown) => {
        this.freePlace(threadId);
        const stoppedFirst = this.stoppedBeforeOpen(threadId);
        const lostTheLastPlace =
          !stoppedFirst && err instanceof ThreadOpError && err.code === 'capacity';
        this.host.log.info(
          { err, threadId, agentId: intent.agent.id },
          stoppedFirst
            ? '[acp-threads] early agent start stopped before its launch'
            : lostTheLastPlace
              ? '[acp-threads] early agent start found the host at its chat limit'
              : '[acp-threads] early agent start gave up before its launch',
        );
        if (this.held === held) this.stop(lostTheLastPlace ? 'capacity' : 'failed');
        return null;
      });
    this.held = held;
    this.arm(held);
  }

  private adopted(held: HeldAgent<R>, record: R): boolean {
    if (!this.host.live(record)) {
      this.track(
        held.threadId,
        this.host.discard(record, 'shutdown', () => this.freePlace(held.threadId)),
      );
      return false;
    }
    this.places.delete(held.threadId);
    return true;
  }

  private takeSettings(held: HeldAgent<R>, intent: AgentIntent): void {
    const wanted = intent.newChatSettings;
    const changed =
      wanted !== undefined && settingsKey(wanted) !== settingsKey(held.intent.newChatSettings);
    held.intent = intent;
    if (!changed) return;
    held.settings = held.settings.then(async () => {
      const record = await held.opened;
      if (record === null || this.held !== held || !this.host.live(record)) return;
      await this.host.applySettings(record, wanted).then(
        () => {
          held.applied = wanted;
        },
        (err: unknown) => {
          this.host.log.warn(
            { err, threadId: held.threadId, agentId: intent.agent.id },
            '[acp-threads] settings of a repeated intent could not be applied to the early agent',
          );
        },
      );
    });
  }

  private stop(reason: UnclaimedStopReason): void {
    const held = this.held;
    if (held === null) return;
    this.release(held);
    this.lastStops.set(held.owner, { reason, at: Date.now() });
    if (reason === 'failed') this.failed = { intent: held.intent, at: Date.now() };
    this.stoppedStarts.add(held.threadId);
    if (held.record === null) this.freePlace(held.threadId);
    this.host.roomChanged();
    this.track(
      held.threadId,
      held.opened.then((record) =>
        record === null
          ? undefined
          : this.host.discard(record, reason, () => this.freePlace(held.threadId)),
      ),
    );
  }

  private freePlace(threadId: string): void {
    if (this.places.delete(threadId)) this.host.roomChanged();
  }

  private track(threadId: string, stopping: Promise<void>): void {
    const tracked = stopping
      .catch((err: unknown) => {
        this.host.log.warn({ err, threadId }, '[acp-threads] unclaimed agent stop failed');
      })
      .finally(() => {
        this.stopping.delete(tracked);
        this.places.delete(threadId);
        this.stoppedStarts.delete(threadId);
        this.host.roomChanged();
      });
    this.stopping.add(tracked);
  }

  private missFor(owner: object | undefined): EarlyStartMiss | undefined {
    if (owner === undefined) return undefined;
    const last = this.lastStops.get(owner);
    this.lastStops.delete(owner);
    if (last === undefined) return undefined;
    const ageMs = Date.now() - last.at;
    return ageMs < this.lifetimeMs ? { reason: last.reason, ageMs } : undefined;
  }

  private failedLately(intent: AgentIntent): boolean {
    const failed = this.failed;
    return (
      failed !== null &&
      sameLaunch(failed.intent, intent) &&
      Date.now() - failed.at < this.lifetimeMs
    );
  }

  private arm(held: HeldAgent<R>): void {
    if (held.timer !== null) clearTimeout(held.timer);
    held.timer = setTimeout(() => {
      if (this.held === held) this.stop('expired');
    }, this.lifetimeMs);
    held.timer.unref?.();
  }

  private release(held: HeldAgent<R>): void {
    if (held.timer !== null) clearTimeout(held.timer);
    held.timer = null;
    this.held = null;
  }
}
