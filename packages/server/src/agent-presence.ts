import type { Hocuspocus } from '@hocuspocus/server';
import {
  type AgentPresenceEntry,
  displayNameFromClientName,
  SYSTEM_DOC_NAME,
} from '@inkeep/openknowledge-core';
import { isPresenceEligibleAgentId } from './agent-id.ts';
import { incrementAgentPresenceMutationError } from './metrics.ts';
import { getLogger } from './runtime-logger.ts';

export const BROADCASTER_EVICTION_MS = 5_000 * 4;

export interface AgentPresenceOptions {
  readonly evictionMs?: number;
  readonly expiry?: 'always' | 'while-watched';
}

export class AgentPresenceBroadcaster {
  private readonly hocuspocus: Hocuspocus;
  private readonly log = getLogger('agent-presence');
  private readonly evictionMs: number;
  private readonly expiresWhileWatchedOnly: boolean;
  private warnedMissing = false;
  private destroyed = false;
  private expiry: ReturnType<typeof setTimeout> | undefined;
  private readonly setObservers = new Set<(agentId: string) => void>();
  private readonly identityDerived = new Set<string>();

  constructor(hocuspocus: Hocuspocus, options: AgentPresenceOptions = {}) {
    this.hocuspocus = hocuspocus;
    this.evictionMs = options.evictionMs ?? BROADCASTER_EVICTION_MS;
    this.expiresWhileWatchedOnly = options.expiry === 'while-watched';
  }

  setPresence(
    agentId: string,
    entry: AgentPresenceEntry,
    keyOrigin: 'sent' | 'identity' = 'sent',
  ): void {
    if (!isPresenceEligibleAgentId(agentId)) return;
    let evictedCount = 0;
    const mutated = this.mutateAgentPresence((current) => {
      const now = Date.now();
      const next: Record<string, AgentPresenceEntry> = {};
      for (const [id, e] of Object.entries(current)) {
        if (now - e.ts >= this.evictionMs && id !== agentId) {
          evictedCount++;
          continue;
        }
        next[id] = e;
      }
      next[agentId] = { ...entry, displayName: displayNameFromClientName(entry.displayName) };
      return next;
    });
    if (mutated) {
      this.log.debug(
        { agentId, action: 'set', currentDoc: entry.currentDoc, ts: entry.ts },
        '[agent-presence] set',
      );
      if (evictedCount > 0) {
        this.log.info(
          { evictedCount, thresholdMs: this.evictionMs },
          '[agent-presence] evicted stale entries',
        );
      }
      if (keyOrigin === 'identity') this.identityDerived.add(agentId);
      for (const observe of this.setObservers) observe(agentId);
    }
  }

  isIdentityDerived(agentId: string): boolean {
    return this.identityDerived.has(agentId);
  }

  observePresenceSet(observer: (agentId: string) => void): () => void {
    this.setObservers.add(observer);
    return () => this.setObservers.delete(observer);
  }

  clearPresence(agentId: string): void {
    if (!isPresenceEligibleAgentId(agentId)) return;
    let removed = false;
    const mutated = this.mutateAgentPresence((current) => {
      const existing = current[agentId];
      if (!existing) return current;
      removed = true;
      const { [agentId]: _dropped, ...rest } = current;
      return rest;
    });
    if (mutated && removed) {
      this.log.info(
        { agentId, action: 'clear', currentDoc: null, ts: Date.now() },
        '[agent-presence] clear',
      );
    }
  }

  touchMode(agentId: string, mode: AgentPresenceEntry['mode']): void {
    if (!isPresenceEligibleAgentId(agentId)) return;
    const touched: { currentDoc: string | null; ts: number }[] = [];
    let existed = false;
    const mutated = this.mutateAgentPresence((current) => {
      const existing = current[agentId];
      if (!existing) return current;
      existed = true;
      const ts = Date.now();
      touched.push({ currentDoc: existing.currentDoc, ts });
      return { ...current, [agentId]: { ...existing, mode, ts } };
    });
    const record = touched[0];
    if (mutated && record) {
      this.log.debug(
        { agentId, action: 'touchMode', currentDoc: record.currentDoc, ts: record.ts, mode },
        '[agent-presence] touchMode',
      );
    } else if (!existed) {
      this.log.debug(
        { agentId, action: 'touchMode', mode, reason: 'entry-missing' },
        '[agent-presence] touchMode skipped — no entry for agentId',
      );
    }
  }

  bumpPresenceTs(agentId: string): void {
    if (!isPresenceEligibleAgentId(agentId)) return;
    let touchedTs: number | null = null;
    this.mutateAgentPresence((current) => {
      const existing = current[agentId];
      if (!existing) return current;
      const ts = Date.now();
      touchedTs = ts;
      return { ...current, [agentId]: { ...existing, ts } };
    });
    if (touchedTs !== null) {
      this.log.debug({ agentId, action: 'bumpTs', ts: touchedTs }, '[agent-presence] bumpTs');
    }
  }

  getPresenceMap(): Record<string, AgentPresenceEntry> {
    const awareness = this.resolveAwareness();
    if (!awareness) return {};
    const state = awareness.getLocalState() as {
      agentPresence?: Record<string, AgentPresenceEntry>;
    };
    return state?.agentPresence ?? {};
  }

  reviewExpiry(): void {
    if (this.expiresWhileWatchedOnly) this.scheduleExpiry(this.getPresenceMap());
  }

  destroy(): void {
    this.destroyed = true;
    if (this.expiry !== undefined) clearTimeout(this.expiry);
    this.expiry = undefined;
  }

  private watched(): boolean {
    return (this.hocuspocus.documents.get(SYSTEM_DOC_NAME)?.connections.size ?? 0) > 0;
  }

  private scheduleExpiry(presence: Record<string, AgentPresenceEntry>): void {
    if (this.expiry !== undefined) clearTimeout(this.expiry);
    this.expiry = undefined;
    const entries = Object.values(presence);
    if (this.destroyed || entries.length === 0) return;
    if (this.expiresWhileWatchedOnly && !this.watched()) return;
    const newest = Math.max(...entries.map((entry) => entry.ts));
    this.expiry = setTimeout(
      () => {
        this.expiry = undefined;
        this.expireStale();
      },
      Math.max(0, newest + this.evictionMs - Date.now()),
    );
  }

  private expireStale(): void {
    const awareness = this.resolveAwareness();
    if (this.destroyed || !awareness) return;
    const { agentPresence, ...rest } = (awareness.getLocalState() ?? {}) as {
      agentPresence?: Record<string, AgentPresenceEntry>;
    };
    const now = Date.now();
    const live = Object.fromEntries(
      Object.entries(agentPresence ?? {}).filter(([, entry]) => now - entry.ts < this.evictionMs),
    );
    this.forgetIdentityDerivedOutside(live);
    if (Object.keys(live).length > 0) {
      awareness.setLocalState({ ...rest, agentPresence: live });
      this.scheduleExpiry(live);
    } else awareness.setLocalState(Object.keys(rest).length > 0 ? rest : null);
  }

  private mutateAgentPresence(
    update: (current: Record<string, AgentPresenceEntry>) => Record<string, AgentPresenceEntry>,
  ): boolean {
    if (this.destroyed) return false;
    const awareness = this.resolveAwareness();
    if (!awareness) return false;
    try {
      const existing = (awareness.getLocalState() ?? {}) as {
        agentPresence?: Record<string, AgentPresenceEntry>;
      };
      const current = existing.agentPresence ?? {};
      const nextPresence = update(current);
      awareness.setLocalState({ ...existing, agentPresence: nextPresence });
      this.forgetIdentityDerivedOutside(nextPresence);
      this.scheduleExpiry(nextPresence);
      return true;
    } catch (err) {
      incrementAgentPresenceMutationError();
      this.log.error({ err }, '[agent-presence] awareness mutation failed');
      return false;
    }
  }

  private forgetIdentityDerivedOutside(presence: Record<string, AgentPresenceEntry>): void {
    for (const agentId of this.identityDerived)
      if (!Object.hasOwn(presence, agentId)) this.identityDerived.delete(agentId);
  }

  private resolveAwareness(): DocumentWithAwareness['awareness'] | null {
    const doc = this.hocuspocus.documents.get(SYSTEM_DOC_NAME);
    if (!doc) {
      if (!this.warnedMissing) {
        this.log.warn(
          {},
          '[agent-presence] __system__ document not found — presence updates will be dropped until it is materialized',
        );
        this.warnedMissing = true;
      }
      return null;
    }
    if (this.warnedMissing) {
      this.log.info(
        {},
        '[agent-presence] __system__ document now available — resuming presence updates',
      );
      this.warnedMissing = false;
    }
    return getAwareness(doc);
  }
}

type DocumentWithAwareness = {
  awareness: {
    getLocalState: () => Record<string, unknown> | null;
    setLocalState: (state: Record<string, unknown> | null) => void;
  };
};

function getAwareness(doc: unknown): DocumentWithAwareness['awareness'] | null {
  const awareness = (doc as DocumentWithAwareness | undefined)?.awareness;
  return awareness ?? null;
}
