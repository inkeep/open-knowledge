import { randomUUID } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { lstat as nodeLstat, unlink as nodeUnlink } from 'node:fs/promises';
import { relative } from 'node:path';
import {
  crossWith,
  type EffectGate,
  isSafetyRefusal,
  type SafetyPermit,
} from './binding-safety/safety-model.ts';
import type { CustodyStore, StagingCopy } from './custody-store.ts';
import { isErrno, isMissingEntry } from './errno.ts';
import { type FileId, fileIdOf } from './file-id.ts';
import {
  resolveWriteTargetWithinFolder,
  SymlinkCycleError,
  toPosix,
  WriteEscapeError,
} from './folder-escape.ts';
import type { DaemonLogger } from './logger.ts';
import { countStagingRecovered } from './telemetry.ts';

interface StagingCopiesFs {
  lstat(absPath: string): Promise<Pick<BigIntStats, 'isFile' | 'ino' | 'size'>>;
  unlink(absPath: string): Promise<void>;
}

interface StagingCopiesConfig {
  readonly custody: Pick<
    CustodyStore,
    'recordStagingCopy' | 'identifyStagingCopy' | 'stagingCopies' | 'dropStagingCopy'
  >;
  readonly workspaceId: string;
  readonly boundFolder: string;
  readonly logger: DaemonLogger;
  readonly fs?: StagingCopiesFs;
  readonly safety?: EffectGate;
}

type Recovery = 'removed' | 'kept' | 'absent' | 'unidentified';

const nodeFs: StagingCopiesFs = {
  lstat: (absPath) => nodeLstat(absPath, { bigint: true }),
  unlink: nodeUnlink,
};

export class StagingCopies {
  readonly #custody: StagingCopiesConfig['custody'];
  readonly #ws: string;
  readonly #boundFolder: string;
  readonly #log: DaemonLogger;
  readonly #fs: StagingCopiesFs;
  readonly #safety: EffectGate | undefined;
  readonly #runId = randomUUID();

  constructor(config: StagingCopiesConfig) {
    this.#custody = config.custody;
    this.#ws = config.workspaceId;
    this.#boundFolder = config.boundFolder;
    this.#log = config.logger;
    this.#fs = config.fs ?? nodeFs;
    this.#safety = config.safety;
  }

  begin(absPath: string): void {
    this.#custody.recordStagingCopy(this.#ws, {
      relPath: this.#relPath(absPath),
      runId: this.#runId,
      recordedMs: Date.now(),
    });
  }

  created(absPath: string, ino: FileId): void {
    this.#custody.identifyStagingCopy(this.#ws, this.#relPath(absPath), ino);
  }

  end(absPath: string): void {
    try {
      this.#custody.dropStagingCopy(this.#ws, this.#relPath(absPath));
    } catch (err) {
      this.#log.warn({ err }, 'the record of a staging copy that is gone could not be dropped');
    }
  }

  async recoverLeftBehind(): Promise<void> {
    const admission = this.#safety?.admit('staging-cleanup');
    if (admission?.kind === 'refused') {
      this.#log.info(
        { reason: admission.refusal.reason },
        'staging copies earlier runs left wait until folder sync resumes',
      );
      return;
    }
    const permit = admission?.permit;
    const tally = { removed: 0, kept: 0, failed: 0 };
    for (const copy of this.#custody.stagingCopies(this.#ws)) {
      if (copy.runId === this.#runId) continue;
      try {
        const recovery = await this.#recover(copy, permit);
        if (permit !== undefined && permit.recheck() !== null) break;
        if (recovery === 'unidentified') {
          this.#log.warn(
            { relPath: copy.relPath },
            'a staging copy with unknown identity was preserved; inspect its contents and manually remove it if no longer needed',
          );
          tally.kept += 1;
          continue;
        }
        this.#custody.dropStagingCopy(this.#ws, copy.relPath);
        if (recovery !== 'absent') tally[recovery] += 1;
      } catch (err) {
        if (isSafetyRefusal(err)) break;
        tally.failed += 1;
        this.#log.warn(
          { err, relPath: copy.relPath },
          'a staging copy an earlier run left could not be recovered',
        );
      }
    }
    countStagingRecovered('removed', tally.removed);
    countStagingRecovered('kept', tally.kept);
    countStagingRecovered('failed', tally.failed);
    if (tally.removed + tally.kept + tally.failed > 0) {
      this.#log.info(
        { event: 'staging.recovered', ...tally },
        'staging copies earlier runs left were recovered',
      );
    }
  }

  async #recover(copy: StagingCopy, permit: SafetyPermit | undefined): Promise<Recovery> {
    let absPath: string;
    try {
      absPath = resolveWriteTargetWithinFolder(copy.relPath, this.#boundFolder);
    } catch (err) {
      if (err instanceof WriteEscapeError || err instanceof SymlinkCycleError) return 'kept';
      if (isErrno(err, 'ENOTDIR')) return 'absent';
      throw err;
    }
    let stats: Pick<BigIntStats, 'isFile' | 'ino' | 'size'>;
    try {
      stats = await this.#fs.lstat(absPath);
    } catch (err) {
      if (isMissingEntry(err)) return 'absent';
      throw err;
    }
    if (!stats.isFile()) return 'kept';
    if (copy.ino === null) return 'unidentified';
    if (fileIdOf(stats) !== copy.ino) return 'kept';
    try {
      await crossWith(permit, () => this.#fs.unlink(absPath));
    } catch (err) {
      if (isErrno(err, 'ENOENT')) return 'absent';
      throw err;
    }
    return 'removed';
  }

  #relPath(absPath: string): string {
    return toPosix(relative(this.#boundFolder, absPath));
  }
}
