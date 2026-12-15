import { readFileSync } from 'node:fs';
import type { LocalHostKind } from '@inkeep/openknowledge-core/server';
import { lockServesV1BrainFamilies } from '@inkeep/openknowledge-server/server-discovery';
import { z } from 'zod';
import { productionShellLockPath } from './production-shell-readiness.ts';

type Env = Readonly<Record<string, string | undefined>>;

type LockReading =
  | { readonly kind: 'served'; readonly host: LocalHostKind }
  | { readonly kind: 'unreadable'; readonly reason: string };

const lockCapabilitiesSchema = z.object({ capabilities: z.array(z.string()).optional() });

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function expectedLocalHost(env: Env): LocalHostKind | undefined {
  return env.OK_TEST_SINGLE_DOC_REL_PATH ? undefined : 'store-backed';
}

function readServedHost(lockPath: string): LockReading {
  let text: string;
  try {
    text = readFileSync(lockPath, 'utf8');
  } catch (error) {
    return { kind: 'unreadable', reason: `reading it failed: ${describe(error)}` };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return { kind: 'unreadable', reason: `it is not JSON: ${describe(error)}` };
  }
  const lock = lockCapabilitiesSchema.safeParse(raw);
  if (!lock.success)
    return { kind: 'unreadable', reason: 'it carries no readable capability list' };
  return {
    kind: 'served',
    host: lockServesV1BrainFamilies(lock.data) ? 'store-backed' : 'node-server',
  };
}

export function servedHostMismatch(env: Env, contentDir: string): string | undefined {
  const expected = expectedLocalHost(env);
  if (expected === undefined) return undefined;
  const lockPath = productionShellLockPath(env.OK_TEST_BRAIN_DIR || contentDir);
  const reading = readServedHost(lockPath);
  const asked = `this worker expected the ${expected} host`;
  if (reading.kind === 'unreadable')
    return `${asked}, but the server lock at ${lockPath} could not be read: ${reading.reason}`;
  if (reading.host === expected) return undefined;
  return `${asked}, but the server lock at ${lockPath} says the ${reading.host} host is serving.`;
}

export function assertServesExpectedHost(env: Env, contentDir: string): void {
  const mismatch = servedHostMismatch(env, contentDir);
  if (mismatch !== undefined) throw new Error(mismatch);
}
