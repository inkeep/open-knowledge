import { resolveInternalHrefPath } from '@inkeep/openknowledge-core';
import { describe, expect, test } from 'vitest';
import { fixLinkTargets } from './link-targets.ts';

const ID = '0123456789abcdef0123456789abcdef';

describe('fixLinkTargets', () => {
  test('keeps an encoded internal link encoded', () => {
    const input = `See [Planting](Garden%20Plan%20${ID}.md) now.`;
    expect(fixLinkTargets(input)).toBe(input);
  });

  test.each([
    ['#', 'Q%23%20Notes', 'Q# Notes'],
    ['?', 'Why%3F', 'Why?'],
    ['%', '100%25%20Done', '100% Done'],
  ])('a page name containing %s still resolves to that page', (_char, encoded, name) => {
    const target = `${encoded}%20${ID}.md`;
    expect(fixLinkTargets(`[x](${target})`)).toBe(`[x](${target})`);
    expect(resolveInternalHrefPath(target, 'Home.md')).toEqual({
      documentPath: `${name} ${ID}.md`,
      anchor: null,
    });
  });

  test('is idempotent on a name containing a percent escape', () => {
    const input = `[x](100%2525%20Done%20${ID}.md)`;
    const once = fixLinkTargets(input);
    expect(once).toBe(input);
    expect(fixLinkTargets(once)).toBe(once);
  });

  test('angle-wraps a target that has literal spaces so it renders', () => {
    const input = '[Plant List](Garden Club/Plant List 12345.md)';
    expect(fixLinkTargets(input)).toBe('[Plant List](<Garden Club/Plant List 12345.md>)');
  });

  test('wraps a spaced target that contains literal parentheses (paren-depth aware)', () => {
    const input = '[Notes](Garden Club/Planting Notes (Spring)%20abcd.md)';
    expect(fixLinkTargets(input)).toBe('[Notes](<Garden Club/Planting Notes (Spring)%20abcd.md>)');
  });

  test('leaves a space-free target unwrapped', () => {
    expect(fixLinkTargets('[x](simple.md)')).toBe('[x](simple.md)');
  });

  test('leaves image targets encoded', () => {
    const input = '![shot](../../attachments/abc/Screenshot%202026.png)';
    expect(fixLinkTargets(input)).toBe(input);
  });

  test('leaves external URLs untouched', () => {
    const input = '[api](https://api.example.com/run now)';
    expect(fixLinkTargets(input)).toBe(input);
  });

  test('leaves bare anchors untouched', () => {
    expect(fixLinkTargets('[top](#some heading)')).toBe('[top](#some heading)');
  });

  test('does not touch links inside inline code', () => {
    const input = 'Use `[x](Foo Bar.md)` literally.';
    expect(fixLinkTargets(input)).toBe(input);
  });

  test('does not touch links inside fenced code blocks', () => {
    const input = ['```md', '[x](Foo Bar.md)', '```', '[y](Baz Qux.md)'].join('\n');
    const expected = ['```md', '[x](Foo Bar.md)', '```', '[y](<Baz Qux.md>)'].join('\n');
    expect(fixLinkTargets(input)).toBe(expected);
  });

  test('does not mis-toggle fence state on a mismatched fence character', () => {
    const input = ['```', '[x](Foo Bar.md)', '~~~', '[y](Baz Qux.md)', '```', '[z](Q R.md)'].join(
      '\n',
    );
    const out = fixLinkTargets(input);
    expect(out).toContain('[x](Foo Bar.md)');
    expect(out).toContain('[y](Baz Qux.md)');
    expect(out).toContain('[z](<Q R.md>)');
  });

  test('redirects an encoded _all.csv link target to the .md table page when enabled', () => {
    const input = `[Customers](DB/Customers%20${ID}_all.csv)`;
    expect(fixLinkTargets(input, { redirectCsv: true })).toBe(
      `[Customers](DB/Customers%20${ID}.md)`,
    );
  });

  test('redirects an angle-wrapped _all.csv link target when enabled', () => {
    const input = '[Customers](<DB/Customers 12345_all.csv>)';
    expect(fixLinkTargets(input, { redirectCsv: true })).toBe(
      '[Customers](<DB/Customers 12345.md>)',
    );
  });

  test('leaves _all.csv targets alone when redirect is disabled', () => {
    const input = '[Customers](<DB/Customers 12345_all.csv>)';
    expect(fixLinkTargets(input, { redirectCsv: false })).toBe(input);
  });
});

test('keeps destination offsets relative to the original document with a BOM', () => {
  const text = '\uFEFF[x](DB_all.csv)\n\n[Untitled](DB_all.csv)';
  expect(fixLinkTargets(text, { resolve: () => ({ href: 'DB.md', title: 'Work' }) })).toBe(
    '\uFEFF[x](DB.md)\n\n[Work](DB.md)',
  );
});

test('a code tag in a quoted fence does not hide the next real link', () => {
  const example = '> ~~~html\n> <code>\n> ~~~';
  expect(fixLinkTargets(`${example}\n\n[x](DB_all.csv)`, { redirectCsv: true })).toBe(
    `${example}\n\n[x](DB.md)`,
  );
});

test('preserves escaped angle brackets in a fragment when changing the destination', () => {
  const text = '[x](<DB_all.csv#a\\>b>)';
  expect(fixLinkTargets(text, { redirectCsv: true })).toBe('[x](<DB.md#a\\>b>)');
});
