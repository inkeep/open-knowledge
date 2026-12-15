import { expect, test } from 'vitest';
import { RefusalLog } from './refusals.ts';

const RLO = String.fromCodePoint(0x202e);
const SHOWN_RLO = `${String.fromCharCode(92)}u202e`;

test('a refused path with a bidi override shows escaped in the shell error, and is recorded exactly', () => {
  const log = new RefusalLog();

  const error = log.refuse('secret-path', 'open', `/project/.ssh/id${RLO}x`);

  expect(error.message).toBe(`EACCES: secret-path, open '/project/.ssh/id${SHOWN_RLO}x'`);
  expect(log.entries().map((entry) => entry.path)).toEqual([`/project/.ssh/id${RLO}x`]);
});
