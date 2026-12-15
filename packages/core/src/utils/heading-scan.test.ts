import { describe, expect, test } from 'vitest';
import { extractHeadings, resolveHeadingMentions, scanHeadingLine } from './heading-scan.ts';

describe('resolveHeadingMentions', () => {
  const names = new Map([
    ['usr_7km2xp9qa4ls', 'Alex'],
    ['usr_123456789abc', 'Grace'],
  ]);
  const resolveName = (id: string) => names.get(id) ?? 'Unknown';

  test('resolves multiple people without changing the surrounding Markdown', () => {
    expect(
      resolveHeadingMentions('**<@usr_7km2xp9qa4ls>** and <@usr_123456789abc>', resolveName),
    ).toBe('**Alex** and Grace');
  });

  test('keeps escaped, inline-code, and invalid tokens literal', () => {
    const text = '\\<@usr_7km2xp9qa4ls> `<@usr_7km2xp9qa4ls>` <@bad> <@usr_7km2xp9qa4ls>';
    expect(resolveHeadingMentions(text, resolveName)).toBe(
      '\\<@usr_7km2xp9qa4ls> `<@usr_7km2xp9qa4ls>` <@bad> Alex',
    );
  });

  test('does not resolve tokens in link destinations', () => {
    expect(
      resolveHeadingMentions('[person](https://example.com/<@usr_7km2xp9qa4ls>)', resolveName),
    ).toBe('[person](https://example.com/<@usr_7km2xp9qa4ls>)');
  });

  test('uses the resolver fallback for a person missing from the directory', () => {
    expect(resolveHeadingMentions('Owner <@usr_unknown12345>', resolveName)).toBe('Owner Unknown');
  });
});

function counts(): Map<string, number> {
  return new Map();
}

describe('scanHeadingLine', () => {
  test('reports level, trimmed text, and slug for an accepted line', () => {
    expect(scanHeadingLine('## Section 8.9', counts())).toEqual({
      level: 2,
      text: 'Section 8.9',
      slug: 'section-8-9',
    });
  });

  test('accepts every ATX level from 1 to 6', () => {
    const levels = ['# One', '## Two', '### Three', '#### Four', '##### Five', '###### Six'].map(
      (line) => scanHeadingLine(line, counts())?.level,
    );

    expect(levels).toEqual([1, 2, 3, 4, 5, 6]);
  });

  test('rejects a seventh hash', () => {
    expect(scanHeadingLine('####### Seven', counts())).toBeNull();
  });

  test('trims padding around the heading text', () => {
    expect(scanHeadingLine('##   Padded heading   ', counts())).toEqual({
      level: 2,
      text: 'Padded heading',
      slug: 'padded-heading',
    });
  });

  test('accepts a tab between the hashes and the text', () => {
    expect(scanHeadingLine('#\tTabbed', counts())?.slug).toBe('tabbed');
  });

  test('tolerates a trailing carriage return', () => {
    expect(scanHeadingLine('# Intro\r', counts())).toEqual({
      level: 1,
      text: 'Intro',
      slug: 'intro',
    });
  });

  test('rejects hashes with no separating whitespace', () => {
    expect(scanHeadingLine('#NoSpace', counts())).toBeNull();
  });

  test('rejects an indented hash line', () => {
    expect(scanHeadingLine('  # Indented', counts())).toBeNull();
  });

  test('rejects hashes followed by no text', () => {
    expect(scanHeadingLine('### ', counts())).toBeNull();
    expect(scanHeadingLine('###   ', counts())).toBeNull();
    expect(scanHeadingLine('#', counts())).toBeNull();
  });

  test('rejects a heading whose text slugs to nothing', () => {
    expect(scanHeadingLine('## ---', counts())).toBeNull();
    expect(scanHeadingLine('## ***', counts())).toBeNull();
    expect(scanHeadingLine('## 🎉', counts())).toBeNull();
  });

  test('rejects a line with no hashes at all', () => {
    expect(scanHeadingLine('Plain paragraph', counts())).toBeNull();
    expect(scanHeadingLine('', counts())).toBeNull();
  });

  test('disambiguates repeated slugs through the caller-supplied counter map', () => {
    const shared = counts();

    expect(scanHeadingLine('# Intro', shared)?.slug).toBe('intro');
    expect(scanHeadingLine('## Intro', shared)?.slug).toBe('intro-1');
    expect(scanHeadingLine('### intro', shared)?.slug).toBe('intro-2');
  });

  test('a rejected line does not consume a slug count', () => {
    const shared = counts();

    expect(scanHeadingLine('## ---', shared)).toBeNull();
    expect(scanHeadingLine('#NotAHeading', shared)).toBeNull();
    expect(scanHeadingLine('# Intro', shared)?.slug).toBe('intro');
  });

  test('slugs non-ASCII text without transliterating it away', () => {
    expect(scanHeadingLine('## 東京', counts())?.slug).toBe('東京');
    expect(scanHeadingLine('## Café', counts())?.slug).toBe('cafe');
  });
});

describe('extractHeadings', () => {
  test('deduplicates repeated heading slugs and strips frontmatter before scanning', () => {
    const content = [
      '---',
      'title: Duplicate Heading Test',
      '---',
      '',
      '# Notes',
      '',
      '## Notes',
      '',
      '## 東京',
      '',
      '## 東京',
    ].join('\n');

    expect(extractHeadings(content)).toEqual([
      { level: 1, text: 'Notes', slug: 'notes' },
      { level: 2, text: 'Notes', slug: 'notes-1' },
      { level: 2, text: '東京', slug: '東京' },
      { level: 2, text: '東京', slug: '東京-1' },
    ]);
  });

  test('ignores `#` comments inside fenced code blocks (parity with TipTap DOM output)', () => {
    const content = [
      '# Top',
      '',
      '## Section 8.9',
      '',
      '```yaml',
      '# electron-builder.yml',
      'appId: com.example',
      '```',
      '',
      '## Section 9 Risks',
      '',
      '## Section 10 Decision Log',
    ].join('\n');

    expect(extractHeadings(content)).toEqual([
      { level: 1, text: 'Top', slug: 'top' },
      { level: 2, text: 'Section 8.9', slug: 'section-8-9' },
      { level: 2, text: 'Section 9 Risks', slug: 'section-9-risks' },
      { level: 2, text: 'Section 10 Decision Log', slug: 'section-10-decision-log' },
    ]);
  });

  test('ignores `#` comments inside tilde-fenced code blocks too', () => {
    const content = ['# Top', '~~~bash', '# not a heading', '~~~', '## After'].join('\n');
    expect(extractHeadings(content)).toEqual([
      { level: 1, text: 'Top', slug: 'top' },
      { level: 2, text: 'After', slug: 'after' },
    ]);
  });

  test('an unclosed fence swallows the rest of the document', () => {
    const content = ['# Real', '```js', '# inside', '## still inside'].join('\n');
    expect(extractHeadings(content)).toEqual([{ level: 1, text: 'Real', slug: 'real' }]);
  });

  test('strips frontmatter whose opening fence carries a trailing space', () => {
    const content = [
      '--- ',
      'title: Fence hazard',
      '# yaml comment, not a heading',
      '---',
      '',
      '# Real Heading',
    ].join('\n');

    expect(extractHeadings(content)).toEqual([
      { level: 1, text: 'Real Heading', slug: 'real-heading' },
    ]);
  });

  test('strips frontmatter whose opening fence carries a trailing tab', () => {
    const content = [
      '---\t',
      'title: Fence hazard',
      '# yaml comment, not a heading',
      '---',
      '',
      '# Real Heading',
    ].join('\n');

    expect(extractHeadings(content)).toEqual([
      { level: 1, text: 'Real Heading', slug: 'real-heading' },
    ]);
  });

  test('strips frontmatter whose closing fence carries trailing whitespace', () => {
    const content = [
      '---',
      'title: Fence hazard',
      '# yaml comment, not a heading',
      '--- ',
      '',
      '# Real Heading',
    ].join('\n');

    expect(extractHeadings(content)).toEqual([
      { level: 1, text: 'Real Heading', slug: 'real-heading' },
    ]);
  });
});
