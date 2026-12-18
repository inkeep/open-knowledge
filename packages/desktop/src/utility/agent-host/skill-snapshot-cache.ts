import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isValidAgentSkillName } from '@inkeep/openknowledge-core';
import { atomicWriteFile } from '@inkeep/openknowledge-core/server';
import { type AgentBrain, isCloudAgentBrain } from '../../shared/agent-host.ts';
import {
  isSafeSkillFilePath,
  type MirroredSkill,
  type readBrainSkillBundles,
  type SkippedSkill,
} from './skill-mirror.ts';

type ReadSkills = typeof readBrainSkillBundles;
type SkillRef = Parameters<SkippedSkill>[0];

interface SkillSnapshot {
  readonly bundles: readonly MirroredSkill[];
  readonly skipped: readonly SkillRef[];
  readonly takenAt: number;
}

interface SnapshotLog {
  info(data: object, message: string): void;
  warn(data: object, message: string): void;
}

const SNAPSHOT_FILE = 'skill-snapshot.json';
const SNAPSHOT_VERSION = 1;
const REFRESH_TIMEOUT_MS = 60_000;
const HOST_CLOSED_BEFORE_FIRST_SNAPSHOT =
  'agent host closed before the first project skill snapshot was read';

type SnapshotRejection =
  | 'not-json'
  | 'not-an-object'
  | 'other-version'
  | 'malformed'
  | 'invalid-skill-name'
  | 'unsafe-file-path';

function parseSnapshot(text: string): SkillSnapshot | SnapshotRejection {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return 'not-json';
  }
  if (!parsed || typeof parsed !== 'object') return 'not-an-object';
  const { version, takenAt, skills, skipped } = parsed as Record<string, unknown>;
  if (version !== SNAPSHOT_VERSION) return 'other-version';
  if (typeof takenAt !== 'number' || !Array.isArray(skills) || !Array.isArray(skipped))
    return 'malformed';
  const bundles: MirroredSkill[] = [];
  for (const skill of skills) {
    if (!skill || typeof skill !== 'object') return 'malformed';
    const { name, description, files } = skill as Record<string, unknown>;
    if (typeof name !== 'string' || !isValidAgentSkillName(name)) return 'invalid-skill-name';
    if (typeof description !== 'string' || !files || typeof files !== 'object') return 'malformed';
    const entries = Object.entries(files as Record<string, unknown>);
    if (!entries.every(([path]) => isSafeSkillFilePath(path))) return 'unsafe-file-path';
    if (!entries.every(([, content]) => typeof content === 'string')) return 'malformed';
    bundles.push({ name, description, files: new Map(entries as [string, string][]) });
  }
  const refs = skipped.filter(
    (entry): entry is SkillRef =>
      !!entry &&
      typeof entry === 'object' &&
      typeof (entry as SkillRef).name === 'string' &&
      typeof (entry as SkillRef).path === 'string',
  );
  return { bundles, skipped: refs, takenAt };
}

function serializeSnapshot(snapshot: SkillSnapshot): string {
  return JSON.stringify({
    version: SNAPSHOT_VERSION,
    takenAt: snapshot.takenAt,
    skills: snapshot.bundles.map(({ name, description, files }) => ({
      name,
      description,
      files: Object.fromEntries(files),
    })),
    skipped: snapshot.skipped,
  });
}

export function reuseLastSkillSnapshot(
  read: ReadSkills,
  log: SnapshotLog,
  refreshTimeoutMs = REFRESH_TIMEOUT_MS,
): ReadSkills & {
  refreshing(brain: AgentBrain): Promise<void> | undefined;
  close(): Promise<void>;
} {
  const snapshots = new Map<string, SkillSnapshot>();
  const refreshes = new Map<string, Promise<void>>();
  const stopping = new AbortController();
  const bridges = new Set<Promise<void>>();
  const refreshFailures = new Map<string, unknown>();

  const remembered = async (brain: AgentBrain): Promise<SkillSnapshot | null> => {
    const held = snapshots.get(brain.key);
    if (held) return held;
    let text: string;
    try {
      text = await readFile(join(brain.stateDir, SNAPSHOT_FILE), 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT')
        log.warn(
          { event: 'brain-skill-snapshot-unreadable', brainKey: brain.key, err },
          'saved project skill snapshot could not be read',
        );
      return null;
    }
    const loaded = parseSnapshot(text);
    if (typeof loaded === 'string') {
      log.warn(
        { event: 'brain-skill-snapshot-rejected', brainKey: brain.key, reason: loaded },
        'saved project skill snapshot is not valid',
      );
      return null;
    }
    snapshots.set(brain.key, loaded);
    return loaded;
  };

  const remember = async (brain: AgentBrain, snapshot: SkillSnapshot): Promise<void> => {
    snapshots.set(brain.key, snapshot);
    try {
      await atomicWriteFile(join(brain.stateDir, SNAPSHOT_FILE), serializeSnapshot(snapshot));
    } catch (err) {
      log.warn(
        { event: 'brain-skill-snapshot-save-failed', brainKey: brain.key, err },
        'project skill snapshot could not be saved for the next start',
      );
    }
  };

  const readTracked = (brain: AgentBrain, signal: AbortSignal, onSkipped: SkippedSkill) =>
    read(brain, onSkipped, signal, log, (exited) => {
      bridges.add(exited);
      void exited.then(() => bridges.delete(exited));
    });

  const take = async (
    brain: AgentBrain,
    signal: AbortSignal,
    onSkipped: SkippedSkill,
  ): Promise<{ readonly snapshot: SkillSnapshot; readonly complete: boolean }> => {
    const skipped: SkillRef[] = [];
    const bundles = await readTracked(brain, signal, (skill, err) => {
      skipped.push({ name: skill.name, path: skill.path });
      onSkipped(skill, err);
    });
    const snapshot = { bundles, skipped, takenAt: Date.now() };
    if (signal.aborted) return { snapshot, complete: false };
    await remember(brain, snapshot);
    return { snapshot, complete: true };
  };

  const refresh = (brain: AgentBrain): void => {
    if (refreshes.has(brain.key) || stopping.signal.aborted) return;
    refreshFailures.delete(brain.key);
    const since = performance.now();
    const signal = AbortSignal.any([stopping.signal, AbortSignal.timeout(refreshTimeoutMs)]);
    const running = take(brain, signal, (skill, err) => {
      if (signal.aborted) return;
      log.warn(
        {
          event: 'brain-skill-snapshot-skill-skipped',
          skill: skill.name,
          err,
          brainKey: brain.key,
        },
        'project skill left out of the refreshed snapshot',
      );
    })
      .then(({ snapshot, complete }) => {
        if (!complete) throw signal.reason;
        log.info(
          {
            event: 'brain-skill-snapshot-refreshed',
            brainKey: brain.key,
            skills: snapshot.bundles.length,
            skipped: snapshot.skipped.length,
            msRefreshing: Math.round(performance.now() - since),
          },
          'project skill snapshot refreshed for the next thread',
        );
      })
      .catch((err: unknown) => {
        if (stopping.signal.aborted) return;
        refreshFailures.set(brain.key, err);
        log.warn(
          { event: 'brain-skill-snapshot-refresh-failed', brainKey: brain.key, err },
          'project skill snapshot refresh failed; threads keep the last snapshot',
        );
      })
      .finally(() => refreshes.delete(brain.key));
    refreshes.set(brain.key, running);
  };

  const reuse = (
    brain: AgentBrain,
    snapshot: SkillSnapshot,
    skipped: SkippedSkill,
  ): MirroredSkill[] => {
    for (const skill of snapshot.skipped)
      skipped(skill, new Error('left out of the last project skill snapshot'));
    log.info(
      {
        event: 'brain-skill-snapshot-reused',
        brainKey: brain.key,
        skills: snapshot.bundles.length,
        ageMs: Date.now() - snapshot.takenAt,
      },
      'thread started with the last project skill snapshot',
    );
    return [...snapshot.bundles];
  };

  const joinFirstSnapshot = async (
    brain: AgentBrain,
    first: Promise<void>,
    signal: AbortSignal,
    skipped: SkippedSkill,
  ): Promise<MirroredSkill[]> => {
    await Promise.race([first, untilAborted(signal)]);
    const landed = snapshots.get(brain.key);
    if (landed) return reuse(brain, landed, skipped);
    if (stopping.signal.aborted) throw new Error(HOST_CLOSED_BEFORE_FIRST_SNAPSHOT);
    if (refreshes.get(brain.key) === first)
      throw new Error('project skills are still being read for the first snapshot');
    throw new Error('the first project skill snapshot could not be read', {
      cause: refreshFailures.get(brain.key),
    });
  };

  const reader = async (
    brain: AgentBrain,
    skipped: SkippedSkill,
    signal: AbortSignal,
  ): Promise<MirroredSkill[]> => {
    const bounded = AbortSignal.any([signal, stopping.signal]);
    if (!isCloudAgentBrain(brain)) return readTracked(brain, bounded, skipped);
    const last = await remembered(brain);
    if (last !== null) {
      const bundles = reuse(brain, last, skipped);
      refresh(brain);
      return bundles;
    }
    const first = refreshes.get(brain.key);
    if (first) return joinFirstSnapshot(brain, first, bounded, skipped);
    if (stopping.signal.aborted) throw new Error(HOST_CLOSED_BEFORE_FIRST_SNAPSHOT);
    try {
      return [...(await take(brain, bounded, skipped)).snapshot.bundles];
    } finally {
      if (bounded.aborted) refresh(brain);
    }
  };

  return Object.assign(reader, {
    refreshing: (brain: AgentBrain) => refreshes.get(brain.key),
    async close() {
      stopping.abort();
      await Promise.allSettled(refreshes.values());
      await Promise.allSettled(bridges);
    },
  });
}

function untilAborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', () => resolve(), { once: true });
  });
}
