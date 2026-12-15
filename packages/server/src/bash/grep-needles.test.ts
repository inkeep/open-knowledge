import { describe, expect, test } from 'vitest';
import { createBrainBash, RefusingBaseFileSystem } from './brain-shell.ts';
import { memoryStore } from './crdt-fs.test-helper.ts';
import { CrdtFileSystem } from './crdt-fs.ts';
import { grepNeedles } from './grep-needles.ts';
import { execSettled } from './refusals.ts';

describe('grepNeedles names a literal every matching line must contain', () => {
  test.each([
    ['grep', ['-rln', 'webhook', '.'], ['webhook']],
    ['grep', ['-rn', '-e', 'foo.*barbaz', '.'], ['barbaz']],
    ['grep', ['-r', 'colou*r', '.'], ['colo']],
    ['grep', ['-rF', 'a.b*c', '.'], ['a.b*c']],
    ['grep', ['-rA3', 'webhook', '.'], ['webhook']],
    ['grep', ['--include=*.md', '-r', 'webhook', '.'], ['webhook']],
    ['grep', ['-r', '-e', 'alpha', '-e', 'gamma', '.'], ['alpha', 'gamma']],
    ['grep', ['-rE', 'web+hook', '.'], ['hook']],
    ['grep', ['-rL', 'webhook', '.'], ['webhook']],
    ['grep', ['-rc', 'webhook', '.'], ['webhook']],
    ['grep', ['-rx', '## Overview', '.'], ['## Overview']],
    ['grep', ['-rw', 'API key', '.'], ['API key']],
    ['grep', ['-r', '^title:', '.'], ['title:']],
    ['grep', ['-r', 'w[ae]bhook', '.'], ['bhook']],
    ['fgrep', ['-r', 'x.y.z', '.'], ['x.y.z']],
    ['grep', ['-ri', 'WebHook', '.'], ['WebHoo']],
    ['grep', ['-r', 'WebHook', '.'], ['WebHook']],
    ['grep', ['-ri', 'API key', '.'], ['API ']],
    ['grep', ['-ri', 'task.*done', '.'], ['done']],
    ['grep', ['-r', 'Abc\u{1F600}*', '.'], ['Abc']],
    ['grep', ['-r', '[!]ab]cdef', '.'], ['cdef']],
    ['grep', ['-rE', '[!]ab]cdef', '.'], ['cdef']],
    ['grep', ['-n', 'webhook', 'notes.md'], ['webhook']],
    ['grep', ['-l', 'webhook', 'a.md', 'b.md'], ['webhook']],
    ['fgrep', ['webhook', 'notes.md'], ['webhook']],
  ])('%s %j', (command, args, needles) => {
    expect(grepNeedles(command, args)).toEqual(needles);
  });

  test.each([
    ['an inverted match', 'grep', ['-rv', 'webhook', '.']],
    ['an inverted match spelled long', 'grep', ['-r', '--invert-match', 'webhook', '.']],
    ['patterns read from a file', 'grep', ['-rf', 'patterns.txt', '.']],
    ['an alternation', 'grep', ['-rE', 'alpha|beta', '.']],
    ['a BRE alternation', 'grep', ['-r', 'alpha\\|beta', '.']],
    ['an optional group', 'egrep', ['-r', 'agent(s)?', '.']],
    ['a pattern shorter than three characters', 'grep', ['-r', 'ab', '.']],
    [
      'one pattern without a literal among several',
      'grep',
      ['-r', '-e', 'webhook', '-e', '.*', '.'],
    ],
    ['a case-folded non-ASCII literal', 'grep', ['-ri', 'Ünïcode', '.']],
    ['a case-folded literal with no run free of s and k', 'grep', ['-ri', 'kiss', '.']],
    ['an empty pattern', 'grep', ['-r', '', '.']],
    ['no pattern', 'grep', ['-r']],
    ['a POSIX class before the literal', 'grep', ['-r', '[[:space:]]TODO', '.']],
    ['a POSIX class inside the pattern', 'grep', ['-rE', 'foo[[:alpha:]]bar', '.']],
    ['a POSIX equivalence class', 'grep', ['-r', 'x[[=a=]]yz', '.']],
    ['an inverted match after a bare --color', 'grep', ['-r', '--color', '-v', 'webhook', '.']],
    ['a long option whose arity is unknown', 'grep', ['-r', '--label', 'x', 'webhook', '.']],
    ['a short option whose arity is unknown', 'grep', ['-rX', 'webhook', '.']],
    [
      'more patterns than one scan may bind',
      'grep',
      ['-r', ...Array.from({ length: 17 }, (_, i) => ['-e', `needle${i}`]).flat(), '.'],
    ],
  ])('none for %s', (_label, command, args) => {
    expect(grepNeedles(command, args)).toBeUndefined();
  });
});

describe('named-file search candidate filtering', () => {
  test('reads matching candidates and unknown cold documents without reading proven misses', async () => {
    const store = memoryStore({
      'a.md': 'webhook first\n',
      'b.md': 'unrelated\n',
      'c.md': { content: 'webhook cold\n', mirrored: false },
    });
    const project = new CrdtFileSystem(store);
    const bash = await createBrainBash(new RefusingBaseFileSystem(store.refusals), project);
    const result = await execSettled(bash, 'grep -l webhook a.md b.md c.md');
    expect(result).toMatchObject({ stdout: 'a.md\nc.md\n', stderr: '', exitCode: 0 });
    expect(store.calls.mentionScans).toBe(1);
    expect(store.counts).toMatchObject({ mirrorReads: 2, headReads: 1 });
    expect(project.readLog().map((entry) => entry.path)).toEqual(['a.md', 'c.md']);
  });
});
