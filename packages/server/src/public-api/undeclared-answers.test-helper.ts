import { afterAll, afterEach, expect } from 'vitest';
import { onUndeclaredAnswer, type UndeclaredAnswer } from './undeclared-answers.ts';

let seen: UndeclaredAnswer[] = [];

export function acceptUndeclaredAnswers(): readonly UndeclaredAnswer[] {
  const accepted = seen;
  seen = [];
  return accepted;
}

const stop = onUndeclaredAnswer((swap) => {
  seen.push(swap);
});

afterEach(() => {
  const found = acceptUndeclaredAnswers();
  expect(
    found,
    'An operation answered in place of an error code it does not declare: declare the code, or stop the handler from sending it.',
  ).toEqual([]);
});

afterAll(() => {
  stop();
});
