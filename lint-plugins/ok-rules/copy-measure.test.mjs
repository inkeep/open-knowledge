import { describe, expect, test } from 'vitest';
import { measureMessage } from './copy-measure.mjs';

describe('measureMessage', () => {
  test.each([
    ['Lowercase letters, numbers and hyphens', 5],
    ['  spaced   out\nacross\tlines  ', 4],
    ['Wait — really?', 2],
    ['3 projects left', 3],
    ['Café für alle', 3],
    ['', 0],
    ['— … !', 0],
  ])('counts the words of %j as %i', (text, words) => {
    expect(measureMessage(text).words).toBe(words);
  });

  test('a simple placeholder is one word, wherever it sits', () => {
    expect(measureMessage('Invite {name} to {0}').words).toBe(4);
    expect(measureMessage("{name}'s plan").words).toBe(2);
    expect(measureMessage('Up to {maximum, number} characters').words).toBe(4);
  });

  test('a plural block measures its other branch, with # as one word', () => {
    const text = 'You have {count, plural, one {# project} other {# projects left in the plan}}';
    expect(measureMessage(text).words).toBe(2 + 6);
  });

  test('select and selectordinal blocks measure their other branch', () => {
    expect(measureMessage('{role, select, owner {Owner} other {A plain member}} here').words).toBe(
      4,
    );
    expect(
      measureMessage('{n, selectordinal, one {#st} two {#nd} other {#th place overall}}').words,
    ).toBe(3);
  });

  test('blocks nest, and the other branch is measured at every level', () => {
    const text =
      '{a, plural, one {one} other {{b, select, x {x} other {deep # text {name} here}} tail}}';
    expect(measureMessage(text).words).toBe(6);
  });

  test('# outside a plural branch is literal text', () => {
    expect(measureMessage('Tag # here').words).toBe(2);
  });

  test('Lingui tags are dropped and their inner text kept', () => {
    expect(measureMessage('Read <0>the docs</0> first<1/>').words).toBe(4);
    expect(measureMessage('<0>Learn more</0>.').endsWithPeriod).toBe(true);
  });

  test.each([
    ['One sentence.', 1],
    ['One. Two! Three? Four… Five', 5],
    ['A fragment without a terminator', 1],
    ['Use a tag, e.g. draft. Then publish.', 2],
    ['Pages, files, etc. are counted. Assets too.', 2],
    ['Light vs. dark. Pick one.', 2],
    ['I.E. this. Then that.', 2],
    ['Version 1.2 ships. Now.', 2],
    ['Wait... what? Yes.', 3],
    ['', 0],
    ['   ', 0],
  ])('counts the sentences of %j as %i', (text, sentences) => {
    expect(measureMessage(text).sentences).toBe(sentences);
  });

  test.each([
    ['Ends with a period.', true],
    ['  Trailing space after the period.  ', true],
    ['No period', false],
    ['An ellipsis...', false],
    ['A question?', false],
    ['Shown in {name}.', true],
    ['{n, plural, other {# items.}}', true],
  ])('reads %j as ending with a single period: %s', (text, endsWithPeriod) => {
    expect(measureMessage(text).endsWithPeriod).toBe(endsWithPeriod);
  });

  test('an unclosed brace is kept as literal text rather than swallowing the rest', () => {
    expect(measureMessage('Broken {name and more words').words).toBe(5);
  });
});
