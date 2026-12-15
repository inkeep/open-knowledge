import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { errnoCodeOf } from './fs-errno.ts';
import { tracedReadObservedSync } from './fs-traced.ts';
import { getLogger } from './logger.ts';
import { listSkillBundledFilePaths } from './skill-projection.ts';
import { readObservedText } from './store-compare.ts';

export interface MachineSkillSyncedTexts {
  baseFor(path: string): string | undefined;
  wrote(path: string, text: string): void;
  read(path: string, bytes: Uint8Array): void;
  wroteSkill(dir: string): void;
  forgetting(path: string): () => void;
  forgettingRewritten(dir: string): () => void;
}

const ABSENT_CODES = new Set(['ENOENT', 'ENOTDIR']);

function unlessAbsent<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch (error) {
    const code = errnoCodeOf(error);
    if (code !== undefined && ABSENT_CODES.has(code)) return undefined;
    throw error;
  }
}

const realPathOf = (path: string) => unlessAbsent(() => realpathSync(path));

const isSymbolicLink = (path: string) =>
  unlessAbsent(() => lstatSync(path).isSymbolicLink()) === true;

function nearestRealPathOf(path: string): string {
  const rest: string[] = [];
  let at = resolve(path);
  for (;;) {
    try {
      return join(realpathSync(at), ...rest);
    } catch {
      const parent = dirname(at);
      if (parent === at) return resolve(path);
      rest.unshift(basename(at));
      at = parent;
    }
  }
}

const isUnder = (key: string, real: string) => key === real || key.startsWith(`${real}${sep}`);

type DiskState =
  | { readonly kind: 'bytes'; readonly hash: string }
  | { readonly kind: 'absent' }
  | { readonly kind: 'unreadable'; readonly code: string | undefined };

function diskStateOf(path: string): DiskState {
  try {
    const hash = createHash('sha256').update(tracedReadObservedSync(path).bytes).digest('hex');
    return { kind: 'bytes', hash };
  } catch (error) {
    const code = errnoCodeOf(error);
    return code !== undefined && ABSENT_CODES.has(code)
      ? { kind: 'absent' }
      : { kind: 'unreadable', code };
  }
}

const sameDiskState = (a: DiskState, b: DiskState) =>
  a.kind === 'bytes' && b.kind === 'bytes' ? a.hash === b.hash : a.kind === b.kind;

export function createMachineSkillSyncedTexts(): MachineSkillSyncedTexts {
  const log = getLogger('machine-skill-synced-texts');
  const texts = new Map<string, string>();
  const forgetUnder = (real: string) => {
    for (const key of texts.keys()) {
      if (isUnder(key, real)) texts.delete(key);
    }
  };
  const unresolvable = (path: string, error: unknown): string => {
    log.warn(
      { path, code: errnoCodeOf(error) },
      'a global skill path could not be resolved, so the text recorded for it is forgotten',
    );
    return nearestRealPathOf(path);
  };
  const resolvedOrForget = (path: string): string | undefined => {
    try {
      return realPathOf(path);
    } catch (error) {
      forgetUnder(unresolvable(path, error));
      return undefined;
    }
  };
  const wrote = (path: string, text: string) => {
    const real = resolvedOrForget(path);
    if (real !== undefined) texts.set(real, text);
  };
  return {
    baseFor: (path) => {
      const real = realPathOf(path);
      return real === undefined ? undefined : texts.get(real);
    },
    wrote,
    read: (path, bytes) => {
      const real = resolvedOrForget(path);
      if (real === undefined || texts.has(real)) return;
      const text = Buffer.from(bytes).toString('utf8');
      if (Buffer.from(text, 'utf8').equals(bytes)) texts.set(real, text);
    },
    wroteSkill: (dir) => {
      const real = resolvedOrForget(dir);
      if (real === undefined) return;
      forgetUnder(real);
      for (const rel of ['SKILL.md', ...listSkillBundledFilePaths(real)]) {
        const read = readObservedText(join(real, rel));
        if (read.kind === 'read' && read.lossless) wrote(join(real, rel), read.text);
      }
    },
    forgetting: (path) => {
      let real: string | undefined;
      try {
        real = isSymbolicLink(path) ? undefined : realPathOf(path);
      } catch (error) {
        const nearest = unresolvable(path, error);
        return () => forgetUnder(nearest);
      }
      return () => {
        if (real !== undefined) forgetUnder(real);
      };
    },
    forgettingRewritten: (dir) => {
      let real: string | undefined;
      try {
        real = realPathOf(dir);
      } catch (error) {
        const nearest = unresolvable(dir, error);
        return () => forgetUnder(nearest);
      }
      if (real === undefined) return () => {};
      const root = real;
      const before = new Map<string, DiskState>();
      for (const key of texts.keys()) {
        if (isUnder(key, root)) before.set(key, diskStateOf(key));
      }
      return () => {
        for (const [key, was] of before) {
          const now = diskStateOf(key);
          const unreadable = [was, now].find((state) => state.kind === 'unreadable');
          if (unreadable?.kind === 'unreadable') {
            log.warn(
              { path: key, code: unreadable.code },
              'a global skill file could not be read around a reimport, so the text recorded for it is kept',
            );
          } else if (!sameDiskState(was, now)) {
            texts.delete(key);
          }
        }
      };
    },
  };
}
