import { describe, expect, test } from 'vitest';
import { execSearchOf, namedOperands, redirectsOutputTo } from './named-operands.ts';

describe('the search commands an exec invokes', () => {
  test.each([
    ['cat notes.md', 'none'],
    ['ls -la | head -5', 'none'],
    ['echo grep rg', 'none'],
    ['find . -name grep', 'none'],
    ['grep -rn agent .', 'grep'],
    ['egrep -l "a|b" notes.md', 'grep'],
    ['fgrep -c x notes.md', 'grep'],
    ['cat notes.md | grep -c x', 'grep'],
    ['LC_ALL=C grep x notes.md', 'grep'],
    ['if grep -q x notes.md; then echo yes; fi', 'grep'],
    ['for f in *.md; do grep -c x "$f"; done', 'grep'],
    ['{ grep a notes.md; }', 'grep'],
    ['echo $(grep -l x notes.md)', 'grep'],
    ['find . -name "*.md" | xargs grep -l webhook', 'grep'],
    ['find . -name "*.md" -exec grep -l webhook {} +', 'grep'],
    ['timeout 5 /usr/bin/grep x notes.md', 'grep'],
    ['rg -n agent | head -200', 'rg'],
    ['cat <(rg x)', 'rg'],
    ['rg -l x && grep -c y notes.md', 'grep+rg'],
    ['grep a notes.md; rg b', 'grep+rg'],
    ['/usr/bin/env grep x notes.md', 'grep'],
    ['function f { grep a notes.md; }; f', 'grep'],
    ['command -v rg', 'none'],
    ['xargs constructor', 'none'],
    ['xargs grep -l constructor', 'grep'],
    ['timeout 5 grep -rn agent .', 'grep'],
    ['xargs grep -l "$term"', 'grep'],
    ['find . -exec grep -il source {} +', 'grep'],
    ['find . -exec cp {} . \\;', 'none'],
    ['grep -c x a.md\n', 'grep'],
    ['rg -n "a\nb" notes.md', 'rg'],
    ['cat a.md | \\\n  grep x', 'grep'],
    ['cd notes\ngrep -c x a.md', 'grep'],
    ['cd notes\nrg -l x', 'rg'],
    ['# count the matches\ngrep -c x a.md', 'grep'],
    ['grep x <<< "a b"', 'grep'],
    ['timeout 5 find . -name x', 'none'],
    ['xargs -I{} cp {} .', 'none'],
    ['env sort $file', 'none'],
    ['timeout 5 find . -exec grep -l x {} +', 'grep'],
    ['xargs -n 1 -P 4 grep -l x', 'grep'],
    ['nice -n 10 rg x', 'rg'],
    ["# don't count this\ngrep -c x a.md", 'grep'],
    ['# a "quoted word\nrg -l x', 'rg'],
    ['# ends in a backslash \\\ngrep -c x a.md', 'grep'],
    ["echo 'one\n# two'\ngrep -c x notes.md", 'grep'],
    ["xargs -d '\\n' grep -l x", 'grep'],
    ['xargs -I X grep X a.md', 'grep'],
    ['env -u NAME grep x a.md', 'grep'],
    ['timeout -s KILL 5 grep -rn x .', 'grep'],
    ['timeout 30s grep -rn x .', 'grep'],
    ['exec grep -c x a.md', 'grep'],
    ["find . -name '*.md' -exec grep -l x {} + -exec rg -l y {} +", 'grep+rg'],
    [`echo $# \${#name}; grep -c x a.md`, 'grep'],
    ["xargs -I X sh -c 'grep X a.md'", 'unknown'],
    [`echo \${x:-$(rg -l y)}`, 'unknown'],
    ['x=`grep a notes.md`', 'unknown'],
    ['bash -c "grep a notes.md"', 'unknown'],
    ["/bin/sh -c 'grep a notes.md'", 'unknown'],
    ['eval "$search"', 'unknown'],
    ['$tool -l x', 'unknown'],
    ['alias g=grep; g a notes.md', 'unknown'],
    ['echo "$(grep -c x notes.md)"', 'unknown'],
    ["find . -name '*.md' | xargs sh -c 'grep -l x'", 'unknown'],
    ["find . -exec sh -c 'rg x' \\;", 'unknown'],
    ["cat > out.md <<'EOF'\n# Out\nEOF\ngrep -c x out.md", 'unknown'],
    ['rg x notes#1.md; grep y a.md', 'unknown'],
    ['timeout 5 $tool x', 'unknown'],
    ['timeout $secs grep -rn x .', 'unknown'],
    ['cat *"$(rg -l x)".md', 'unknown'],
    ['find . -exec $tool {} \\;', 'unknown'],
    ['. ./search.sh', 'unknown'],
    ['source search.sh', 'unknown'],
  ] as const)('%s → %s', (command, search) => {
    expect(execSearchOf(command)).toBe(search);
  });

  test('a command line is read up to 4,096 characters and is unknown past that', () => {
    const sized = (length: number) => `grep -c ${'x'.repeat(length - 13)} a.md`;
    expect(sized(4096)).toHaveLength(4096);
    expect(execSearchOf(sized(4096))).toBe('grep');
    expect(execSearchOf(sized(4097))).toBe('unknown');
  });
});

describe('the operands a command names', () => {
  test('resolves read redirects and path operands against the cwd and each cd', () => {
    const named = namedOperands('cat a.md < b.md && cd notes && cat c.md', '/brain');
    const candidates = [
      '/brain/a.md',
      '/brain/b.md',
      '/brain/notes/c.md',
      '/brain/c.md',
      '/brain/notes/a.md',
      '/brain/notes',
      '/brain/notes/c.md/',
      'notes/c.md',
    ];
    expect(candidates.filter((path) => named.has(path))).toEqual([
      '/brain/a.md',
      '/brain/b.md',
      '/brain/notes/c.md',
    ]);
  });

  test('names the targets each stage writes to, by the stage command', () => {
    const command = 'cat a.md > out.md; cd notes && echo x >> log.md';
    const candidates = ['/brain/out.md', '/brain/notes/log.md', '/brain/log.md', '/brain/a.md'];
    expect(candidates.filter((path) => redirectsOutputTo(command, '/brain', path))).toEqual([
      '/brain/out.md',
      '/brain/notes/log.md',
    ]);
    const byEcho = (path: string) =>
      redirectsOutputTo('cat a.md > out.md; echo x > log.md', '/brain', path, 'echo');
    expect(['/brain/log.md', '/brain/out.md'].filter(byEcho)).toEqual(['/brain/log.md']);
  });
});
