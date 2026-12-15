import { expect, test } from 'vitest';
import { mdManager } from './md-manager.ts';
import { PARSER_OVERFLOW_NEST } from './parser-overflow-nest.test-helper.ts';

function parseQuoteNest(depth: number): void {
  try {
    mdManager.parse(`Intro\n\n${'> '.repeat(depth)}deep\n\nAnother\n`);
  } catch {}
}

test('a block under the overflow nest still fails to parse after deep quotes have warmed the parser', () => {
  for (let round = 0; round < 300; round++) parseQuoteNest(1200);

  expect(() => mdManager.parse(`Intro\n\n${PARSER_OVERFLOW_NEST}deep\n\nAnother\n`)).toThrow(
    RangeError,
  );
}, 120_000);
