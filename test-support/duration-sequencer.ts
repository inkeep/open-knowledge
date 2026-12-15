import { realpathSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BaseSequencer, type TestSequencerConstructor, type TestSpecification } from 'vitest/node';
import {
  durationCosts,
  partitionByDuration,
  readTestDurations,
  tenthsAsSeconds,
} from './unit-test-durations.mjs';

function recordedCosts(root: string) {
  const recorded = readTestDurations(root).seconds;
  return { recorded, ...durationCosts(recorded) };
}

function canonicalPath(path: string): string {
  return join(realpathSync(dirname(path)), basename(path));
}

export function durationSequence(
  packageRoot: URL,
  { companionShare = 0, sortByDuration = true } = {},
): { sequencer: TestSequencerConstructor } {
  const root = canonicalPath(fileURLToPath(packageRoot));
  let costs: ReturnType<typeof recordedCosts> | undefined;
  const loaded = () => (costs ??= recordedCosts(root));
  const pathOf = (spec: TestSpecification) =>
    relative(root, canonicalPath(spec.moduleId)).split(sep).join('/');

  class DurationSequencer extends BaseSequencer {
    override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
      const shard = this.ctx.config.shard;
      if (shard === undefined) return files;
      const { recorded, costOf, fallback } = loaded();
      const paths = [...new Set(files.map(pathOf))];
      const companionCost =
        companionShare &&
        Math.round(paths.reduce((sum, path) => sum + costOf(path), 0) * companionShare);
      const split = partitionByDuration(paths, costOf, shard.count, companionCost);
      const mine = new Set(split.cells[shard.index - 1]);
      const total = split.loads.reduce((sum, load) => sum + load, 0);
      const unrecorded = paths.filter((path) => !recorded.has(path)).length;
      this.ctx.logger.log(
        `test durations: slice ${shard.index}/${shard.count} runs ${mine.size} of ${paths.length} files, ${tenthsAsSeconds(split.loads[shard.index - 1])} of ${tenthsAsSeconds(total)} recorded seconds; ${unrecorded} unrecorded file(s) cost the median, ${tenthsAsSeconds(fallback)} s`,
      );
      return files.filter((spec) => mine.has(pathOf(spec)));
    }

    override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
      const ordered = await super.sort(files);
      if (!sortByDuration || this.ctx.config.shard === undefined) return ordered;
      const { costOf } = loaded();
      const projects = [...new Set(ordered.map((spec) => spec.project))];
      return ordered.toSorted(
        (a, b) =>
          projects.indexOf(a.project) - projects.indexOf(b.project) ||
          costOf(pathOf(b)) - costOf(pathOf(a)),
      );
    }
  }

  return { sequencer: DurationSequencer };
}
