import { Session } from 'node:inspector/promises';
import { expect, test } from 'vitest';
import { startWorkProfiler } from '../../../../test-support/work-growth.vitest.test-helper.ts';
import { memoryStore } from './crdt-fs.test-helper.ts';

const measuredSources = new Set(
  ['./brain-shell.ts', './named-operands.ts', './parse-command.ts'].map(
    (path) => new URL(path, import.meta.url).href,
  ),
);

const names = (count: number) => Array.from({ length: count }, (_, index) => `f${index}`).join(' ');

const shapes = [
  {
    label: 'many names under one deep folder',
    command: (count: number) => `cat img/x.png; cd ${'d/'.repeat(count)}; true ${names(count)}`,
  },
  {
    label: 'a folder that deepens between names',
    command: (count: number) => `cat img/x.png; ${'cd d; true d; '.repeat(count)}`,
  },
];

async function run(command: string) {
  const { runBrainCommand } = await import('./brain-shell.ts');
  return runBrainCommand({
    store: memoryStore({ 'a.md': 'foo here\n' }, [], {
      assets: { 'img/x.png': { byteLength: 10, contentType: 'image/png' } },
    }),
    command,
  });
}

test('naming the files a command read takes work in proportion to the command', async () => {
  const measureWork = await startWorkProfiler(Session, (url) => measuredSources.has(url));
  for (const { label, command } of shapes) {
    const small = command(64);
    const large = command(512);
    const smallRun = await measureWork(() => run(small));
    const largeRun = await measureWork(() => run(large));
    for (const { result } of [smallRun, largeRun]) {
      expect.soft(result.refusal, label).toBeUndefined();
      expect.soft(result.filesRead, label).toEqual([
        {
          path: 'img/x.png',
          type: 'image/png',
          size: 10,
          stored: { leaf: 'assets/img/x.png', ext: 'png' },
        },
      ]);
      expect
        .soft(result.stderr, label)
        .toContain('cat: img/x.png: binary file, not readable as text (see filesRead)\n');
    }
    expect(largeRun.work, label).toBeGreaterThan(smallRun.work);
    expect
      .soft(largeRun.work / smallRun.work, label)
      .toBeLessThanOrEqual((large.length / small.length) ** 1.5);
  }
});

test('explaining distinct file names grows subquadratically with the assets read', async () => {
  const measureWork = await startWorkProfiler(Session, (url) => measuredSources.has(url));
  const { runBrainCommand } = await import('./brain-shell.ts');
  async function measure(count: number) {
    const files = Array.from(
      { length: count },
      (_, index) => `f${String(index).padStart(3, '0')}.png`,
    );
    const assets = Object.fromEntries(
      files.map((name) => [`img/${name}`, { byteLength: 10, contentType: 'image/png' }]),
    );
    const store = memoryStore({}, [], { assets });
    const { result, work } = await measureWork(() =>
      runBrainCommand({ store, command: 'cd img && cat *.png' }),
    );
    expect(result.refusal).toBeUndefined();
    expect(result.assetReads).toHaveLength(count);
    expect(result.stderr).toBe(
      files.map((name) => `cat: ${name}: binary file, not readable as text\n`).join(''),
    );
    return work;
  }

  const small = await measure(64);
  const large = await measure(512);
  expect(large).toBeGreaterThan(small);
  expect(large / small, `${small} to ${large}`).toBeLessThanOrEqual(8 ** 1.5);
});
