import type { WriterActor } from '../identity/resolve-actor.ts';

export const AGENT_FILE_CLAIM_GRACE_MS = 3_000;

export interface AgentFileCredit {
  readonly principal: string;
  readonly session: string;
  readonly writer: WriterActor;
}

interface AgentFileClaim {
  readonly credit: AgentFileCredit;
  readonly toolCallId: string;
  until: number;
}

export class AgentFileClaims {
  readonly #claims = new Map<string, AgentFileClaim>();

  claim(relPath: string, toolCallId: string, credit: AgentFileCredit): void {
    this.#claims.set(relPath, { credit, toolCallId, until: Number.POSITIVE_INFINITY });
  }

  release(session: string, toolCallId: string): void {
    const now = Date.now();
    for (const [relPath, claim] of this.#claims) {
      if (claim.until < now) this.#claims.delete(relPath);
      else if (claim.credit.session === session && claim.toolCallId === toolCallId)
        claim.until = Math.min(claim.until, now + AGENT_FILE_CLAIM_GRACE_MS);
    }
  }

  creditFor(relPath: string): AgentFileCredit | undefined {
    const claim = this.#claims.get(relPath);
    if (claim === undefined) return undefined;
    if (claim.until >= Date.now()) return claim.credit;
    this.#claims.delete(relPath);
    return undefined;
  }
}
