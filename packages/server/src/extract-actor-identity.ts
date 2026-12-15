import { parseAgentBodyFields, resolveAgentType } from './agent-id.ts';
import { type NormalizedSummary, normalizeSummary } from './agent-write-summary.ts';
import type { LocalPrincipal } from './principal.ts';

interface ActorMetadata {
  principalId?: string;
  agentType?: string;
  clientName?: string;
  clientVersion?: string;
  label?: string;
}

export type ActorIdentity =
  | {
      kind: 'agent';
      writerId: string;
      displayName: string;
      colorSeed: string;
      clientName: string | undefined;
      clientVersion: string | undefined;
      label: string | undefined;
      actor: ActorMetadata;
      summary: NormalizedSummary;
    }
  | {
      kind: 'principal';
      writerId: string;
      displayName: string;
      colorSeed: string;
      actor: ActorMetadata;
      summary: NormalizedSummary;
    }
  | {
      kind: 'anonymous';
      summary: NormalizedSummary;
    }
  | { kind: 'invalid-summary' };

export function extractActorIdentity(
  body: Record<string, unknown>,
  getPrincipal: (() => LocalPrincipal | null) | undefined,
): ActorIdentity {
  const summary = normalizeSummary(body.summary);
  if (summary.kind === 'invalid') {
    return { kind: 'invalid-summary' };
  }

  const fields = parseAgentBodyFields(body);
  const principal = getPrincipal?.() ?? null;

  if (fields.rawAgentId !== undefined && fields.suppliedWriterId !== undefined) {
    return {
      kind: 'agent',
      writerId: fields.suppliedWriterId,
      displayName: fields.displayName,
      colorSeed: fields.colorSeed ?? fields.rawAgentId,
      clientName: fields.clientName,
      clientVersion: fields.clientVersion,
      label: fields.label,
      actor: {
        principalId: principal?.id,
        agentType: resolveAgentType(fields.clientName),
        clientName: fields.clientName,
        clientVersion: fields.clientVersion,
        label: fields.label,
      },
      summary,
    };
  }

  if (principal) {
    return {
      kind: 'principal',
      writerId: principal.id,
      displayName: principal.displayName,
      colorSeed: principal.id,
      actor: { principalId: principal.id },
      summary,
    };
  }

  return { kind: 'anonymous', summary };
}
