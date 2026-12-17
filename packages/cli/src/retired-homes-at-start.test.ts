import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { describeRetiredHomesReport, settleRetiredHomesAtStart } from './retired-homes-at-start.ts';

test('retired deinit leaves the home of an earlier release untouched before command dispatch', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ok-retired-command-'));
  try {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    const oldHome = join(home, '.open-knowledge');
    mkdirSync(oldHome);
    expect(await settleRetiredHomesAtStart(['--cwd', home, 'deinit', '--yes'])).toBe(true);
    expect(existsSync(oldHome)).toBe(true);
    expect(existsSync(join(home, '.openknowledge'))).toBe(false);
  } finally {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
});

test('OSS refuses a pending Stable migration without moving the old home', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ok-retired-command-'));
  const code = process.exitCode;
  try {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'oss');
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    const old = join(home, '.open-knowledge');
    mkdirSync(old);
    const lines: string[] = [];
    expect(await settleRetiredHomesAtStart(['host'], (line) => lines.push(line))).toBe(false);
    expect(lines.join(' ')).toMatch(/open .*Stable.*once/i);
    expect(existsSync(old)).toBe(true);
    expect(existsSync(join(home, '.openknowledge'))).toBe(false);
  } finally {
    process.exitCode = code;
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
});

const empty = { holders: [], homes: [], setAside: [], folders: [] } as const;

test('a move is reported on stderr and lets the command run', () => {
  const { refusal, notices } = describeRetiredHomesReport(
    {
      ...empty,
      homes: [{ kind: 'moved', from: '/h/.open-knowledge-cloud', to: '/h/.openknowledge-cloud' }],
      setAside: ['/h/.openknowledge-retired-shadow-store'],
      folders: [
        {
          folder: '/h/notes',
          move: { kind: 'moved' },
          setAside: null,
          ignoredBy: { gitignore: '/h/notes/.gitignore', line: 3, text: '.openknowledge/' },
        },
      ],
    },
    'OpenKnowledge Cloud',
  );

  expect(refusal).toBeNull();
  expect(notices).toEqual([
    'OpenKnowledge Cloud moved /h/.open-knowledge-cloud to /h/.openknowledge-cloud.',
    'OpenKnowledge Cloud moved an April 2026 shadow store out of the way, to /h/.openknowledge-retired-shadow-store.',
    "/h/notes/.gitignore line 3 (.openknowledge/) was added by an early OpenKnowledge version and now hides this brain's shared settings folder from Git. Remove that line to share the settings.",
  ]);
});

test('an earlier process holding the old home refuses the command and names it', () => {
  const { refusal } = describeRetiredHomesReport(
    {
      ...empty,
      holders: [
        { kind: 'background-host', pid: 41, home: '/h/.open-knowledge-cloud' },
        { kind: 'server', pid: 42, folder: '/h/notes' },
      ],
    },
    'OpenKnowledge Cloud',
  );

  expect(refusal).toBe(
    'OpenKnowledge Cloud cannot move its saved data to this version while an earlier version is still running: the background process (pid 41) of the earlier version, using /h/.open-knowledge-cloud; a server of the earlier version (pid 42) for /h/notes. Close the AI tools that use OpenKnowledge Cloud and quit every other copy of OpenKnowledge Cloud, then try again. Nothing was moved.',
  );
});

test('a move that failed refuses the command with the error code', () => {
  const { refusal } = describeRetiredHomesReport(
    {
      ...empty,
      homes: [
        {
          kind: 'failed',
          retired: '/h/.open-knowledge-cloud',
          home: '/h/.openknowledge-cloud',
          code: 'EACCES',
        },
      ],
    },
    'OpenKnowledge Cloud',
  );

  expect(refusal).toContain(
    'could not move /h/.open-knowledge-cloud to /h/.openknowledge-cloud (EACCES)',
  );
});

test('both homes existing lets the command run without a notice', () => {
  expect(
    describeRetiredHomesReport(
      {
        ...empty,
        homes: [
          {
            kind: 'both-exist',
            retired: '/h/.open-knowledge-cloud',
            home: '/h/.openknowledge-cloud',
          },
        ],
      },
      'OpenKnowledge Cloud',
    ),
  ).toEqual({ refusal: null, notices: [] });
});

test('a background process whose pid is unknown is named by the home it holds', () => {
  const { refusal } = describeRetiredHomesReport(
    { ...empty, holders: [{ kind: 'background-host', pid: null, home: '/h/.open-knowledge' }] },
    'OpenKnowledge',
  );

  expect(refusal).toContain(
    'the background process of the earlier version, using /h/.open-knowledge.',
  );
  expect(refusal).not.toContain('pid');
});
