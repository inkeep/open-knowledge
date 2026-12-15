import fc from 'fast-check';
import { describe, expect, test } from 'vitest';
import { createBrainBash, RefusingBaseFileSystem } from './brain-shell.ts';
import { memoryStore } from './crdt-fs.test-helper.ts';
import { CrdtFileSystem } from './crdt-fs.ts';
import { execSettled } from './refusals.ts';
import { SearchLiterals } from './search-literals.ts';

const SEEDS = [7, 2026, 12042] as const;
const BOM = '\ufeff';
const LONG_S = '\u017f';
const KELVIN = '\u212a';
const BELL = '\u0007';

const WORDS = [
  'webhook',
  'API key',
  'class',
  'kit',
  'Straße',
  'σας',
  'café',
  'a.b',
  'x+y',
  '(a|b)',
  '[ab]',
  'c:\\d',
  '$5^2',
  'İd',
  '-flag',
];
const CHARS = [
  ...'abckstxyzABKST019 -_/:',
  ...'.*+?()[]{}|^$\\!',
  ...'éÉßöσςΣıİ',
  LONG_S,
  KELVIN,
  BELL,
  '\t',
];
const FILLER = [
  ...'abcdkstzAKS 0.()[]|\\',
  'é',
  'Σ',
  'ς',
  'ı',
  LONG_S,
  KELVIN,
  BELL,
  '\t',
  'lorem',
  'Webhook',
];

type Syntax = 'basic' | 'extended';
type Search =
  | { readonly command: 'rg'; readonly fixed: boolean }
  | { readonly command: 'grep'; readonly mode: '' | '-E' | '-P' | '-F' };

const SPECIAL: Record<Syntax, RegExp> = {
  basic: /[\\.*[\]^$]/,
  extended: /[\\.*+?()[\]{}|^$]/,
};

function spelled(char: string, syntax: Syntax): string {
  if (char === BELL) return '\\a';
  if (char === '\t') return '\\t';
  return SPECIAL[syntax].test(char) ? `\\${char}` : char;
}

function classMember(char: string): string {
  if (char === BELL) return '\\a';
  if (char === '\t') return '\\t';
  return /[\\\]^[!-]/.test(char) ? `\\${char}` : char;
}

function plainPattern(literal: string, syntax: Syntax): string {
  return [...literal].map((char) => spelled(char, syntax)).join('');
}

function classedPattern(literal: string, syntax: Syntax, at: number): string {
  const chars = [...literal];
  const wrapped = at % chars.length;
  return chars
    .map((char, index) => (index === wrapped ? `[${classMember(char)}]` : spelled(char, syntax)))
    .join('');
}

function quote(text: string): string {
  return `'${text.replaceAll("'", "'\\''")}'`;
}

function patternArgs(patterns: readonly string[]): string {
  return patterns.map((pattern) => `-e ${quote(pattern)}`).join(' ');
}

interface Literal {
  readonly text: string;
  readonly wrapAt: number;
}

function commandPair(
  search: Search,
  flags: readonly string[],
  literals: readonly Literal[],
): [string, string] {
  const options = flags.join(' ');
  if (search.command === 'rg') {
    const subject = search.fixed
      ? literals.map((literal) => literal.text)
      : literals.map((literal) => plainPattern(literal.text, 'extended'));
    const reference = literals.map((literal) =>
      classedPattern(literal.text, 'extended', literal.wrapAt),
    );
    return [
      `rg ${search.fixed ? '-F ' : ''}${options} ${patternArgs(subject)}`,
      `rg ${options} ${patternArgs(reference)}`,
    ];
  }
  const syntax: Syntax = search.mode === '' ? 'basic' : 'extended';
  const subject =
    search.mode === '-F'
      ? literals.map((literal) => literal.text)
      : literals.map((literal) => plainPattern(literal.text, syntax));
  const reference = literals.map((literal) => classedPattern(literal.text, syntax, literal.wrapAt));
  const referenceMode = search.mode === '-F' ? '-E' : search.mode;
  return [
    `grep -r ${search.mode} ${options} ${patternArgs(subject)} .`,
    `grep -r ${referenceMode} ${options} ${patternArgs(reference)} .`,
  ];
}

function withoutElapsed(output: string, flags: readonly string[]): string {
  if (!flags.includes('--stats') && !flags.includes('--json')) return output;
  return output
    .replace(/"elapsed(?:_total)?":\{[^}]*\}/g, '"elapsed":{}')
    .replace(/\d+\.\d+ seconds/g, '<elapsed> seconds');
}

interface Run {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

interface Searched {
  readonly output: Run;
  readonly literals: ReturnType<SearchLiterals['share']>;
  readonly pageReads: number;
}

interface Witness {
  literalPrefiltered: number;
  unreadPages: number;
}

async function run(
  files: Record<string, string>,
  command: string,
  flags: readonly string[],
  indexed: boolean,
): Promise<Searched> {
  const store = memoryStore(files, [], indexed ? {} : { noMentionScan: true });
  const searchLiterals = new SearchLiterals();
  const bash = await createBrainBash(
    new RefusingBaseFileSystem(store.refusals),
    new CrdtFileSystem(store),
    { searchLiterals },
  );
  const result = await execSettled(bash, command);
  return {
    output: {
      stdout: withoutElapsed(String(result.stdout), flags),
      stderr: String(result.stderr),
      exitCode: result.exitCode,
    },
    literals: searchLiterals.share(),
    pageReads: store.counts.mirrorReads,
  };
}

async function expectSameOutput(
  files: Record<string, string>,
  [subject, reference]: [string, string],
  flags: readonly string[],
  witness: Witness,
): Promise<void> {
  const prefiltered = await run(files, subject, flags, true);
  const unfiltered = await run(files, reference, flags, false);
  expect(unfiltered.literals, reference).toBe('none');
  expect(prefiltered.output, `${subject}\n  vs ${reference}`).toEqual(unfiltered.output);
  if (prefiltered.literals === 'all') witness.literalPrefiltered++;
  witness.unreadPages += unfiltered.pageReads - prefiltered.pageReads;
}

const RG_FLAGS = [
  '-n',
  '-N',
  '-c',
  '--count-matches',
  '--include-zero',
  '-l',
  '--files-without-match',
  '--heading',
  '-o',
  '-A 1',
  '-B 1',
  '-C 2',
  '-m 1',
  '--stats',
  '--json',
  '-q',
  '-v',
  '--passthru',
  '--column',
  '-b',
  '--vimgrep',
  '-r X',
  '-H',
  '-I',
  '-i',
  '-s',
  '-S',
  '-w',
  '-x',
];
const GREP_FLAGS = [
  '-n',
  '-c',
  '-l',
  '-L',
  '-o',
  '-h',
  '-A 1',
  '-B 1',
  '-C 2',
  '-m 1',
  '-q',
  '-v',
  '-i',
  '-w',
  '-x',
];

const FIXED_FILES = {
  'guide.md': `# Webhook guide\r\nSend a webhook to the API key holder.\r\nnothing here\r\nwebhooks and websites\r\n`,
  'none.md': 'No match in this file at all.\nSecond line.\n',
  'fold.md': `API KEY rotation\ncla${LONG_S}s and CLASS and class\n${KELVIN}it and KIT\nσας ΣΑΣ\n`,
  'deep/tail.md': 'agent one\nagent two webhook\n\nlast line without newline',
  'deep/empty.md': '',
  'deep/bom.md': `${BOM}# heading with a byte-order mark\nwebsite only\n`,
  'deep/bell.md': `ring${BELL}here\ntab\there\n`,
  'fold/long-s.md': `a cla${LONG_S}s apart\n`,
  'fold/kelvin.md': `${KELVIN}IT only\n`,
  'fold/sigma.md': 'σασ only\n',
};
const FIXED_LITERALS: readonly (readonly Literal[])[] = [
  [{ text: 'webhook', wrapAt: 6 }],
  [{ text: 'class', wrapAt: 4 }],
  [{ text: 'kit', wrapAt: 0 }],
  [{ text: 'σας', wrapAt: 2 }],
  [{ text: `ring${BELL}`, wrapAt: 4 }],
  [{ text: '(a|b) $5', wrapAt: 0 }],
  [
    { text: 'webhook', wrapAt: 6 },
    { text: 'API key', wrapAt: 6 },
  ],
  [
    { text: '0zz', wrapAt: 1 },
    { text: 'agent', wrapAt: 4 },
  ],
];

const FIXED_SEARCHES: readonly [string, Search, readonly string[]][] = [
  ['rg', { command: 'rg', fixed: false }, RG_FLAGS],
  ['rg -F', { command: 'rg', fixed: true }, RG_FLAGS],
  ['grep', { command: 'grep', mode: '' }, GREP_FLAGS],
  ['grep -E', { command: 'grep', mode: '-E' }, GREP_FLAGS],
  ['grep -F', { command: 'grep', mode: '-F' }, GREP_FLAGS],
];

describe('grep and rg print the same whether or not their literal prefilters can apply', () => {
  test.each(FIXED_SEARCHES)(
    '%s in every output mode, alone and folding case, over fixed pages',
    async (_name, search, flagList) => {
      const witness: Witness = { literalPrefiltered: 0, unreadPages: 0 };
      for (const literals of FIXED_LITERALS) {
        const folding = literals.some((literal) => /[skσ]/i.test(literal.text));
        for (const flag of ['', ...flagList]) {
          const flagSets =
            folding && flag !== '-i' && flag !== '' ? [[flag], [flag, '-i']] : [[flag]];
          for (const flags of flagSets) {
            const chosen = flags.filter((value) => value !== '');
            await expectSameOutput(
              FIXED_FILES,
              commandPair(search, chosen, literals),
              chosen,
              witness,
            );
          }
        }
      }
      expect(witness.literalPrefiltered).toBeGreaterThan(100);
      expect(witness.unreadPages).toBeGreaterThan(500);
    },
  );

  const literal = fc
    .tuple(
      fc.oneof(
        { weight: 3, arbitrary: fc.constantFrom(...WORDS) },
        {
          weight: 2,
          arbitrary: fc
            .array(fc.constantFrom(...CHARS), { minLength: 1, maxLength: 6 })
            .map((chars) => chars.join('')),
        },
      ),
      fc.nat(),
    )
    .map(([text, wrapAt]): Literal => ({ text, wrapAt }));

  function caseVariants(text: string): string[] {
    return [text, text.toUpperCase(), text.toLowerCase()];
  }

  function foldVariants(text: string): string[] {
    return [
      text.replaceAll('s', LONG_S).replaceAll('S', LONG_S),
      text.replaceAll('k', KELVIN).replaceAll('K', KELVIN),
      text.toLowerCase().replaceAll('s', LONG_S).replaceAll('k', KELVIN),
    ];
  }

  const pages = (literals: readonly Literal[]) => {
    const texts = literals.map((l) => l.text);
    const line = (tokens: fc.Arbitrary<string>) =>
      fc.array(tokens, { minLength: 1, maxLength: 5 }).map((parts) => parts.join(''));
    const filler = fc.constantFrom(...FILLER);
    const mixed = fc.oneof(
      { weight: 3, arbitrary: fc.constantFrom(...texts.flatMap(caseVariants)) },
      { weight: 1, arbitrary: fc.constantFrom(...texts.flatMap(foldVariants)) },
      { weight: 2, arbitrary: filler },
    );
    const folded = fc.oneof(
      { weight: 2, arbitrary: fc.constantFrom(...texts.flatMap(foldVariants)) },
      { weight: 1, arbitrary: filler },
    );
    const body = (tokens: fc.Arbitrary<string>) =>
      fc
        .record({
          lines: fc.array(line(tokens), { minLength: 1, maxLength: 6 }),
          crlf: fc.boolean(),
          bom: fc.boolean(),
          finalNewline: fc.boolean(),
        })
        .map(
          ({ lines, crlf, bom, finalNewline }) =>
            `${bom ? BOM : ''}${lines.join(crlf ? '\r\n' : '\n')}${finalNewline ? (crlf ? '\r\n' : '\n') : ''}`,
        );
    const page = fc.oneof(
      { weight: 1, arbitrary: fc.constant('') },
      { weight: 2, arbitrary: body(filler) },
      { weight: 4, arbitrary: body(mixed) },
      { weight: 2, arbitrary: body(folded) },
    );
    return fc
      .subarray(['a.md', 'b.md', 'd/c.md', 'd/e/f.md'], { minLength: 1 })
      .chain((paths) =>
        fc
          .array(page, { minLength: paths.length, maxLength: paths.length })
          .map((contents) => Object.fromEntries(paths.map((path, i) => [path, contents[i] ?? '']))),
      );
  };

  const searchCase = (search: fc.Arbitrary<Search>, flags: readonly string[]) =>
    fc
      .tuple(
        search,
        fc.array(literal, { minLength: 1, maxLength: 3 }),
        fc.subarray([...flags], { maxLength: 3 }),
      )
      .chain(([chosen, literals, chosenFlags]) =>
        pages(literals).map((files) => [chosen, literals, chosenFlags, files] as const),
      );

  test.each(SEEDS)('generated rg searches (seed %i)', async (seed) => {
    const witness: Witness = { literalPrefiltered: 0, unreadPages: 0 };
    await fc.assert(
      fc.asyncProperty(
        searchCase(
          fc.boolean().map((fixed): Search => ({ command: 'rg', fixed })),
          RG_FLAGS,
        ),
        async ([search, literals, flags, files]) => {
          await expectSameOutput(files, commandPair(search, flags, literals), flags, witness);
        },
      ),
      { seed, numRuns: 200 },
    );
    expect(witness.literalPrefiltered).toBeGreaterThan(50);
    expect(witness.unreadPages).toBeGreaterThan(10);
  });

  test.each(SEEDS)('generated grep searches (seed %i)', async (seed) => {
    const witness: Witness = { literalPrefiltered: 0, unreadPages: 0 };
    await fc.assert(
      fc.asyncProperty(
        searchCase(
          fc.constantFrom<Search>(
            { command: 'grep', mode: '' },
            { command: 'grep', mode: '-E' },
            { command: 'grep', mode: '-P' },
            { command: 'grep', mode: '-F' },
          ),
          GREP_FLAGS,
        ),
        async ([search, literals, flags, files]) => {
          await expectSameOutput(files, commandPair(search, flags, literals), flags, witness);
        },
      ),
      { seed, numRuns: 200 },
    );
    expect(witness.literalPrefiltered).toBeGreaterThan(50);
    expect(witness.unreadPages).toBeGreaterThan(10);
  });
});
