import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { connectFetchMcpClient } from '@inkeep/openknowledge-server/testing';
import { openNodeSqliteDb } from '@inkeep/openknowledge-sqlite-storage/node-storage';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { bootNodeBrain } from './boot.ts';
import { localTokenResolver } from './token-resolver.ts';

let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'exec-asset-characterization-'));
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

const LISTED_MTIME = /[A-Z][a-z]{2} [ \d]\d \d\d:\d\d/g;

function withoutTimings(structured: unknown): unknown {
  const result = structured as { stdout: string };
  return { ...result, stdout: result.stdout.replace(LISTED_MTIME, '<mtime>') };
}

const quiet = {
  stderr: '',
  exitCode: 0,
  cwd: '/brain',
  enrichedPaths: [],
  wrote: [],
  unchanged: [],
  advisories: [],
};

const page = (path: string, legacyStem: string, title?: string) => ({
  path,
  docName: legacyStem,
  version: expect.stringMatching(/^[^.]+\.\d+$/),
  ...(title === undefined ? {} : { title }),
  frontmatter: {},
  backlinkCount: 0,
  backlinks: [],
});

const NOTE = page('/brain/note.md', 'note', 'Note');
const A = page('/brain/docs/a.md', 'docs/a', 'A');
const README = page('/brain/img/readme.md', 'img/readme', 'Images');

const SQLITE_ASSET_BATTERY: ReadonlyArray<readonly [command: string, expected: unknown]> = [
  [
    'ls -la',
    {
      ...quiet,
      stdout:
        'total 5\n' +
        'drwxr-xr-x 1 user user     0 <mtime> .\n' +
        'drwxr-xr-x 1 user user     0 <mtime> ..\n' +
        'drwxr-xr-x 1 user user     0 <mtime> docs\n' +
        'drwxr-xr-x 1 user user     0 <mtime> img\n' +
        '-rw-r--r-- 1 user user    30 <mtime> note.md\n',
    },
  ],
  [
    'ls -R',
    {
      ...quiet,
      stdout: '.:\ndocs\nimg\nnote.md\n\n./docs:\na.md\n\n./img:\nreadme.md\n',
    },
  ],
  [
    'find . -type f | sort',
    {
      ...quiet,
      stdout: './docs/a.md\n./img/readme.md\n./note.md\n',
    },
  ],
  [
    'stat logo.png',
    {
      ...quiet,
      stdout: '',
      stderr: "stat: cannot stat 'logo.png': No such file or directory\n",
      exitCode: 1,
    },
  ],
  [
    'du -a',
    {
      ...quiet,
      stdout: '1\tdocs/a.md\n1\tdocs\n1\timg/readme.md\n1\timg\n1\tnote.md\n1\t.\n',
    },
  ],
  [
    'cat note.md logo.png',
    {
      ...quiet,
      stdout: '# Note\n\n![logo](img/logo.png)\n',
      stderr: 'cat: logo.png: No such file or directory\n',
      exitCode: 1,
      enrichedPaths: [NOTE],
    },
  ],
  [
    'grep -r logo .',
    { ...quiet, stdout: 'note.md:![logo](img/logo.png)\n', enrichedPaths: [A, README, NOTE] },
  ],
  ['rm -f logo.png', { ...quiet, stdout: '' }],
  [
    'rm logo.png',
    {
      ...quiet,
      stdout: '',
      stderr: "rm: cannot remove 'logo.png': No such file or directory\n",
      exitCode: 1,
    },
  ],
  [
    'echo x > logo.png',
    {
      ...quiet,
      stdout: '',
      wrote: [{ path: '/brain/logo.png', op: 'create', bytes: 2 }],
      advisories: [{ path: '/brain/logo.png', brokenLinks: [] }],
    },
  ],
  [
    'mkdir notes && echo x > notes.md',
    {
      ...quiet,
      stdout: '',
      wrote: [
        { path: '/brain/notes', op: 'mkdir' },
        { path: '/brain/notes.md', op: 'create', bytes: 2 },
      ],
      advisories: [{ path: '/brain/notes.md', brokenLinks: [] }],
    },
  ],
  [
    'mv docs archive',
    {
      ...quiet,
      stdout: '',
      wrote: [{ path: '/brain/archive', op: 'rename', from: '/brain/docs' }],
    },
  ],
  [
    'ls -R',
    {
      ...quiet,
      stdout:
        '.:\narchive\nimg\nlogo.png\nnote.md\nnotes\nnotes.md\n\n' +
        './archive:\na.md\n\n./img:\nreadme.md\n\n./notes:\n',
    },
  ],
];

async function readRows(databasePath: string, sql: string) {
  const db = openNodeSqliteDb(databasePath, { fileMustExist: true });
  try {
    return (await db.query(sql)).rows;
  } finally {
    db.close();
  }
}

const ASSET_ROW_COUNTS =
  'SELECT (SELECT COUNT(*) FROM assets) AS assets, (SELECT COUNT(*) FROM uploads) AS uploads';

test('exec on a SQLite brain lists, reads, removes and moves pages with no asset rows involved', async () => {
  const databasePath = join(directory, 'project.sqlite');
  const host = await bootNodeBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    databasePath,
    brainId: '12345678-1234-4234-8234-123456789012',
    principalResolver: localTokenResolver('mcp-secret', 'local-person'),
  });
  try {
    const client = await connectFetchMcpClient(`${host.url}/mcp`, async (input, init) => {
      const headers = new Headers(init?.headers);
      if (!headers.has('openknowledge-connection-type'))
        headers.set('openknowledge-connection-type', 'cli');
      headers.set('authorization', 'Bearer mcp-secret');
      return fetch(input, {
        ...init,
        headers,
      });
    });
    try {
      const seeded = await client.callTool({
        name: 'exec',
        arguments: {
          command:
            "mkdir -p img docs && printf '# Note\\n\\n![logo](img/logo.png)\\n' > note.md && " +
            "printf '# Images\\n' > img/readme.md && printf '# A\\n' > docs/a.md",
        },
      });
      expect(seeded.structuredContent).toMatchObject({ exitCode: 0 });
      expect(await readRows(databasePath, ASSET_ROW_COUNTS)).toEqual([{ assets: 0, uploads: 0 }]);

      for (const [command, expected] of SQLITE_ASSET_BATTERY) {
        const result = await client.callTool({ name: 'exec', arguments: { command } });
        expect(result.isError, command).toBeUndefined();
        expect(withoutTimings(result.structuredContent), command).toEqual(expected);
      }
    } finally {
      await client.close();
    }
    expect(
      await readRows(
        databasePath,
        'SELECT name, deleted_at IS NOT NULL AS deleted FROM folders ORDER BY name',
      ),
    ).toEqual([
      { name: 'archive', deleted: 0 },
      { name: 'img', deleted: 0 },
      { name: 'notes', deleted: 0 },
    ]);
    expect(await readRows(databasePath, ASSET_ROW_COUNTS)).toEqual([{ assets: 0, uploads: 0 }]);
  } finally {
    await host.close();
  }
}, 60_000);
