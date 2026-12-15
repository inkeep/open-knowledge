import { describe, expect, test } from 'vitest';
import {
  citedPrecedents,
  PrecedentManifestError,
  PrecedentRegistry,
  parsePrecedentList,
  precedentEntriesFrom,
  precedentListFrom,
  UnvalidatedPrecedentRegistry,
} from './precedents.mjs';

const SOUND = [
  '# Registry',
  '',
  'A preamble that says how to cite.',
  '',
  '- a bullet in the preamble is not a precedent',
  '',
  '## Conventions',
  '',
  '- [`a-live-rule`](precedents/a-live-rule.md): A live rule.',
  '- `a-bare-rule`: A rule listed without a link. Sub-rules: `first-part`, `second-part`.',
  '',
  '## Another section',
  '',
  '- [`a-rule-with-code`](precedents/a-rule-with-code.md): A rule about `parse(ytext)`. Sub-rules: `only-part`.',
  '',
].join('\n');

const problemKinds = (markdown) =>
  parsePrecedentList(markdown).problems.map((problem) => problem.kind);

describe('the list parser reads each precedent line under its section', () => {
  test('a line carries its name, its rule and its sub-rule names, linked or not', () => {
    const { sections, problems } = parsePrecedentList(SOUND);

    expect(problems).toStrictEqual([]);
    expect(
      sections.map(({ heading, entries }) => ({
        heading,
        entries: entries.map(({ name, title, subRules }) => ({ name, title, subRules })),
      })),
    ).toStrictEqual([
      {
        heading: '## Conventions',
        entries: [
          { name: 'a-live-rule', title: 'A live rule.', subRules: [] },
          {
            name: 'a-bare-rule',
            title: 'A rule listed without a link.',
            subRules: ['first-part', 'second-part'],
          },
        ],
      },
      {
        heading: '## Another section',
        entries: [
          {
            name: 'a-rule-with-code',
            title: 'A rule about `parse(ytext)`.',
            subRules: ['only-part'],
          },
        ],
      },
    ]);
  });

  test('a list checked out with CRLF line endings reads the same as with LF', () => {
    expect(parsePrecedentList(SOUND.replaceAll('\n', '\r\n'))).toStrictEqual(
      parsePrecedentList(SOUND),
    );
  });

  test('a list item that is not a precedent line is a problem, not a silent skip', () => {
    for (const line of [
      '- `Not_A_Name`: A rule.',
      '- `a-rule-with-no-colon`',
      '12. **A numbered entry.** Body.',
      '* [`starred`](precedents/starred.md): A rule.',
    ]) {
      expect(
        problemKinds(
          SOUND.replace('- [`a-live-rule`](precedents/a-live-rule.md): A live rule.', line),
        ),
      ).toStrictEqual(['unreadable-entry']);
    }
  });

  test('a name never reads as a number, so a numbered name is not a precedent line', () => {
    expect(problemKinds(SOUND.replace('`a-bare-rule`', '`38`'))).toStrictEqual([
      'unreadable-entry',
    ]);
  });

  test('a link to another precedent file is a problem', () => {
    expect(
      problemKinds(SOUND.replace('(precedents/a-live-rule.md)', '(precedents/a-bare-rule.md)')),
    ).toStrictEqual(['link-mismatch']);
  });

  test('a name listed twice is a problem, because no reader can tell which line it means', () => {
    const markdown = SOUND.replace(
      '`a-rule-with-code`](precedents/a-rule-with-code.md)',
      '`a-live-rule`](precedents/a-live-rule.md)',
    );
    const [problem] = parsePrecedentList(markdown).problems;

    expect(problem.kind).toBe('duplicate');
    expect(problem.detail).toContain('a-live-rule');
  });

  test('a sub-rule named twice on one line is a problem', () => {
    expect(problemKinds(SOUND.replace('`second-part`', '`first-part`'))).toStrictEqual([
      'duplicate-sub-rule',
    ]);
  });

  test('a list the parser cannot read soundly is refused by name', () => {
    const duplicated = SOUND.replace('`a-bare-rule`', '`a-live-rule`');

    expect(() => precedentListFrom(duplicated, 'duplicated.md')).toThrow(PrecedentManifestError);
    expect(() => precedentListFrom(duplicated, 'duplicated.md')).toThrow('duplicated.md');
  });

  test('a list with no precedent lines is refused rather than read as empty', () => {
    const empty = SOUND.split('\n')
      .filter((line) => !line.startsWith('- [') && !line.startsWith('- `'))
      .join('\n');

    expect(parsePrecedentList(empty).problems).toStrictEqual([]);
    expect(() => precedentEntriesFrom(empty, 'empty.md')).toThrow(PrecedentManifestError);
    expect(() => precedentEntriesFrom(empty, 'empty.md')).toThrow('lists no precedents');
  });
});

describe('the registry answers both questions the classifier asks of it', () => {
  const registry = new PrecedentRegistry(precedentEntriesFrom(SOUND, 'sound.md'));

  test('a listed name exists and an unlisted one does not', () => {
    expect(registry.has('a-live-rule')).toBe(true);
    expect(registry.has('a-retired-rule')).toBe(false);
    expect([...registry]).toStrictEqual(['a-live-rule', 'a-bare-rule', 'a-rule-with-code']);
  });

  test('a sub-rule exists only under the precedent whose line names it', () => {
    expect(registry.hasSubRule('a-bare-rule', 'first-part')).toBe(true);
    expect(registry.hasSubRule('a-bare-rule', 'only-part')).toBe(false);
    expect(registry.hasSubRule('a-live-rule', 'first-part')).toBe(false);
    expect(registry.subRulesOf('a-bare-rule')).toStrictEqual(['first-part', 'second-part']);
  });

  test('the registry a foreign root gets validates nothing', () => {
    const unvalidated = new UnvalidatedPrecedentRegistry();

    expect(unvalidated.has('anything-at-all')).toBe(true);
    expect(unvalidated.hasSubRule('anything-at-all', 'any-part')).toBe(true);
    expect([...unvalidated]).toStrictEqual([]);
  });
});

describe('a comment cites a precedent by name, and a sub-rule in parentheses after it', () => {
  test('each citation keeps what it cited, its name and its sub-rule names', () => {
    expect(
      citedPrecedents(
        'per precedent #a-live-rule and Precedent #a-bare-rule(first-part, second-part)',
      ),
    ).toStrictEqual([
      { cited: 'a-live-rule', name: 'a-live-rule', subRules: [], malformed: false },
      {
        cited: 'a-bare-rule(first-part, second-part)',
        name: 'a-bare-rule',
        subRules: ['first-part', 'second-part'],
        malformed: false,
      },
    ]);
  });

  test('a possessive or a sentence end is not part of the name', () => {
    expect(
      citedPrecedents("precedent #a-live-rule's cache.").map(({ name }) => name),
    ).toStrictEqual(['a-live-rule']);
  });

  test('a parenthesis after a space is prose, not a sub-rule', () => {
    expect(citedPrecedents('precedent #a-live-rule (the live one)')).toStrictEqual([
      { cited: 'a-live-rule', name: 'a-live-rule', subRules: [], malformed: false },
    ]);
  });

  test('a name run on, or a sub-rule list left open, is malformed and names no precedent', () => {
    expect(citedPrecedents('precedent #a-live-rule_typo')).toStrictEqual([
      { cited: 'a-live-rule_typo', name: null, subRules: [], malformed: true },
    ]);
    expect(citedPrecedents('precedent #a-bare-rule(no-such-part')).toStrictEqual([
      { cited: 'a-bare-rule(no-such-part', name: null, subRules: [], malformed: true },
    ]);
    expect(
      citedPrecedents('precedent #a-bare-rule(first-part,\n second-part)').map(({ name }) => name),
    ).toStrictEqual([null]);
  });

  test('a hyphen run on past a name or a closed sub-rule list is malformed and names no precedent', () => {
    expect(citedPrecedents('precedent #a-live-rule--typo')).toStrictEqual([
      { cited: 'a-live-rule--typo', name: null, subRules: [], malformed: true },
    ]);
    expect(citedPrecedents('precedent #a-live-rule- and more')).toStrictEqual([
      { cited: 'a-live-rule-', name: null, subRules: [], malformed: true },
    ]);
    expect(citedPrecedents('precedent #a-bare-rule(first-part)-x')).toStrictEqual([
      { cited: 'a-bare-rule(first-part)-x', name: null, subRules: [], malformed: true },
    ]);
    expect(
      citedPrecedents('precedent #a-live-rule - the live one').map(({ name }) => name),
    ).toStrictEqual(['a-live-rule']);
  });

  test('punctuation after a name or a closed sub-rule list ends the citation', () => {
    expect(
      citedPrecedents(
        '(precedent #a-live-rule), then precedent #a-bare-rule(first-part), and precedent #a-live-rule.',
      ).map(({ name, subRules }) => ({ name, subRules })),
    ).toStrictEqual([
      { name: 'a-live-rule', subRules: [] },
      { name: 'a-bare-rule', subRules: ['first-part'] },
      { name: 'a-live-rule', subRules: [] },
    ]);
  });

  test('the word alone, or a hash with no name, cites nothing', () => {
    expect(citedPrecedents('a precedent for this, see #a-live-rule')).toStrictEqual([]);
    expect(citedPrecedents('precedent # a-live-rule')).toStrictEqual([]);
  });
});
