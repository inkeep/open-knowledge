import { Session } from 'node:inspector/promises';
import { expect, test } from 'vitest';
import { startWorkProfiler } from '../../../../test-support/work-growth.vitest.test-helper.ts';
import { type ClassifiedArg, classifyArgs } from './parse-command.ts';

const parseCommandSource = new URL('./parse-command.ts', import.meta.url).href;

const shapes: readonly {
  label: string;
  command: string;
  argument: (length: number) => string;
  classified: (argument: string) => ClassifiedArg;
}[] = [
  {
    label: 'a value flag with its value attached',
    command: 'grep',
    argument: (length) => `-m${'9'.repeat(length)}`,
    classified: (argument) => ({
      index: 1,
      value: argument.slice(2),
      role: 'attached-value',
      flag: '-m',
    }),
  },
  {
    label: 'a dash word no value flag starts',
    command: 'grep',
    argument: (length) => `-${'x'.repeat(length)}`,
    classified: (argument) => ({ index: 1, value: argument, role: 'flag' }),
  },
  {
    label: 'a dash word for a command without value flags',
    command: 'true',
    argument: (length) => `-${'x'.repeat(length)}`,
    classified: (argument) => ({ index: 1, value: argument, role: 'flag' }),
  },
];

test('a longer dash argument costs no more flag lookups than a shorter one', async () => {
  const measureWork = await startWorkProfiler(Session, (url) => url === parseCommandSource);
  for (const { label, command, argument, classified } of shapes) {
    const short = argument(256);
    const long = argument(1024);
    const shortRead = await measureWork(() =>
      classifyArgs({ command, args: [command, short, '-e', 'p', 'a.md'] }),
    );
    const longRead = await measureWork(() =>
      classifyArgs({ command, args: [command, long, '-e', 'p', 'a.md'] }),
    );
    expect.soft(shortRead.result[1], label).toEqual(classified(short));
    expect.soft(longRead.result[1], label).toEqual(classified(long));
    expect(longRead.ran, label).toContain('attachedValueOf');
    expect.soft(longRead.work, label).toBe(shortRead.work);
  }
});
