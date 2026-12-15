import { readSnakeCaseEnumValue } from '../public-api/response-enum.ts';
import { type AgentId, isAgentId, type SatisfierId } from './ids.ts';
import { PROBE_STRICTNESS_KEYS, type ProbeStrictness, type SurfaceState } from './vocabulary.ts';

export const ENV_TIERS = ['desktop', 'local_web', 'remote_web'] as const;
export type EnvTier = (typeof ENV_TIERS)[number];

export interface SatisfierProbe {
  readonly state: SurfaceState;
  readonly strictness?: readonly ProbeStrictness[];
  readonly sharedWith?: readonly AgentId[];
  readonly path?: string;
  readonly alsoLoads?: readonly string[];
}

export interface ProbeSnapshot {
  readonly env: EnvTier;
  readonly satisfiers: Readonly<Partial<Record<string, SatisfierProbe>>>;
}

export interface DetectionSnapshot {
  readonly detected: readonly AgentId[];
  readonly probed: boolean;
}

export interface HostSnapshot {
  readonly probes: ProbeSnapshot;
  readonly detection: DetectionSnapshot;
  readonly projectStore?: true;
}

export function emptyProbeSnapshot(env: EnvTier): ProbeSnapshot {
  return { env, satisfiers: {} };
}

export const EMPTY_PROBE_SNAPSHOT: ProbeSnapshot = emptyProbeSnapshot('desktop');

export const EMPTY_DETECTION_SNAPSHOT: DetectionSnapshot = { detected: [], probed: false };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function readSatisfierProbe(
  snapshot: ProbeSnapshot | null | undefined,
  id: SatisfierId | string,
): SatisfierProbe | undefined {
  if (!isRecord(snapshot)) return undefined;
  const { satisfiers } = snapshot as { satisfiers?: unknown };
  if (!isRecord(satisfiers)) return undefined;
  const entry = satisfiers[id];
  if (!isRecord(entry)) return undefined;
  const { state, strictness, sharedWith, alsoLoads } = entry as {
    state?: unknown;
    strictness?: unknown;
    sharedWith?: unknown;
    alsoLoads?: unknown;
  };
  if (typeof state !== 'string' || state.length === 0) return undefined;
  const keys = Array.isArray(strictness)
    ? strictness
        .map((key) => readSnakeCaseEnumValue(PROBE_STRICTNESS_KEYS, key))
        .filter((key): key is ProbeStrictness => key !== undefined)
    : undefined;
  const shared = Array.isArray(sharedWith)
    ? sharedWith.filter((id): id is AgentId => typeof id === 'string' && isAgentId(id))
    : undefined;
  const loaded = Array.isArray(alsoLoads)
    ? alsoLoads.filter((path): path is string => typeof path === 'string' && path.length > 0)
    : [];
  return {
    state,
    ...(keys === undefined ? {} : { strictness: keys }),
    ...(shared === undefined || shared.length === 0 ? {} : { sharedWith: shared }),
    ...(loaded.length === 0 ? {} : { alsoLoads: loaded }),
  };
}

export function isAgentDetected(
  snapshot: DetectionSnapshot | null | undefined,
  id: AgentId,
): boolean {
  if (!isRecord(snapshot)) return false;
  const { detected } = snapshot as { detected?: unknown };
  return Array.isArray(detected) && detected.includes(id);
}
