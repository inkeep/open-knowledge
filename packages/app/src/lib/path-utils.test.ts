import { describe, expect, test } from 'vitest';
import { isolatePath } from './path-utils';

function matchingPdiIndex(text: string): number {
  let open = 0;
  const characters = [...text];
  for (const [index, character] of characters.entries()) {
    if (character === '\u2066' || character === '\u2067' || character === '\u2068') open += 1;
    else if (character === '\u2069') {
      open -= 1;
      if (open === 0) return index;
    }
  }
  return -1;
}

describe('isolatePath', () => {
  test.each([
    ['a plain folder', 'pictures/', '\u2066pictures/\u2069'],
    ['a stray PDI inside the name', 'pic\u2069tures/', '\u2066pictures/\u2069'],
    [
      'an isolate the name opens and never closes',
      'pic\u2067tures/',
      '\u2066pic\u2067tures/\u2069\u2069',
    ],
    ['an isolate the name opens and closes', 'a\u2068b\u2069c/', '\u2066a\u2068b\u2069c/\u2069'],
    ['an override inside the name', 'a\u202Eb/', '\u2066a\u202Eb/\u2069'],
    ['a joined emoji', '\u{1F469}\u200D\u{1F4BB}/', '\u2066\u{1F469}\u200D\u{1F4BB}/\u2069'],
  ])('wraps %s so the closing PDI matches its own opening isolate', (_case, path, isolated) => {
    const result = isolatePath(path);
    expect(result).toBe(isolated);
    expect(matchingPdiIndex(result)).toBe([...result].length - 1);
  });
});
