import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { OPENKNOWLEDGE_DIR } from '@inkeep/openknowledge-core';
import { brainStateRoot } from '@inkeep/openknowledge-core/brain-discovery';
import { cloudStateDirectoryMode } from '@inkeep/openknowledge-core/constants/openknowledge-user-home';
import { tracedMkdirSync, tracedWriteFileSync } from './fs-traced.ts';

interface BaselinePair {
  readonly local: string;
  readonly upstream: string;
}

type BaselineFile = Record<string, BaselinePair>;

const REL_PATH = [OPENKNOWLEDGE_DIR, 'local', 'plugin-skill-baselines.json'] as const;

function fileOf(contentDir: string): string {
  return join(brainStateRoot(contentDir), ...REL_PATH);
}

function readBaselines(contentDir: string): BaselineFile {
  return readBaselinesOrNull(contentDir) ?? {};
}

function readBaselinesOrNull(contentDir: string): BaselineFile | null {
  try {
    const p = fileOf(contentDir);
    if (!existsSync(p)) return {};
    const parsed: unknown = JSON.parse(readFileSync(p, 'utf-8'));
    if (typeof parsed !== 'object' || parsed === null) return {};
    const out: BaselineFile = Object.create(null) as BaselineFile;
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (
        typeof v === 'object' &&
        v !== null &&
        typeof (v as BaselinePair).local === 'string' &&
        typeof (v as BaselinePair).upstream === 'string'
      )
        out[k] = { local: (v as BaselinePair).local, upstream: (v as BaselinePair).upstream };
    }
    return out;
  } catch {
    return null;
  }
}

export function decidePluginBaseline(
  stored: BaselinePair | undefined,
  localHash: string,
  upstreamHash: string,
): { modified: boolean; next: BaselinePair } {
  if (stored === undefined || stored.upstream !== upstreamHash)
    return { modified: false, next: { local: localHash, upstream: upstreamHash } };
  return { modified: localHash !== stored.local, next: stored };
}

const firstObserved = new Map<string, BaselinePair>();

export function openPluginBaselines(contentDir: string): {
  isModified: (
    scope: 'project' | 'global',
    name: string,
    localHash: string,
    upstreamHash: string,
  ) => boolean;
  flush: () => void;
} {
  const baselines = readBaselines(contentDir);
  const read = { ...baselines };
  const changed = new Set<string>();
  const observed = (key: string) => `${fileOf(contentDir)}\u0000${key}`;
  return {
    isModified(scope, name, localHash, upstreamHash) {
      const key = `${scope}:${name}`;
      const { modified, next } = decidePluginBaseline(baselines[key], localHash, upstreamHash);
      const prev = baselines[key];
      const seen = observed(key);
      if (prev === undefined) {
        if (!firstObserved.has(seen)) firstObserved.set(seen, next);
      } else {
        firstObserved.delete(seen);
      }
      if (prev === undefined || prev.local !== next.local || prev.upstream !== next.upstream) {
        baselines[key] = next;
        changed.add(key);
      }
      return modified;
    },
    flush() {
      if (changed.size === 0) return;
      const current = readBaselinesOrNull(contentDir);
      if (current === null) return;
      for (const key of changed) {
        const seen = observed(key);
        const next = baselines[key];
        const first = firstObserved.get(seen);
        firstObserved.delete(seen);
        if (next === undefined || !samePair(current[key], read[key])) continue;
        if (first !== undefined && !samePair(first, next)) continue;
        current[key] = next;
      }
      changed.clear();
      try {
        tracedMkdirSync(dirname(fileOf(contentDir)), {
          recursive: true,
          mode: cloudStateDirectoryMode(dirname(fileOf(contentDir))),
        });
        tracedWriteFileSync(fileOf(contentDir), `${JSON.stringify(current, null, 2)}\n`);
      } catch {}
    },
  };
}

function samePair(a: BaselinePair | undefined, b: BaselinePair | undefined): boolean {
  return a?.local === b?.local && a?.upstream === b?.upstream;
}
