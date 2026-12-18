import { Session } from 'node:inspector/promises';
import { expect, test } from 'vitest';
import { startWorkProfiler } from '../../../../../test-support/work-growth.vitest.test-helper.ts';

const measuredSources = new Set(
  ['./tools/exec.ts', './shared/paths.ts'].map((path) => new URL(path, import.meta.url).href),
);

const base = (count: number) =>
  Object.fromEntries(Array.from({ length: count }, (_, index) => [`page${index}.md`, 'e.1']));

test('refusing an over-long cwd takes no more work with more base entries', async () => {
  const measureWork = await startWorkProfiler(Session, (url) => measuredSources.has(url));
  const { registeredExec } = await import('./exec-tool.test-helper.ts');
  const exec = registeredExec();
  const refuse = (entries: number) =>
    exec.handler({ command: 'true', cwd: 'a/'.repeat(4096), base: base(entries) });

  const smallRun = await measureWork(() => refuse(2));
  const largeRun = await measureWork(() => refuse(4000));

  for (const { result } of [smallRun, largeRun]) {
    expect(result.structuredContent).toMatchObject({
      exitCode: 1,
      wrote: [],
      error: { code: 'invalid-arguments', message: expect.stringContaining('cwd') },
    });
  }
  expect(largeRun.work).toBeLessThanOrEqual(smallRun.work);
});
