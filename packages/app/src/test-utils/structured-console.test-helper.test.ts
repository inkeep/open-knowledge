import { expect, test } from 'vitest';
import { structuredConsoleLines } from './structured-console.test-helper';

function calls(...made: unknown[][]) {
  return { mock: { calls: made } };
}

test('decodes each structured line the way the console capture does and skips other calls', () => {
  expect(
    structuredConsoleLines(
      calls(
        ['[shell] plain text', { status: 503 }],
        [' {"event":"shell-read-failed","read":"workspaces","level":"warn"}'],
      ),
    ),
  ).toEqual([{ event: 'shell-read-failed', read: 'workspaces' }]);
});

test('fails a structured line that carries another argument beside it', () => {
  expect(() =>
    structuredConsoleLines(calls(['{"event":"shell-read-failed"}', new Error('raw')])),
  ).toThrow("A structured console line must be the call's only argument");
});
