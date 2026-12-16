import { resolve } from 'node:path';
import { locateServedSkillPath } from '@inkeep/openknowledge-core';
import { parseSkillDir } from '@inkeep/openknowledge-core/skills-catalog';
import { getLogger } from '@inkeep/openknowledge-server';
import type { RecordedSkillCopy, SkillCopySync } from '@inkeep/openknowledge-server/brain-runtime';
import {
  forgetAllSkillCopyPlacements,
  forgetSkillCopyPlacements,
  recordedSkillCopies,
  recordSkillPlacement,
  resyncRecordedSkillCopies,
  scanGlobalInPlaceSkillsAsync,
  scanInPlaceSkills,
  skillPlacementPath,
} from '@inkeep/openknowledge-server/skill-placements';
import type { DocId } from '@inkeep/openknowledge-server/storage-runtime';

const PROJECTION_BUDGET_MS = 5000;
const RESYNC_DEBOUNCE_MS = 500;
const RESYNC_ATTEMPTS = 3;

interface FolderSkillCopyOptions {
  readonly brainDir: string;
  readonly contentDir: string;
  readonly settleProjection: (budgetMs: number) => Promise<boolean>;
}

interface SkillCopyResyncOptions {
  readonly skillsHome: string;
  readonly pathForId: (id: DocId) => string | undefined;
  readonly onAppended: (listener: (id: DocId) => void) => (() => void) | undefined;
  readonly onCatalogChange: (listener: () => void) => (() => void) | undefined;
  readonly catalogPaths: () => readonly string[];
  readonly onRefreshed: () => void;
  readonly conversion: {
    converted(): Promise<boolean>;
    convert(rows: readonly RecordedSkillCopy[], finish: () => Promise<void>): Promise<boolean>;
    markConverted(): Promise<void>;
  };
}

export interface FolderSkillCopies {
  readonly recorder: SkillCopySync;
  startResync(options: SkillCopyResyncOptions): void;
  close(): Promise<void>;
}

export function createFolderSkillCopies(options: FolderSkillCopyOptions): FolderSkillCopies {
  const log = getLogger('folder-skill-copies');
  let tail: Promise<unknown> = Promise.resolve();
  const run = <T>(work: () => Promise<T>): Promise<T> => {
    const next = tail.then(work);
    tail = next.catch(() => undefined);
    return next;
  };
  let retired = false;
  let flushResync = () => {};
  let resyncArmed = () => false;
  let stopResync = () => {};
  const settled = async () => {
    for (;;) {
      flushResync();
      const waited = tail;
      await waited;
      if (waited === tail && !resyncArmed()) return;
    }
  };
  const ledgerPath = (copyPath: string) =>
    skillPlacementPath(options.brainDir, options.contentDir, copyPath);

  const recorder: SkillCopySync = {
    record: (skillName, copyPaths) =>
      run(async () => {
        if (retired) return;
        if (!(await options.settleProjection(PROJECTION_BUDGET_MS))) {
          for (const copyPath of copyPaths)
            log.warn(
              { skillName, copyPath },
              'A skill copy was not recorded because its files had not reached the folder yet; the next resync adopts it',
            );
          return;
        }
        for (const copyPath of copyPaths) {
          const hash = parseSkillDir(resolve(options.contentDir, copyPath))?.contentHash;
          if (hash === undefined) {
            log.warn(
              { skillName, copyPath },
              'A skill copy was not recorded because no skill could be read at its path',
            );
            continue;
          }
          await recordSkillPlacement(options.brainDir, skillName, {
            path: ledgerPath(copyPath),
            mode: 'copy',
            hash,
          });
        }
      }),
    forget: (skillName, copyPaths) =>
      run(() => forgetSkillCopyPlacements(options.brainDir, skillName, copyPaths?.map(ledgerPath))),
    settled,
    close: settled,
  };

  const startResync = (resync: SkillCopyResyncOptions) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let closed = false;
    const report = (scope: 'project' | 'global') => (error: unknown) =>
      log.warn({ err: error, scope }, 'Recorded skill copies were not refreshed');
    const recordedAtStart = resync.conversion.converted().then((done) => {
      retired = done;
      return done ? [] : recordedSkillCopies(options.brainDir, options.contentDir);
    });
    let edits = 0;
    const resyncBrain = (attempt: number, edit: number) =>
      run(async () => {
        const rows = await recordedAtStart;
        if (closed || retired) return;
        if (!(await options.settleProjection(PROJECTION_BUDGET_MS))) {
          const superseded = edit !== edits;
          const retrying = !superseded && attempt < RESYNC_ATTEMPTS;
          log.warn(
            { attempt, retrying, superseded },
            'Recorded skill copies were not refreshed because the skill edit had not reached the folder yet',
          );
          if (retrying) arm(attempt + 1, edit);
          return;
        }
        const { refreshed, refused } = await resyncRecordedSkillCopies(
          options.brainDir,
          options.contentDir,
        );
        if (refreshed > 0) {
          log.info(
            { refreshed },
            'Recorded skill copies were refreshed from their canonical skill',
          );
          resync.onRefreshed();
          if (!(await options.settleProjection(PROJECTION_BUDGET_MS))) return;
        }
        if (refused > 0) return;
        await resync.conversion.convert(rows, async () => {
          await forgetAllSkillCopyPlacements(options.brainDir);
          await resync.conversion.markConverted();
          retired = true;
        });
      });
    let pending = { attempt: 1, edit: 0 };
    const fire = () => {
      timer = undefined;
      resyncBrain(pending.attempt, pending.edit).catch(report('project'));
    };
    const arm = (attempt: number, edit: number) => {
      if (closed) return;
      if (timer !== undefined) clearTimeout(timer);
      pending = { attempt, edit };
      timer = setTimeout(fire, RESYNC_DEBOUNCE_MS);
      timer.unref?.();
    };
    const schedule = () => {
      edits += 1;
      arm(1, edits);
    };
    const touchesSkill = (name: string | undefined) =>
      name !== undefined && locateServedSkillPath(name) !== null;
    const skillPaths = () => resync.catalogPaths().filter(touchesSkill).sort().join('\n');
    let signature = skillPaths();
    const stops = [
      resync.onAppended((id) => {
        if (touchesSkill(resync.pathForId(id))) schedule();
      }),
      resync.onCatalogChange(() => {
        const next = skillPaths();
        if (next === signature) return;
        signature = next;
        schedule();
      }),
    ];
    resyncArmed = () => timer !== undefined;
    flushResync = () => {
      if (timer === undefined) return;
      clearTimeout(timer);
      fire();
    };
    stopResync = () => {
      closed = true;
      for (const stop of stops) stop?.();
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    };
    const startupSkills = scanInPlaceSkills(options.contentDir);
    if (startupSkills.length > 0)
      run(async () => {
        await recordedAtStart;
        if (closed || retired) return;
        if (!(await options.settleProjection(PROJECTION_BUDGET_MS))) {
          log.warn(
            {},
            'Skill copies present at startup were not paired because the folder projection had not settled',
          );
          return;
        }
        const { refreshed } = await resyncRecordedSkillCopies(
          options.brainDir,
          options.contentDir,
          startupSkills,
        );
        if (refreshed > 0) {
          log.info({ refreshed }, 'Recorded skill copies were refreshed at startup');
          resync.onRefreshed();
        }
      }).catch(report('project'));
    schedule();
    run(async () => {
      const home = resync.skillsHome;
      const { refreshed } = await resyncRecordedSkillCopies(
        home,
        home,
        await scanGlobalInPlaceSkillsAsync(home),
        'global',
      );
      if (refreshed > 0)
        log.info({ refreshed }, 'Recorded global skill copies were refreshed at startup');
    }).catch(report('global'));
  };

  return {
    recorder,
    startResync,
    async close() {
      stopResync();
      await tail;
    },
  };
}
