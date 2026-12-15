import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, test } from 'vitest';
import { BaseSequencer, createVitest, type TestSpecification } from 'vitest/node';
import { durationSequence } from './duration-sequencer';
import { UNIT_TEST_DURATIONS_SCHEMA } from './unit-test-durations.mjs';

const roots: string[] = [];

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop() as string, { recursive: true, force: true });
});

const RECORDED: Record<string, number> = {
  'src/huge.test.ts': 300,
  'src/large.test.ts': 120,
  'src/medium-a.test.ts': 40,
  'src/medium-b.test.ts': 35,
  'src/small-a.test.ts': 4,
  'src/small-b.test.ts': 3,
  'src/small-c.test.ts': 2,
  'src/small-d.test.ts': 1,
  'src/removed-since.test.ts': 20,
};
const UNRECORDED = 'src/added-since.test.ts';
const FILES = [...Object.keys(RECORDED).filter((path) => !path.includes('removed')), UNRECORDED];

function fixturePackage(): string {
  const root = mkdtempSync(join(tmpdir(), 'ok-duration-sequencer-'));
  roots.push(root);
  for (const file of FILES) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), "import { test } from 'vitest';\ntest('runs', () => {});\n");
  }
  writeFileSync(
    join(root, 'test-durations.json'),
    JSON.stringify({ schema: UNIT_TEST_DURATIONS_SCHEMA, runs: [1], files: RECORDED }),
  );
  return root;
}

const pathOf = (root: string, spec: TestSpecification) =>
  relative(realpathSync(root), realpathSync(spec.moduleId)).split(sep).join('/');

function packageVitest(root: string, shard?: string) {
  return createVitest({
    root,
    config: false,
    watch: false,
    include: ['src/**/*.test.ts'],
    ...(shard === undefined ? {} : { shard }),
    sequence: durationSequence(pathToFileURL(`${root}${sep}`)),
  });
}

async function slice(root: string, shard: string): Promise<string[]> {
  const vitest = await packageVitest(root, shard);
  try {
    const Sequencer = vitest.config.sequence.sequencer;
    const sequencer = new Sequencer(vitest);
    const specs = await vitest.getRelevantTestSpecifications();
    expect(specs.map((spec) => pathOf(root, spec)).toSorted()).toEqual(FILES.toSorted());
    const mine = await sequencer.shard(specs);
    const sorted = await sequencer.sort(mine);
    return sorted.map((spec) => pathOf(root, spec));
  } finally {
    await vitest.close();
  }
}

describe("a package's --shard slices follow its recorded test durations", () => {
  test('every test file runs in exactly one of the slices, the unrecorded one included', async () => {
    const root = fixturePackage();
    const slices = [];
    for (let index = 1; index <= 3; index += 1) slices.push(await slice(root, `${index}/3`));
    expect(slices.flat().toSorted()).toEqual(FILES.toSorted());
    expect(new Set(slices.flat()).size).toBe(FILES.length);
    expect(slices.flat()).toContain(UNRECORDED);
  });

  test('a slice is cut by recorded time, not by file count, and runs its heaviest file first', async () => {
    const root = fixturePackage();
    const slices = [await slice(root, '1/2'), await slice(root, '2/2')];
    expect(slices[0]).toEqual(['src/huge.test.ts']);
    expect(slices[1]).toEqual([
      'src/large.test.ts',
      'src/medium-a.test.ts',
      'src/medium-b.test.ts',
      UNRECORDED,
      'src/small-a.test.ts',
      'src/small-b.test.ts',
      'src/small-c.test.ts',
      'src/small-d.test.ts',
    ]);
  });

  test('a run without a shard keeps the order Vitest gives it', async () => {
    const root = fixturePackage();
    const vitest = await packageVitest(root);
    try {
      const specs = await vitest.getRelevantTestSpecifications();
      const vitestOrder = (await new BaseSequencer(vitest).sort(specs)).map((spec) =>
        pathOf(root, spec),
      );
      const longestRecordedFirst = [
        'src/huge.test.ts',
        'src/large.test.ts',
        'src/medium-a.test.ts',
        'src/medium-b.test.ts',
        UNRECORDED,
        'src/small-a.test.ts',
        'src/small-b.test.ts',
        'src/small-c.test.ts',
        'src/small-d.test.ts',
      ];
      expect(vitestOrder).not.toEqual(longestRecordedFirst);
      const sequencer = new vitest.config.sequence.sequencer(vitest);
      expect((await sequencer.sort(specs)).map((spec) => pathOf(root, spec))).toEqual(vitestOrder);
    } finally {
      await vitest.close();
    }
  });

  test('the record is read when a slice is cut, not when the config loads', async () => {
    const root = fixturePackage();
    writeFileSync(join(root, 'test-durations.json'), '{ not json');
    expect(durationSequence(pathToFileURL(`${root}${sep}`)).sequencer).toBeTypeOf('function');
    await expect(slice(root, '1/2')).rejects.toThrow(/test-durations\.json is not JSON/);
  });
});
