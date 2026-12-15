import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { observeGitCoverageFromFiles } from './file-discovery.ts';
import { createGitFixture, type GitFixture } from './git-fixture.test-helper.ts';

type Declared = readonly string[] | 'malformed';

const GITMODULES: ReadonlyArray<readonly [string, string, Declared]> = [
  ['upper-case section and key names', '[SUBMODULE "b"]\n\tPATH = b\n\tUrl = ../b\n', ['b']],
  ['a comment after the header', '[submodule "c"] # note\n\tpath = c\n', ['c']],
  ['a semicolon comment after the header', '[submodule "c"] ; vendored\n\tpath = c\n', ['c']],
  ['a comment after the value', '[submodule "y"]\n\tpath = y # why\n', ['y']],
  ['a quoted value with spaces', '[submodule "q"]\n\tpath = " quoted dir "\n', [' quoted dir ']],
  ['a quoted hash', '[submodule "h"]\n\tpath = "a#b"\n', ['a#b']],
  ['a line continuation', '[submodule "l"]\n\tpath = lib\\\n/sub\n', ['lib/sub']],
  ['a variable on the header line', '[submodule "g"] path = g\n', ['g']],
  ['the dotted section form', '[submodule.f]\n\tpath = f\n', ['f']],
  ['a byte order mark', '\uFEFF[submodule "m"]\n\tpath = m\n', ['m']],
  ['CRLF line ends', '[submodule "w"]\r\n\tpath = w\r\n', ['w']],
  ['a carriage return in the subsection', '[submodule "a\rb"]\n\tpath = cr\n', ['cr']],
  ['a line separator in the subsection', '[submodule "a\u2028b"]\n\tpath = ls\n', ['ls']],
  [
    'other sections and keys',
    '[core]\n\tbare\n[submodule "s"]\n\turl = ../s\n\tbranch = main\n\tpath = s\n',
    ['s'],
  ],
  ['two submodules', '[submodule "a"]\npath=a\n[submodule "z"]\n  path   =   z  \n', ['a', 'z']],
  ['an unterminated header', '[submodule "x"\n\tpath = x\n', 'malformed'],
  ['an unterminated subsection', '[submodule "x]\n\tpath = x\n', 'malformed'],
  ['text after the header bracket', '[submodule "x"] ]\n\tpath = x\n', 'malformed'],
  ['a line that is no variable', '[submodule "x"]\n\tpath x\n', 'malformed'],
  ['a variable before any section', 'path = x\n', []],
  ['an unterminated quoted value', '[submodule "x"]\n\tpath = "x\n', 'malformed'],
  ['an unknown escape', '[submodule "x"]\n\tpath = a\\qb\n', 'malformed'],
];

describe('the file-read builder reads .gitmodules by git-config grammar', () => {
  let fx: GitFixture;

  beforeEach(() => {
    fx = createGitFixture('ok-gitmodules-');
  });

  afterEach(() => {
    fx.cleanup();
  });

  const gitReads = (repo: string): Declared => {
    try {
      const out = execFileSync(
        'git',
        ['config', '--file', '.gitmodules', '-z', '--get-regexp', '^submodule\\..*\\.path$'],
        { cwd: repo, env: fx.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
      return out
        .split('\0')
        .filter((entry) => entry !== '')
        .map((entry) => entry.slice(entry.indexOf('\n') + 1))
        .sort();
    } catch (cause) {
      if (typeof cause === 'object' && cause !== null && 'status' in cause && cause.status === 1) {
        return [];
      }
      return 'malformed';
    }
  };

  const okReads = (repo: string): Declared => {
    const { discovery } = observeGitCoverageFromFiles(repo, []);
    if (discovery.issues.some((issue) => issue.reason === 'metadata-malformed')) {
      return 'malformed';
    }
    return discovery.submodules.map((finding) => finding.path).sort();
  };

  it.each(GITMODULES)('%s', (_label, text, expected) => {
    const repo = fx.initRepo(fx.path('brain'));
    writeFileSync(join(repo, '.gitmodules'), text);
    expect(gitReads(repo)).toEqual(expected);
    expect(okReads(repo)).toEqual(expected);
  });
});
