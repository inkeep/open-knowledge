import { lstatSync, rmSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { atomicTempPath } from '@inkeep/openknowledge-core/server';
import { publishFile } from '@inkeep/openknowledge-native-config';
import type { SafetyPermit } from './binding-safety/safety-model.ts';
import { type FileId, fileIdOf } from './file-id.ts';
import { getDaemonLogger } from './logger.ts';
import { type FileObservation, isMissingFile } from './publication.ts';
import type { StagingCopies } from './staging-copies.ts';

interface ObservedStage {
  readonly file: FileObservation;
  readonly ino: FileId;
}

function isOwnedStage(path: string, owned: FileObservation): boolean {
  try {
    const current = lstatSync(path, { bigint: true });
    return (
      current.isFile() &&
      `${current.dev}:${current.ino}` === owned.fileIdentity &&
      Number(current.size) === owned.size &&
      String(current.mtimeNs) === owned.mtimeNs &&
      String(current.ctimeNs) === owned.ctimeNs
    );
  } catch (error) {
    if (isMissingFile(error)) return false;
    throw error;
  }
}

export async function retainLocalText(
  target: string,
  content: Uint8Array,
  permit: SafetyPermit,
  onStaged: (file: FileObservation) => void,
  staging: Pick<StagingCopies, 'begin' | 'created' | 'end'>,
  mode?: number | null,
): Promise<void> {
  const temporary = atomicTempPath(target);
  const log = getDaemonLogger('retain-local-text');
  let owned: FileObservation | undefined;
  let outcome: { readonly error: unknown } | undefined;
  let created = false;
  staging.begin(temporary);
  try {
    const handle = await permit.cross(() => open(temporary, 'wx', 0o600));
    created = true;
    const observe = async (): Promise<ObservedStage> => {
      const info = await handle.stat({ bigint: true });
      return {
        file: {
          fileIdentity: `${info.dev}:${info.ino}`,
          size: Number(info.size),
          mtimeNs: String(info.mtimeNs),
          ctimeNs: String(info.ctimeNs),
        },
        ino: fileIdOf(info),
      };
    };
    try {
      const first = await observe();
      owned = first.file;
      staging.created(temporary, first.ino);
      await permit.cross(() => handle.writeFile(content));
      if (mode !== undefined && mode !== null) await permit.cross(() => handle.chmod(mode));
      await permit.cross(() => handle.sync());
      owned = (await observe()).file;
    } catch (error) {
      outcome = { error };
      let recovered: ObservedStage | undefined;
      try {
        recovered = await observe();
        owned = recovered.file;
      } catch (statError) {
        owned = undefined;
        log.warn({ err: statError }, 'Could not inspect the failed retained staging file');
      }
      if (recovered !== undefined) {
        try {
          staging.created(temporary, recovered.ino);
        } catch (recordError) {
          log.warn(
            { err: recordError },
            'Could not record the recovered retained staging identity',
          );
        }
      }
    }
    try {
      await handle.close();
    } catch (error) {
      log.warn({ err: error }, 'Could not close the retained staging file');
      if (outcome === undefined) outcome = { error };
    }
    if (outcome !== undefined) throw outcome.error;
    if (owned === undefined) throw new Error('The retained staging identity is unavailable');
    onStaged(owned);
    const staged = owned;
    permit.cross(() => {
      if (!isOwnedStage(temporary, staged))
        throw new Error('The retained local copy changed before publication');
      publishFile(temporary, target, false);
    });
  } catch (error) {
    outcome = { error };
  }
  try {
    if (!created) staging.end(temporary);
    else if (owned !== undefined) {
      if (isOwnedStage(temporary, owned)) rmSync(temporary);
      staging.end(temporary);
    }
  } catch (error) {
    log.warn({ err: error }, 'Could not remove the retained staging file; recovery will retry');
    if (outcome === undefined) outcome = { error };
  }
  if (outcome !== undefined) throw outcome.error;
}
