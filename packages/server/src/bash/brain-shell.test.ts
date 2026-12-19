import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { assetClassOfBytes } from '@inkeep/openknowledge-core/asset-type';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { getCommandNames, getNetworkCommandNames, InMemoryFs } from 'just-bash/browser';
import { describe, expect, test } from 'vitest';
import {
  BRAIN_COMMANDS,
  createBrainBash,
  RefusingBaseFileSystem,
  runBrainCommand,
} from './brain-shell.ts';
import { ConnectionViews } from './connection-views.ts';
import {
  CONTAINMENT_ESCAPES as ESCAPES,
  CONTAINMENT_FIXTURE as FIXTURE,
} from './containment-corpus.test-helper.ts';
import { memoryStore, storedFilesOf } from './crdt-fs.test-helper.ts';
import { CrdtFileSystem } from './crdt-fs.ts';
import { execSettled, RefusalLog } from './refusals.ts';
import { SearchClock } from './search-clock.ts';

const refusedPath = (row: (typeof ESCAPES)[number]) =>
  row.refused instanceof RegExp ? expect.stringMatching(row.refused) : (row.refused ?? row.target);

describe('reader-only sizing', () => {
  test.each(['head -n 1', 'tail -n 1', 'grep -F one', 'grep -E o.e'])(
    '%s reads a cold document once while ordinary stat remains exact',
    async (command) => {
      const store = memoryStore({ 'fresh.md': { content: 'one\ntwo\n', mirrored: false } });
      const project = new CrdtFileSystem(store);
      const bash = await createBrainBash(new RefusingBaseFileSystem(store.refusals), project);
      const result = await execSettled(bash, `${command} fresh.md`);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(command.startsWith('tail') ? 'two\n' : 'one\n');
      expect(store.counts.headReads).toBe(1);
      expect(project.readLog()).toEqual([
        { path: 'fresh.md', documentPath: 'fresh.md', version: { epoch: 'e1', seq: 1 } },
      ]);
      expect((await execSettled(bash, 'stat -c %s fresh.md')).stdout).toBe('8\n');
    },
  );
});

describe('search pattern size', () => {
  const LIMIT = 16_384;
  const run = (pattern: string, command: string) =>
    runBrainCommand({
      store: memoryStore({ 'a.md': 'start\nend\n', 'pattern.txt': pattern }),
      command,
    });

  test.each([
    ['grep -f pattern.txt a.md', 'bash'],
    ['grep "$(cat pattern.txt)" a.md', 'bash'],
    ['rg -f pattern.txt a.md', 'bash'],
    ['sed -i "s/$(cat pattern.txt)/x/" a.md', 'sed'],
    ['awk -v p="$(cat pattern.txt)" \'$0 ~ p\' a.md', 'awk'],
  ])('%s is refused as exec-budget-exceeded past the limit', async (command, prefix) => {
    const result = await run('q'.repeat(LIMIT + 1), command);
    expect(result.refusal).toMatchObject({
      code: 'exec-budget-exceeded',
      detail:
        '16,384 UTF-16 code units in one regular expression or combined pattern list, before and after translation',
    });
    expect(result.stderr).toBe(
      `${prefix}: regular expression pattern length limit exceeded (${LIMIT})\n`,
    );
    expect(result.stdout).toBe('');
    expect(result.changes).toBeUndefined();
  });

  test.each([
    ['grep', 'grep "$(cat pattern.txt)" a.md; echo after'],
    ['sed', 'sed -i "s/$(cat pattern.txt)/x/" a.md; echo after'],
  ])('a write before a %s refusal is not applied', async (_, refused) => {
    const result = await run('q'.repeat(LIMIT + 1), `echo staged >> a.md; ${refused}`);
    expect(result.refusal).toMatchObject({ code: 'exec-budget-exceeded' });
    expect(result.changes).toBeUndefined();
  });

  test('a pattern at the limit still searches', async () => {
    const result = await run(
      `start|${'q'.repeat(LIMIT - 'start|'.length)}`,
      'grep -cE -f pattern.txt a.md',
    );
    expect(result.refusal).toBeUndefined();
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe('1\n');
    expect(result.exitCode).toBe(0);
  });
});

describe('shell commands behave as bash does', () => {
  const run = (command: string) =>
    runBrainCommand({
      store: memoryStore({
        'a.md': 'one\ntwo\nthree\nfour\n',
        'b.md': 'abcdef',
        '.agents/skills/x/SKILL.md': 'needle\n',
        'plain.md': 'needle\n',
      }),
      command,
    });

  test.each([
    ['ls | tail -n 1', 'plain.md\n'],
    ['cat a.md | tail -n 2', 'three\nfour\n'],
    ['cat a.md | tail -n 2; echo after', 'three\nfour\nafter\n'],
    ['cat a.md | tail -c +5 | head -c 3', 'two'],
    ['tail -c +3 b.md', 'cdef'],
    ['cat b.md | tail -c+3', 'cdef'],
    ['cat b.md | tail --bytes=+3', 'cdef'],
    ['cat a.md | tail --lines=+3', 'three\nfour\n'],
    ['cat a.md | tail -n +3', 'three\nfour\n'],
    ['cat b.md | tail -c 3', 'def'],
    ['grep -rl needle . | sort', '.agents/skills/x/SKILL.md\nplain.md\n'],
    ["sed 's/one/can\\x27t/' a.md | head -n 1", "can't\n"],
    ['cat <(echo a)', 'a\n'],
    ['diff <(echo a) <(echo a) && echo same', 'same\n'],
  ])('%s', async (command, stdout) => {
    const result = await run(command);
    expect(result.refusal).toBeUndefined();
    expect(result.stdout).toBe(stdout);
  });

  test('writing to a path outside the brain is still refused beside /dev/fd', async () => {
    expect((await run('echo x > /tmp/out')).refusal).toMatchObject({ code: 'outside-brain' });
  });
});

describe('rg sizes each file by the text it reads', () => {
  test.each(['rg one fresh.md', 'rg -n one .'])(
    '%s prints the match from a document with no mirror row',
    async (command) => {
      const store = memoryStore({ 'fresh.md': { content: 'one\ntwo\n', mirrored: false } });
      const project = new CrdtFileSystem(store);
      const bash = await createBrainBash(new RefusingBaseFileSystem(store.refusals), project);
      const result = await execSettled(bash, command);
      expect(result).toMatchObject({
        exitCode: 0,
        stdout: command === 'rg -n one .' ? './fresh.md:1:one\n' : 'one\n',
        stderr: '',
      });
    },
  );

  test('rg and stat see the head of a page this connection wrote after its mirror', async () => {
    const store = memoryStore({ 'todo.md': 'first\n' });
    store.editAfterMirror('todo.md', (text) => text.insert(text.length, 'appended\n'));
    store.recordWrite('conn-a', 'todo.md');
    const project = new CrdtFileSystem({
      ...store,
      connection: { id: 'conn-a', views: new ConnectionViews() },
    });
    const bash = await createBrainBash(new RefusingBaseFileSystem(store.refusals), project);
    expect(await execSettled(bash, 'rg appended todo.md')).toMatchObject({
      exitCode: 0,
      stdout: 'appended\n',
      stderr: '',
    });
    expect((await execSettled(bash, 'stat -c %s todo.md')).stdout).toBe('15\n');
  });

  test('rg and stat see the head an exec expects when the mirror is behind it', async () => {
    const store = memoryStore({ 'todo.md': 'first\n' });
    store.editAfterMirror('todo.md', (text) => text.insert(text.length, 'appended\n'));
    const project = new CrdtFileSystem({
      ...store,
      expectedHeads: new Map([[storedDocumentPath('todo.md'), { epoch: 'e1', seq: 2 }]]),
    });
    const bash = await createBrainBash(new RefusingBaseFileSystem(store.refusals), project);
    expect(await execSettled(bash, 'rg appended todo.md')).toMatchObject({
      exitCode: 0,
      stdout: 'appended\n',
      stderr: '',
    });
    expect((await execSettled(bash, 'stat -c %s todo.md')).stdout).toBe('15\n');
  });
});

describe('rg walks the tree without sizing each file', () => {
  const unmirrored = Object.fromEntries(
    Array.from({ length: 30 }, (_, i) => [
      `notes/n${i}.txt`,
      { content: `line ${i}\n`, mirrored: false },
    ]),
  );

  test('rg --files reads no file to list it', async () => {
    const store = memoryStore(unmirrored);

    const result = await runBrainCommand({ store, command: 'rg --files | wc -l' });

    expect(result).toMatchObject({ refusal: undefined, exitCode: 0, stdout: '30\n' });
    expect(store.counts).toMatchObject({ headReads: 0, mirrorReads: 0 });
  });

  test('rg still skips files over a --max-filesize the command names', async () => {
    const store = memoryStore({ 'small.txt': 'abc\n', 'big.txt': 'abcdefghij\n' });

    const result = await runBrainCommand({ store, command: 'rg --max-filesize 5 --files' });

    expect(result).toMatchObject({ exitCode: 0, stdout: 'small.txt\n' });
  });
});

describe('control admission at the composition root', () => {
  test('an in-place local edit re-admits stored controls while a clean append checks only its delta', async () => {
    const original = '# Historical\n\nBefore \u0001 bytes.\n';
    const store = memoryStore({ 'historical.md': original });
    const project = new CrdtFileSystem(store);
    const refusals = store.refusals;
    const bash = await createBrainBash(new RefusingBaseFileSystem(refusals), project);
    const edit = await execSettled(bash, "sed -i 's/Before/After/' historical.md");
    expect(edit.exitCode).not.toBe(0);
    expect(refusals.entries()).toContainEqual(
      expect.objectContaining({ code: 'invalid-markdown-content', path: 'historical.md' }),
    );
    expect(project.stagedChanges().wrote).toEqual([]);
    expect(await project.readFile('historical.md')).toBe(original);
    const append = await execSettled(bash, "printf 'Clean addition.\\n' >> historical.md");
    expect(append.exitCode).toBe(0);
    expect(await project.readFile('historical.md')).toBe(`${original}Clean addition.\n`);
  });
});

describe('containment corpus at the composition root', () => {
  test.each(ESCAPES)('$grammar lands outside the mount over a naive base', async (row) => {
    const naiveBase = new InMemoryFs();
    const project = new CrdtFileSystem({ ...memoryStore(FIXTURE), refusals: new RefusalLog() });

    await execSettled(await createBrainBash(naiveBase, project), row.command);

    await expect(naiveBase.lstat(row.target)).resolves.toBeDefined();
  });

  test.each(ESCAPES)('$grammar is refused whole by the refusing base', async (row) => {
    const result = await runBrainCommand({
      store: memoryStore(FIXTURE),
      command: row.command,
    });

    expect(result.refusal).toMatchObject({
      code: 'outside-brain',
      path: refusedPath(row),
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.changes).toBeUndefined();
  });

  test('the refusing base holds nothing a later read could find', async () => {
    const refusals = new RefusalLog();
    const base = new RefusingBaseFileSystem(refusals);
    const project = new CrdtFileSystem({ ...memoryStore(FIXTURE), refusals });
    const bash = await createBrainBash(base, project);

    for (const row of ESCAPES) await execSettled(bash, row.command);

    for (const row of ESCAPES) {
      await expect(base.exists(row.target)).resolves.toBe(false);
      expect(refusals.entries()).toContainEqual(
        expect.objectContaining({
          code: 'outside-brain',
          path: refusedPath(row),
        }),
      );
    }
    expect(base.getAllPaths()).toEqual([]);
  });

  test.each([
    ['a binary', {}],
    ['an uploading', { state: 'uploading' }],
  ] as const)(
    '%s asset copied or moved out of the mount is refused before it is read',
    async (_kind, asset) => {
      const store = memoryStore(FIXTURE, [], {
        assets: { 'img/l.png': { byteLength: 10, ...asset } },
      });

      for (const [command, target] of [
        ['cp img/l.png /esc-asset-cp', '/esc-asset-cp'],
        ['mv img/l.png ../esc-asset-mv', '/esc-asset-mv'],
      ]) {
        const result = await runBrainCommand({ store, command });

        expect(result.refusal, command).toMatchObject({ code: 'outside-brain', path: target });
        expect(result.assetReads, command).toEqual([]);
        expect(result.filesRead, command).toEqual([]);
        expect(result.changes, command).toBeUndefined();
      }
    },
  );

  test('a write inside the mount still stages under the refusing base', async () => {
    const result = await runBrainCommand({
      store: memoryStore(FIXTURE),
      command: 'echo ok > inside.md && cat inside.md',
    });

    expect(result.refusal).toBeUndefined();
    expect(result.stdout).toBe('ok\n');
    expect(result.changes?.wrote).toEqual([{ path: 'inside.md', op: 'create', bytes: 3 }]);
  });
});

describe('non-ASCII text survives mixed command output', () => {
  test.each([
    ['cat beside grep', 'cat a.md; grep -h ô b.md', 'Rhône\ncafé ô\n'],
    ['cat beside a wide character', "cat a.md; echo '—'", 'Rhône\n—\n'],
    ['cut beside sed', 'cut -c1-4 a.md; sed -n 1p b.md', 'Rhôn\ncafé ô\n'],
  ])('%s', async (_, command, stdout) => {
    const result = await runBrainCommand({
      store: memoryStore({ 'a.md': 'Rhône\n', 'b.md': 'café ô\n' }),
      command,
    });
    expect(result.stdout).toBe(stdout);
  });
});

describe('pages and assets come from one registry read per command', () => {
  test('a compound command over pages and assets reads the folder graph and the catalog once each', async () => {
    const store = memoryStore({ 'notes.md': '# Notes\n', 'img/readme.md': 'r\n' }, [], {
      assets: {
        'img/logo.png': { byteLength: 4 },
        'img/photo.png': { byteLength: 3, state: 'uploading' },
      },
    });

    const result = await runBrainCommand({
      store,
      command: "ls -R; find . -name '*.png'; stat img/logo.png; ls -l img; du -a .; cat notes.md",
    });

    expect(result.refusal).toBeUndefined();
    expect(result.stdout).toContain('./img/photo.png\n');
    expect(store.calls).toMatchObject({ catalogSnapshot: 1, folderGraph: 1 });

    await runBrainCommand({ store, command: 'ls img' });
    expect(store.calls).toMatchObject({ catalogSnapshot: 2, folderGraph: 2 });
  });
});

describe('searching uploads skips the fetch only for files whose stored type rules out text', () => {
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
  const text = (content: string) => ({
    byteLength: new TextEncoder().encode(content).byteLength,
    content,
  });
  const assets = {
    'media/shot.png': { byteLength: pngBytes.byteLength, bytes: pngBytes },
    'media/clip.mp4': { byteLength: 12 },
    'media/song.mp3': { byteLength: 12 },
    'media/paper.pdf': { byteLength: 12 },
    'media/bundle.zip': { byteLength: 12 },
    'data/notes.txt': text('hello from txt\n'),
    'data/row.json': text('{"say":"hello"}\n'),
    'data/table.csv': text('a,hello,b\n'),
    'data/logo.svg': text('<svg><!-- hello --></svg>'),
  };

  test('grep -r reads no bytes from PNGs or PDFs and still finds every text match', async () => {
    const store = memoryStore({ 'page.md': 'hello page\n' }, [], { assets });

    const result = await runBrainCommand({ store, command: 'grep -rl hello .' });

    expect(result.refusal).toBeUndefined();
    expect(result.stdout.split('\n').filter(Boolean).sort()).toEqual([
      'data/logo.svg',
      'data/notes.txt',
      'data/row.json',
      'data/table.csv',
      'page.md',
    ]);
    expect([...store.assetHeadReads].sort()).toEqual([
      'data/logo.svg',
      'data/notes.txt',
      'data/row.json',
      'data/table.csv',
      'media/bundle.zip',
      'media/clip.mp4',
      'media/song.mp3',
    ]);
    expect(
      result.assetReads
        .filter((note) => note.outcome === 'binary')
        .map((note) => note.path)
        .sort(),
    ).toEqual([
      'media/bundle.zip',
      'media/clip.mp4',
      'media/paper.pdf',
      'media/shot.png',
      'media/song.mp3',
    ]);
  });

  test('a text upload stored under the binary type its first bytes sniff as is still found by grep and read by cat', async () => {
    const csv = 'BMI,weight,height\nhello,70,180\n';
    const bytes = new TextEncoder().encode(csv);
    const ext = await assetClassOfBytes(bytes);
    expect(ext).toBe('bmp');
    const store = memoryStore({}, [], {
      assets: { 'data/bmi.csv': { byteLength: bytes.byteLength, bytes, ext } },
    });

    const grep = await runBrainCommand({ store, command: 'grep -rl hello .' });
    const cat = await runBrainCommand({ store, command: 'cat data/bmi.csv' });

    expect(grep.stdout.split('\n').filter(Boolean)).toEqual(['data/bmi.csv']);
    expect(cat.stdout).toBe(csv);
  });

  test('a binary upload skipped without a fetch keeps the same binary note', async () => {
    const store = memoryStore({}, [], { assets });

    const result = await runBrainCommand({ store, command: 'cat media/shot.png' });

    expect(store.assetHeadReads).toEqual([]);
    expect(result.assetReads).toEqual([
      { path: 'media/shot.png', outcome: 'binary', type: 'image/png', size: pngBytes.byteLength },
    ]);
    expect(result.stderr).toContain(
      'cat: media/shot.png: binary file, not readable as text (see filesRead)',
    );
  });

  test('an empty upload of a binary type reads as empty text', async () => {
    const store = memoryStore({}, [], { assets: { 'media/empty.pdf': { byteLength: 0 } } });

    const result = await runBrainCommand({ store, command: 'cat media/empty.pdf' });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('');
    expect(result.assetReads.filter((note) => note.outcome === 'binary')).toEqual([]);
  });
});

describe('reading assets never refuses the command', () => {
  const png = (byteLength = 10) => ({ byteLength, contentType: 'image/png' });
  const pages = { 'a.md': 'foo here\n', 'notes/b.md': 'nothing\n' };

  function run(command: string, extra: Parameters<typeof memoryStore>[2] = {}) {
    return runBrainCommand({
      store: memoryStore(pages, [], {
        assets: { 'img/x.png': png(), 'b.png': png(20), 'img/doc.pdf': { byteLength: 30 } },
        ...extra,
      }),
      command,
    });
  }

  test('a compound that reads a binary file keeps its writes, its output and names the file', async () => {
    const result = await run(
      'echo kept > kept.md; cat img/x.png; grep -r foo .; echo after > after.md',
    );

    expect(result.refusal).toBeUndefined();
    expect(result.stdout).toBe('a.md:foo here\n');
    expect(result.changes?.wrote.map((entry) => entry.path)).toEqual(['kept.md', 'after.md']);
    expect(result.assetReads).toEqual([
      { path: 'img/x.png', outcome: 'binary', type: 'image/png', size: 10 },
      { path: 'b.png', outcome: 'binary', type: 'image/png', size: 20 },
      { path: 'img/doc.pdf', outcome: 'binary', type: 'application/pdf', size: 30 },
    ]);
    expect(result.filesRead).toEqual([
      {
        path: 'img/x.png',
        type: 'image/png',
        size: 10,
        stored: { leaf: 'assets/img/x.png', ext: 'png' },
      },
    ]);
  });

  test.each([
    ['cat *', 1, 'foo here\n', ['b.png']],
    ['grep -r foo .', 2, 'a.md:foo here\n', ['b.png', 'img/doc.pdf', 'img/x.png']],
    ['rg foo', 2, 'a.md:1:foo here\n', ['b.png', 'img/doc.pdf', 'img/x.png']],
  ])(
    '%s keeps the page output, notes the binary files it met and lists none as files read',
    async (command, exitCode, stdout, met) => {
      const result = await run(command);

      expect(result).toMatchObject({ refusal: undefined, exitCode, stdout, filesRead: [] });
      expect(result.assetReads.map((note) => note.path).sort()).toEqual(met);
      if (command === 'cat *')
        expect(result.stderr).toContain('cat: b.png: binary file, not readable as text\n');
    },
  );

  test.each([
    ['cat img/x.png', 'stderr', 'cat: img/x.png'],
    ['head img/x.png', 'stderr', 'head: img/x.png'],
    ['tail img/x.png', 'stderr', 'tail: img/x.png'],
    ['wc -c img/x.png', 'stderr', 'wc: img/x.png'],
    ['grep foo img/x.png', 'stderr', 'grep: img/x.png'],
    ['sed -n 1p img/x.png', 'stderr', 'sed: img/x.png'],
    ['awk 1 img/x.png', 'stderr', 'awk: img/x.png'],
    ['sort img/x.png', 'stderr', 'sort: img/x.png'],
    ['cut -c1 img/x.png', 'stderr', 'cut: img/x.png'],
    ['od -c img/x.png', 'stderr', 'od: img/x.png'],
    ['strings img/x.png', 'stderr', 'strings: img/x.png'],
    ['base64 img/x.png', 'stderr', 'base64: img/x.png'],
    ['diff img/x.png a.md', 'stderr', 'diff: img/x.png'],
    ['jq . img/x.png', 'stderr', 'jq: img/x.png'],
    ['tr a b < img/x.png', 'stderr', 'bash: img/x.png'],
    ['nl img/x.png', 'stderr', 'nl: img/x.png'],
    ['rev img/x.png', 'stderr', 'rev: img/x.png'],
    ['md5sum img/x.png', 'stdout', 'md5sum: img/x.png'],
    ['sha256sum img/x.png', 'stdout', 'sha256sum: img/x.png'],
    ['file img/x.png', 'stdout', 'img/x.png'],
    ['cd img && cat x.png', 'stderr', 'cat: x.png'],
  ] as const)(
    '%s says the named file is binary instead of missing',
    async (command, stream, shown) => {
      const result = await run(command);

      expect(result.refusal).toBeUndefined();
      expect(result.exitCode).not.toBe(0);
      expect(result[stream]).toContain(
        `${shown}: binary file, not readable as text (see filesRead)`,
      );
      expect(`${result.stdout}${result.stderr}`).not.toMatch(
        /No such file or directory|EACCES|cannot open/,
      );
    },
  );

  test.each([
    ['grep -r foo img', ['grep: img/x.png', 'grep: img/doc.pdf']],
    ['cd img && grep -r foo .', ['grep: x.png', 'grep: doc.pdf']],
    ['cd img && cat *.png', ['cat: x.png']],
    ['rg foo img', ['rg: img/x.png', 'rg: img/doc.pdf']],
    ['cd img && rg foo', ['rg: x.png', 'rg: doc.pdf']],
  ] as const)(
    '%s says each binary file it met is binary, from any directory',
    async (command, shown) => {
      const result = await run(command);

      for (const line of shown)
        expect(result.stderr).toContain(`${line}: binary file, not readable as text\n`);
      expect(result.stderr).not.toMatch(/No such file or directory|Unable to read file/);
    },
  );

  test('a missing file whose name a named binary also ends in still reads as No such file or directory', async () => {
    const result = await run('cat img/x.png; cd notes && cat x.png');

    expect(result.stderr).toContain('cat: x.png: No such file or directory\n');
    expect(result.stderr).not.toContain('cat: x.png: binary file');
  });

  test('a missing file whose path ends in a binary upload’s whole path still reads as No such file or directory', async () => {
    const result = await run('cat img/*.png; cd other/brain/img; cat x.png');

    expect(result.assetReads.map((read) => read.path)).toEqual(['img/x.png']);
    expect(result.stderr).toContain('cat: x.png: No such file or directory\n');
    expect(result.stderr).not.toContain('cat: x.png: binary file');
  });

  test('relative names on both streams agree with a linear scan of matching asset reasons', async () => {
    const binary = 'binary file, not readable as text';
    const pending = 'upload not finished yet';
    const reasons = new Map([
      ['root.png', binary],
      ['a/same.png', binary],
      ['b/same.png', binary],
      ['a/dir/mix.png', binary],
      ['b/dir/mix.png', pending],
      ['c/dir/mix.png', binary],
      ['c/é.png', pending],
      ['深/🍎.png', binary],
    ]);
    const assets = Object.fromEntries(
      [...reasons].map(([path, reason]) => [
        path,
        reason === binary ? png() : { byteLength: 10, state: 'uploading' as const },
      ]),
    );
    const names = [
      'same.png',
      './same.png',
      'other/../same.png',
      '../../same.png',
      '..//./../same.png',
      'mix.png',
      'dir/mix.png',
      '../b/dir/mix.png',
      'brain/root.png',
      '../root.png',
      'same.png/',
      '..',
      '../',
      '../..',
      'ame.png',
      'SAME.png',
      'é.png',
      'e\u0301.png',
      '🍎.png',
      '../深/🍎.png',
      'missing.png',
    ];
    const missing = 'No such file or directory';
    const stdin = names.map((name) => `md5sum: ${name}: ${missing}\n`).join('');
    const expected = names
      .map((name) => {
        const tail = posix.normalize(name).replace(/^(?:\.\.\/)+/, '');
        const found = new Set<string>();
        for (const [path, reason] of reasons) {
          if (path === tail || path.endsWith(`/${tail}`)) found.add(reason);
        }
        return `md5sum: ${name}: ${found.size === 1 ? [...found][0] : missing}\n`;
      })
      .join('');

    for (const stream of ['stdout', 'stderr'] as const) {
      const result = await runBrainCommand({
        store: memoryStore({}, [], { assets }),
        command: `cat *.png */*.png */*/*.png 2>/dev/null; cat${stream === 'stderr' ? ' >&2' : ''}`,
        stdin,
      });
      expect(result.assetReads.map((note) => note.path).sort()).toEqual([...reasons.keys()].sort());
      expect(result.filesRead).toEqual([]);
      expect(result[stream]).toBe(expected);
    }
  });

  test('a replaced asset keeps its first explanation and filesRead hint', async () => {
    const result = await run(
      'cat img/x.png; mv img/x.png old.png; mv up/new.png img/x.png; cat img/x.png; cat x.png; cd notes; f=../x.png; cat "$f"',
      { assets: { 'img/x.png': png(), 'up/new.png': { byteLength: 10, state: 'uploading' } } },
    );
    expect(result.assetReads.map(({ path, outcome }) => ({ path, outcome }))).toEqual([
      { path: 'img/x.png', outcome: 'binary' },
      { path: 'img/x.png', outcome: 'not-ready' },
    ]);
    expect(result.stderr).toBe(
      'cat: img/x.png: binary file, not readable as text (see filesRead)\n'.repeat(2) +
        'cat: x.png: No such file or directory\n' +
        'cat: ../x.png: binary file, not readable as text (see filesRead)\n',
    );
  });

  test('only a single named and listed operand carries its explanation after a directory change', async () => {
    const assets = { 'img/x.png': png(), 'up/x.png': png() };
    const single = await run('cat img/x.png 2>/dev/null; cd img; cat *.png', { assets });
    expect(single.stderr).toBe('cat: x.png: binary file, not readable as text (see filesRead)\n');
    const shared = await run('cat img/x.png up/x.png 2>/dev/null; cd img; cat *.png', { assets });
    expect(shared.stderr).toBe('cat: x.png: No such file or directory\n');
    const unlisted = await run('cat missing/x.png 2>/dev/null; cd img; cat *.png', { assets });
    expect(unlisted.stderr).toBe('cat: x.png: No such file or directory\n');
    const absolute = await run('cat img/*.png 2>/dev/null; f=/missing/x.png; cat "$f"', { assets });
    expect(absolute.stderr).toBe('cat: /missing/x.png: No such file or directory\n');
  });

  test('a relative name explained after a directory change counts toward the output limit', async () => {
    const missing = 'cat: x.png: No such file or directory\n';
    const stdin = 'x'.repeat(512 * 1024 - missing.length);
    const result = await runBrainCommand({
      store: memoryStore(pages, [], { assets: { 'img/x.png': png() } }),
      command: 'echo edit >> a.md; cat; cd img; cat *.png',
      stdin,
    });
    expect(result.stdout.length + missing.length).toBe(512 * 1024);
    expect(result.stderr).toBe('cat: x.png: binary file, not readable as text\n');
    expect(result.refusal).toMatchObject({ code: 'output-too-large' });
    expect(result.changes).toBeUndefined();
  });

  test('a printed name that two uploads with different reasons end in is left as printed', async () => {
    const result = await run('cd img && cat *.png; cd ../up && cat *.png', {
      assets: { 'img/x.png': png(), 'up/x.png': { byteLength: 10, state: 'uploading' } },
    });

    expect(result.assetReads.map((read) => read.path).sort()).toEqual(['img/x.png', 'up/x.png']);
    expect(result.stderr).toBe(
      'cat: x.png: No such file or directory\ncat: x.png: No such file or directory\n',
    );
  });

  test('a missing file beside a binary one still reads as No such file or directory', async () => {
    const result = await run('cat img/x.png x.png; cat img/missing.png');

    expect(result.stderr).toBe(
      [
        'cat: img/x.png: binary file, not readable as text (see filesRead)',
        'cat: x.png: No such file or directory',
        'cat: img/missing.png: No such file or directory',
        '',
      ].join('\n'),
    );
  });

  test.each([
    ['uploading', 'upload not finished yet'],
    ['unfinished', 'upload stopped, upload the file again'],
  ] as const)('reading an upload that is %s says so', async (state, reason) => {
    const result = await run('cat img/up.png; head img/up.png', {
      assets: { 'img/up.png': { byteLength: 10, state } },
    });

    expect(result.refusal).toBeUndefined();
    expect(result.stderr).toBe(`cat: img/up.png: ${reason}\nhead: img/up.png: ${reason}\n`);
  });

  test.each([
    ['uploading', 'upload not finished yet'],
    ['unfinished', 'upload stopped, upload the file again'],
  ] as const)('copying an upload that is %s says so', async (state, reason) => {
    const result = await run('cp img/up.png c.png; cd img && cp up.png ../d.png', {
      assets: { 'img/up.png': { byteLength: 10, state } },
    });

    expect(result.refusal).toBeUndefined();
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe(`cp: img/up.png: ${reason}\ncp: up.png: ${reason}\n`);
  });

  test('ls -l, stat, find, du, mv, cp and rm over binary files note nothing', async () => {
    const result = await run(
      "ls -l img; stat img/x.png; find . -name '*.png'; du -a .; cp b.png c.png; mv img/x.png img/z.png && rm img/z.png",
    );

    expect(result.refusal).toBeUndefined();
    expect(result.stdout).toMatch(/-rw-r--r-- .* 10 .* x\.png\n/);
    expect(result.assetReads).toEqual([]);
    expect(result.filesRead).toEqual([]);
  });

  test.each([
    'cat img/x.png',
    'cat ./img/x.png img/x.png',
    'cat /brain/img/x.png',
    'cat "img/x.png" | wc -c',
    'cat < img/x.png',
    'sed -i s/a/b/ img/x.png',
    'cd notes && cat ../img/x.png',
    'cd img && cat x.png',
    'cat img/x.png # the logo',
  ])('%s names img/x.png as a file read and gives the shell none of its bytes', async (command) => {
    const result = await run(command);

    expect(result.refusal).toBeUndefined();
    expect(result.stdout.replace(/\s/g, '')).toMatch(/^0?$/);
    expect(result.changes?.wrote).toEqual([]);
    expect(result.filesRead).toEqual([
      {
        path: 'img/x.png',
        type: 'image/png',
        size: 10,
        stored: { leaf: 'assets/img/x.png', ext: 'png' },
      },
    ]);
  });

  test.each(['f=img/x.png; cat $f', 'cat img/*.png', "cat img/x.png; cat <<'EOF'\n${\nEOF"])(
    '%s reads img/x.png without naming it literally, so files read stays empty',
    async (command) => {
      const result = await run(command);

      expect(result.assetReads.map((note) => note.path)).toContain('img/x.png');
      expect(result.filesRead).toEqual([]);
    },
  );

  test('binary reads spend no read budget', async () => {
    const assets = Object.fromEntries(
      ['a', 'b', 'c', 'd', 'e'].map((name) => [`${name}.png`, png()]),
    );

    const result = await runBrainCommand({
      store: memoryStore({}, [], { assets }),
      command: 'cat a.png b.png c.png d.png e.png',
      readBudget: { files: 2, bytes: 1024 },
    });

    expect(result.refusal).toBeUndefined();
    expect(result.filesRead).toHaveLength(5);
  });

  test('rg over many large binary files does not abort the script', async () => {
    const assets = Object.fromEntries(
      Array.from({ length: 13 }, (_, index) => [`big/${index}.png`, png(20 * 1024 * 1024)]),
    );

    const result = await runBrainCommand({
      store: memoryStore(pages, [], { assets }),
      command: 'rg foo | cat; ls -l big/0.png; echo after',
    });

    expect(result.refusal).toBeUndefined();
    expect(result.exitCode).not.toBe(126);
    expect(result.stdout).toMatch(/^a\.md:1:foo here\n-rw-r--r-- .* 20971520 .*0\.png\nafter\n$/);
    expect(result.assetReads).toHaveLength(13);
  });
});

describe('a refused write fails the whole command', () => {
  test('a sed program-string write outside the brain fails a command the shell exits 0 on', async () => {
    const result = await runBrainCommand({
      store: memoryStore({}),
      command: "echo x > a.md && sed -n 'w ../../x' a.md && echo ok",
    });

    expect(result.refusal).toMatchObject({ code: 'outside-brain', path: '/x' });
    expect(result.exitCode).not.toBe(0);
    expect(result.changes).toBeUndefined();
  });

  test('a write into an unmounted home skills directory is outside the brain', async () => {
    const result = await runBrainCommand({
      store: memoryStore(FIXTURE),
      command: 'mkdir -p ~/.claude/skills/x && cp a.md ~/.claude/skills/x/SKILL.md',
    });

    expect(result.refusal).toMatchObject({ code: 'outside-brain' });
    expect(result.changes).toBeUndefined();
  });
});

describe('paths outside the mount read as absent', () => {
  test('reading an unmounted path reports no such file and records no refusal', async () => {
    const result = await runBrainCommand({
      store: memoryStore(FIXTURE),
      command: 'cat /etc/passwd; cat ~/.claude/skills/x/SKILL.md; cd ~',
    });

    expect(result.stderr).toBe(
      'cat: /etc/passwd: No such file or directory\n' +
        'cat: <path>: No such file or directory\n' +
        'bash: cd: /home/agent: No such file or directory\n',
    );
    expect(result.refusal).toBeUndefined();
  });

  const PREVIOUS_MOUNT_HINT =
    ' (the brain is at /brain, the folder earlier releases called /project: use /brain instead)';

  test.each([
    ['cat /project/a.md', 'cat: /project/a.md: No such file or directory'],
    ['ls /project', 'ls: /project: No such file or directory'],
    ['cd /project/notes', 'bash: cd: /project/notes: No such file or directory'],
  ])(
    'a missed read by `%s` under /project, the folder earlier releases used, points at /brain',
    async (command, missed) => {
      const result = await runBrainCommand({ store: memoryStore(FIXTURE), command });

      expect(result.stderr.split('\n').filter((line) => line !== '')).toEqual([
        `${missed}${PREVIOUS_MOUNT_HINT}`,
      ]);
      expect(result.refusal).toBeUndefined();
    },
  );

  test('a command missing several /project paths gets the pointer to /brain once, on its first such miss', async () => {
    const result = await runBrainCommand({
      store: memoryStore(FIXTURE),
      command: 'cat /etc/passwd; cat /project/a.md; ls /project; cd /project/notes; cat a.md',
    });

    expect(result.stderr.split('\n').filter((line) => line !== '')).toEqual([
      'cat: /etc/passwd: No such file or directory',
      `cat: /project/a.md: No such file or directory${PREVIOUS_MOUNT_HINT}`,
      'ls: /project: No such file or directory',
      'bash: cd: /project/notes: No such file or directory',
    ]);
    expect(result.refusal).toBeUndefined();
  });

  test('/dev/null discards writes and reads empty', async () => {
    const result = await runBrainCommand({
      store: memoryStore(FIXTURE),
      command: 'grep alpha a.md > /dev/null && echo found; echo x >> /dev/null; cat /dev/null',
    });

    expect(result).toMatchObject({ stdout: 'found\n', exitCode: 0, refusal: undefined });
    expect(result.changes?.wrote).toEqual([]);
  });
});

describe('working directory', () => {
  test('defaults to the brain root', async () => {
    const result = await runBrainCommand({ store: memoryStore(FIXTURE), command: 'pwd; ls' });

    expect(result).toMatchObject({
      stdout: '/brain\na.md\ndot.sh\nnotes\nsource.sh\n',
      cwd: '/brain',
    });
  });

  test.each(['notes', '/brain/notes', './notes/'])('%s resolves inside the brain', async (cwd) => {
    const result = await runBrainCommand({
      store: memoryStore(FIXTURE),
      command: 'pwd && cat ../a.md',
      cwd,
    });

    expect(result).toMatchObject({
      stdout: '/brain/notes\nalpha\n',
      exitCode: 0,
      cwd: '/brain/notes',
    });
  });

  test.each([
    ['..', 'outside-brain', '/'],
    ['/etc', 'outside-brain', '/etc'],
    ['/project-evil', 'outside-brain', '/project-evil'],
    ['missing', 'cwd-not-found', '/brain/missing'],
    ['a.md', 'cwd-not-found', '/brain/a.md'],
  ])('a cwd of %s that is not a project folder is refused as %s', async (cwd, code, path) => {
    const result = await runBrainCommand({
      store: memoryStore(FIXTURE),
      command: 'echo ran > ran.md',
      cwd,
    });

    expect(result).toMatchObject({
      stdout: '',
      exitCode: 1,
      refusal: { code, op: 'cd', path },
      changes: undefined,
    });
  });
});

describe('construction configuration', () => {
  test('the registered command set is exactly the intended list', async () => {
    const universe = [
      ...new Set([
        ...getCommandNames(),
        ...getNetworkCommandNames(),
        'python3',
        'python',
        'node',
        'js-exec',
        'tar',
        'yq',
        'xan',
        'sqlite3',
        'patch',
        'wget',
      ]),
    ];
    const store = memoryStore({});
    const result = await runBrainCommand({
      store,
      command: universe
        .map((name) => `type ${name} >/dev/null 2>/dev/null && echo ${name}`)
        .join('; '),
    });

    expect(result.stdout.trim().split('\n').sort()).toEqual([...BRAIN_COMMANDS].sort());
  });

  test('network, python and javascript commands are unavailable', async () => {
    const result = await runBrainCommand({
      store: memoryStore(FIXTURE),
      command:
        'curl https://example.com; python3 -c 1; node -e 1; js-exec 1; tar -cf x.tar a.md; patch a.md',
    });

    expect(result.stderr.match(/command not (found|available)/g)).toHaveLength(6);
    expect(result.changes?.wrote).toEqual([]);
  });

  test('HOME points at a path with no mount', async () => {
    const result = await runBrainCommand({ store: memoryStore({}), command: 'echo $HOME' });

    expect(result.stdout).toBe('/home/agent\n');
  });
});

describe('per-call limits', () => {
  const MIB_TEXT = `${'x'.repeat(99)}\n`.repeat(10_486);

  test.each([
    ['under', 4 * 1024 * 1024 - 1, false],
    ['over', 4 * 1024 * 1024 + 1, true],
  ] as const)(
    'redirected output %s 8 MiB is bounded across the whole call',
    async (_side, bytes, refused) => {
      const result = await runBrainCommand({
        store: memoryStore({ 'payload.txt': 'x'.repeat(bytes) }),
        command: 'cat payload.txt > first.txt; cat payload.txt > second.txt',
      });
      if (refused) {
        expect(result.refusal).toMatchObject({ code: 'output-too-large' });
        expect(result.changes).toBeUndefined();
      } else {
        expect(result.exitCode).toBe(0);
        expect(result.refusal).toBeUndefined();
        expect(result.changes?.wrote.map((entry) => entry.path)).toEqual([
          'first.txt',
          'second.txt',
        ]);
      }
    },
  );

  test.each([
    ['one redirect', 'cat > big.bin', 9, 'big.bin'],
    [
      'an append after a smaller write',
      'cat > big.bin && cp big.bin p && cat p >> big.bin',
      6.5,
      'big.bin',
    ],
    [
      'a redirect in a subfolder after cd',
      'mkdir -p out && cd out && cat > big.bin',
      9,
      'out/big.bin',
    ],
  ] as const)(
    'a write over 8 MiB through %s is refused naming the file it was writing',
    async (_shape, command, mib, path) => {
      const result = await runBrainCommand({
        store: memoryStore({}),
        command,
        stdin: 'q'.repeat(mib * 1024 * 1024),
      });

      expect(result.refusal).toMatchObject({ code: 'output-too-large', path });
      expect(result.changes).toBeUndefined();
    },
  );

  test.each([
    ['a pipe', 'cat payload.txt | wc -c'],
    ['a redirect out of the brain', 'cat payload.txt > /dev/null'],
    ['a pipe after a finished write', 'echo x > a.md; cat payload.txt | wc -c'],
    [
      'a pipe after a file is created without a redirect',
      'touch made.txt; cat payload.txt | wc -c',
    ],
    ['a pipe after an empty redirect', ': > log.md; cat payload.txt | wc -c'],
    ['output after an empty redirect', ': > log.md; cat payload.txt'],
  ] as const)('more than 8 MiB through %s is refused naming no file', async (_shape, command) => {
    const result = await runBrainCommand({
      store: memoryStore({ 'payload.txt': 'x'.repeat(9 * 1024 * 1024) }),
      command,
    });

    expect(result.refusal).toMatchObject({ code: 'output-too-large', path: '' });
  });

  test('output over 512 KiB fails the whole command and stages nothing', async () => {
    const result = await runBrainCommand({
      store: memoryStore({ 'big.txt': MIB_TEXT, 'a.md': 'alpha\n' }),
      command: 'echo x >> a.md; cat big.txt',
    });

    expect(result.refusal).toMatchObject({ code: 'output-too-large' });
    expect(result.exitCode).not.toBe(0);
    expect(result.changes).toBeUndefined();
  });

  test('output over 512 KiB after an empty redirect is refused naming no file', async () => {
    const result = await runBrainCommand({
      store: memoryStore({ 'big.txt': MIB_TEXT }),
      command: ': > log.md; grep -r x .',
    });

    expect(result.refusal).toMatchObject({ code: 'output-too-large', path: '' });
  });

  test('read explanations that lengthen the output past 512 KiB fail the whole command', async () => {
    const names = Array.from({ length: 200 }, (_, index) => `img/${index}.png`);
    const pages = { 'big.txt': `${'x'.repeat(99)}\n`.repeat(5130), 'a.md': 'alpha\n' };
    const command = `echo x >> a.md; cat big.txt ${names.join(' ')}`;
    const binary = Object.fromEntries(
      names.map((name) => [name, { byteLength: 3, contentType: 'image/png' }]),
    );

    const missing = await runBrainCommand({ store: memoryStore(pages), command });
    expect(missing.refusal).toBeUndefined();

    const result = await runBrainCommand({
      store: memoryStore(pages, [], { assets: binary }),
      command,
    });
    expect(result.refusal).toMatchObject({ code: 'output-too-large' });
    expect(result.changes).toBeUndefined();
  });

  test('shell output over 512 KiB fails even when read explanations would shorten it', async () => {
    const names = Array.from({ length: 300 }, (_, index) => `img/${index}.png`);
    const stderr = names.map((name) => `cat: ${name}: No such file or directory\n`).join('');
    const pages = {
      'big.txt': `${'x'.repeat(512 * 1024 - stderr.length)}\n`,
      'a.md': 'alpha\n',
    };
    const command = `echo x >> a.md; cat big.txt ${names.join(' ')}`;
    const uploading = Object.fromEntries(
      names.map((name) => [name, { byteLength: 3, state: 'uploading' as const }]),
    );

    const missing = await runBrainCommand({ store: memoryStore(pages), command });
    expect(missing.refusal).toMatchObject({ code: 'output-too-large' });

    const result = await runBrainCommand({
      store: memoryStore(pages, [], { assets: uploading }),
      command,
    });
    expect(result.refusal).toMatchObject({ code: 'output-too-large' });
    expect(result.changes).toBeUndefined();
  });

  const MENTIONING_PAGES = Object.fromEntries(
    Array.from({ length: 400 }, (_, page) => [
      `docs/${String(page).padStart(3, '0')}.md`,
      Array.from(
        { length: 200 },
        (_, line) => `line ${line} of page ${page} names an agent\n`,
      ).join(''),
    ]),
  );

  test.each(['grep', 'egrep', 'fgrep'])(
    '%s -rn piped into head stops reading pages once head has its lines',
    async (grep) => {
      const store = memoryStore(MENTIONING_PAGES, ['docs']);
      const result = await runBrainCommand({
        store,
        command: `${grep} -rn agent docs | head -3`,
      });

      expect(result.refusal).toBeUndefined();
      expect(result.stdout.split('\n').filter(Boolean)).toHaveLength(3);
      expect(store.counts.mirrorReads).toBeLessThan(100);
    },
  );

  test.each([
    ['grep -rl agent docs | wc -l', '400'],
    ['grep -rn agent docs | wc -l', '80000'],
  ])('%s still reads every page', async (command, count) => {
    const store = memoryStore(MENTIONING_PAGES, ['docs']);
    const result = await runBrainCommand({ store, command });

    expect(result.stdout.trim()).toBe(count);
    expect(store.counts.mirrorReads).toBe(400);
  });

  test('a streamed grep pipeline is still bounded by the per-call output limit', async () => {
    const result = await runBrainCommand({
      store: memoryStore(MENTIONING_PAGES, ['docs']),
      command: 'grep -rn agent docs | cat',
    });

    expect(result.refusal).toMatchObject({ code: 'output-too-large' });
    expect(result.changes).toBeUndefined();
  });

  function mibPages(count: number): Record<string, string> {
    const line = (row: number) => `row ${row} the quick brown fox jumps over agent notes\n`;
    const page = (offset: number) => {
      const rows: string[] = [];
      for (let row = 0, bytes = 0; bytes < 1024 * 1024; row++) {
        rows.push(line(row + offset));
        bytes += rows[rows.length - 1]?.length ?? 0;
      }
      return rows.join('');
    };
    return Object.fromEntries(
      Array.from({ length: count }, (_, index) => [`big/${index}.md`, page(index)]),
    );
  }

  function steppingClock(msPerMiB: number): SearchClock {
    let now = 0;
    return new SearchClock(1000, {
      now: () => now,
      turn: async () => {
        now += msPerMiB;
      },
    });
  }

  test.each(["grep -rcE 'qu.*k.*fox.*n' big", "rg -c 'qu.*k.*fox.*n' big"])(
    '%s past the search time budget is refused after scanning fewer files',
    async (command) => {
      const store = memoryStore(mibPages(16), ['big']);
      const result = await runBrainCommand({ store, command, searchClock: steppingClock(200) });

      expect(result.refusal).toMatchObject({ code: 'exec-budget-exceeded' });
      expect(result.exitCode).not.toBe(0);
      expect(result.changes).toBeUndefined();
      expect(result.stdout.split('\n').filter(Boolean).length).toBeLessThan(16);
    },
  );

  const SMALL_PAGES = Object.fromEntries(
    Array.from({ length: 120 }, (_, page) => [`many/${page}.md`, 'an agent line\n'.repeat(8000)]),
  );

  test('a grep refused for time reads no page of a later batch', async () => {
    const store = memoryStore(SMALL_PAGES, ['many']);
    const result = await runBrainCommand({
      store,
      command: 'grep -rc agent many',
      searchClock: steppingClock(2000),
    });

    expect(result.refusal).toMatchObject({ code: 'exec-budget-exceeded' });
    expect(store.counts.mirrorReads).toBeLessThanOrEqual(50);
  });

  test('a grep over text files refused for time reads no file of a later batch', async () => {
    const assets = Object.fromEntries(
      Object.entries(SMALL_PAGES).map(([path, text]) => {
        const bytes = new TextEncoder().encode(text);
        return [
          path.replace(/\.md$/, '.txt'),
          { byteLength: bytes.byteLength, bytes, contentType: 'text/plain' },
        ];
      }),
    );
    const store = memoryStore({}, ['many'], { assets });
    const result = await runBrainCommand({
      store,
      command: 'grep -rc agent many',
      searchClock: steppingClock(2000),
    });

    expect(result.refusal).toMatchObject({ code: 'exec-budget-exceeded' });
    expect(result.changes).toBeUndefined();
    expect(store.calls.assetReads).toBeLessThanOrEqual(50);
  });

  function walkedTextFiles() {
    const bytes = new TextEncoder().encode('plain text\n');
    return memoryStore({}, ['many'], {
      assets: Object.fromEntries(
        Array.from({ length: 200 }, (_, file) => [
          `many/${file % 40}/${file}.txt`,
          { byteLength: bytes.byteLength, bytes, contentType: 'text/plain' },
        ]),
      ),
    });
  }

  function tickingClock(msPerReading: number): SearchClock {
    let now = 0;
    return new SearchClock(1000, {
      now: () => {
        now += msPerReading;
        return now;
      },
      turn: async () => {},
    });
  }

  test.each([
    ['refused', 50, { code: 'exec-budget-exceeded' }],
    ['answered', 1, undefined],
  ] as const)(
    'an rg --files walk past or under the search time budget is %s, though it reads no file',
    async (_case, msPerReading, refusal) => {
      const store = walkedTextFiles();
      const result = await runBrainCommand({
        store,
        command: 'rg --files many',
        searchClock: tickingClock(msPerReading),
      });

      expect(result.refusal).toEqual(
        refusal === undefined ? undefined : expect.objectContaining(refusal),
      );
      expect(store.calls.assetReads).toBe(0);
      if (refusal === undefined)
        expect(result.stdout.split('\n').filter(Boolean)).toHaveLength(200);
    },
  );

  test('find walks the same tree on a spent search clock', async () => {
    const result = await runBrainCommand({
      store: walkedTextFiles(),
      command: 'find many -type f',
      searchClock: tickingClock(50),
    });

    expect(result.refusal).toBeUndefined();
    expect(result.stdout.split('\n').filter(Boolean)).toHaveLength(200);
  });

  test('a grep under the search time budget succeeds', async () => {
    const result = await runBrainCommand({
      store: memoryStore(mibPages(4), ['big']),
      command: 'grep -rc agent big',
      searchClock: steppingClock(200),
    });

    expect(result.refusal).toBeUndefined();
    expect(result.stdout.split('\n').filter(Boolean)).toHaveLength(4);
  });

  const LARGE_MENTIONING_PAGES = Object.fromEntries(
    Array.from({ length: 200 }, (_, page) => [
      `docs/${String(page).padStart(3, '0')}.md`,
      'an agent line that pads the page out to roughly one hundred bytes of text, then more\n'.repeat(
        500,
      ),
    ]),
  );

  test.each([
    ['alone', 'grep -rn agent docs | sort | head -1'],
    ['after a write', 'echo x >> a.md; grep -rn agent docs | sort | head -1'],
  ])(
    'a streamed grep past 8 MiB into a buffering consumer %s fails the whole command as output-too-large',
    async (_case, command) => {
      const result = await runBrainCommand({
        store: memoryStore({ ...LARGE_MENTIONING_PAGES, 'a.md': 'alpha\n' }, ['docs']),
        command,
      });

      expect(result.refusal).toMatchObject({ code: 'output-too-large' });
      expect(result.exitCode).not.toBe(0);
      expect(result.changes).toBeUndefined();
    },
  );

  async function cpuTimed<T>(run: () => Promise<T>): Promise<{ result: T; cpuMs: number }> {
    const before = process.cpuUsage();
    const result = await run();
    const used = process.cpuUsage(before);
    return { result, cpuMs: (used.user + used.system) / 1000 };
  }

  test.each([
    ['under', 500 * 1024, undefined],
    ['over', 1024 * 1024, 'output-too-large'],
  ] as const)(
    'a stderr line %s 512 KiB shaped like a cp error after a binary read costs under a second of CPU',
    async (_side, bytes, code) => {
      const separator = "': EACCES: permission denied, cp '/";
      const line = `cp: cannot copy '${separator.repeat(Math.floor(bytes / separator.length))}z`;
      const { result, cpuMs } = await cpuTimed(() =>
        runBrainCommand({
          store: memoryStore({}, [], {
            assets: { 'img/x.png': { byteLength: 10, contentType: 'image/png' } },
          }),
          command: 'cat img/x.png; cat >&2',
          stdin: line,
        }),
      );

      expect(cpuMs).toBeLessThan(1_000);
      expect(result.assetReads).toMatchObject([{ path: 'img/x.png', outcome: 'binary' }]);
      expect(result.refusal?.code).toBe(code);
      expect(result.stderr).toContain(line);
    },
  );

  test('missing-file lines after a binary read, beside a command naming 40,000 files, cost under two seconds of CPU', async () => {
    const redirects = Array.from({ length: 40_000 }, (_, index) => `< d/a${index}`).join(' ');
    const lines = Array.from({ length: 16_000 }, () => 'x: q: No such file or directory').join(
      '\n',
    );
    const { result, cpuMs } = await cpuTimed(() =>
      runBrainCommand({
        store: memoryStore({}, [], {
          assets: { 'img/x.png': { byteLength: 10, contentType: 'image/png' } },
        }),
        command: `cat img/x.png; true 2>/dev/null ${redirects}; cat >&2`,
        stdin: lines,
      }),
    );

    expect(cpuMs).toBeLessThan(2_000);
    expect(result.refusal).toBeUndefined();
    expect(result.stderr).toBe(
      `cat: img/x.png: binary file, not readable as text (see filesRead)\n${lines}`,
    );
  });

  test.each([
    ['only /project paths', ' /project/'.repeat(50_000)],
    [
      '/project paths after a missed path',
      `cat: x: No such file or directory${' /project/'.repeat(49_990)}`,
    ],
  ])(
    'a stderr line near the output limit made of %s comes back unhinted for under a second of CPU',
    async (_shape, line) => {
      const { result, cpuMs } = await cpuTimed(() =>
        runBrainCommand({ store: memoryStore(FIXTURE), command: 'cat >&2', stdin: line }),
      );

      expect(cpuMs).toBeLessThan(1_000);
      expect(result.refusal).toBeUndefined();
      expect(result.stderr).toBe(line);
    },
  );

  test('the same file piped through head stays under the output limit', async () => {
    const result = await runBrainCommand({
      store: memoryStore({ 'big.txt': MIB_TEXT }),
      command: 'cat big.txt | head -n 2',
    });

    expect(result.refusal).toBeUndefined();
    expect(result.stdout).toBe(`${'x'.repeat(99)}\n`.repeat(2));
  });

  test.each([
    ['an excessive printf width', "printf '%100000000d' 1"],
    ['a nested shell with redirected errors', "bash -c 'f(){ f; }; f' 2>/dev/null"],
    ['awk reading more than 10,000 records', "seq 10001 | awk '{ n++ } END { print n }'"],
  ])('a limit in %s discards earlier writes', async (_, command) => {
    const result = await runBrainCommand({
      store: memoryStore({}),
      command: `echo hi > a.md; ${command}; echo after`,
    });

    expect(result.refusal).toMatchObject({
      code: 'exec-budget-exceeded',
      detail: expect.any(String),
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.changes).toBeUndefined();
  });

  test.each([
    'wc -c',
    'sed -n p | wc -c',
    "awk '{ print length($0) }'",
    "jq -R 'length'",
    `v=$(cat); echo \${#v}`,
    'cat | wc -c',
  ])('7 MiB of standard input passes through %s', async (command) => {
    const size = 7 * 1024 * 1024;
    const result = await runBrainCommand({
      store: memoryStore({}),
      command,
      stdin: 'x'.repeat(size),
    });

    expect(result.refusal).toBeUndefined();
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout.trim()).toBe(String(size));
  });

  test('one 8 MiB shell variable leaves room for a write', async () => {
    const result = await runBrainCommand({
      store: memoryStore({}),
      command: `echo staged > note.md; a=$(cat); a="$a$a"; echo \${#a}`,
      stdin: 'x'.repeat(4 * 1024 * 1024),
    });

    expect(result.refusal).toBeUndefined();
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('8388608\n');
    expect(result.changes?.wrote).toEqual([{ path: 'note.md', op: 'create', bytes: 7 }]);
  });

  test.each([
    [4, `v=$(cat); w=$v; x=$v; (true); printf %s "$x" | wc -c`],
    [4, `v=$(cat); f(){ printf %s "$1" | wc -c; }; f "$v"`],
    [4, `v=$(cat); set -- "$v"; (true); printf %s "$1" | wc -c`],
  ])('a %i MiB captured value passes through %s', async (mebibytes, command) => {
    const size = mebibytes * 1024 * 1024;
    const result = await runBrainCommand({
      store: memoryStore({}),
      command,
      stdin: 'x'.repeat(size),
    });

    expect(result.refusal).toBeUndefined();
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout.trim()).toBe(String(size));
  });

  const expandedWord = `"\${a^^}"`;
  test.each([
    [
      '12 scalar variables',
      Array.from({ length: 12 }, (_, i) => `v${i}=${expandedWord}`).join('; '),
    ],
    ['24 array elements', `items=(${Array(24).fill(expandedWord).join(' ')})`],
    ['30 arguments to true', `true ${Array(15).fill(`${expandedWord} "\${a,,}"`).join(' ')}`],
    [
      '30 for loop words',
      `for x in ${Array(15).fill(`${expandedWord} "\${a,,}"`).join(' ')}; do :; done`,
    ],
  ])('8 MiB values in %s discard earlier writes', async (_, body) => {
    const result = await runBrainCommand({
      store: memoryStore({}),
      command: `echo staged > note.md; a=$(cat); a="$a$a"; { ${body}; } 2>/dev/null || true; true`,
      stdin: 'x'.repeat(4 * 1024 * 1024),
    });

    expect({
      exitCode: result.exitCode,
      refusal: result.refusal?.code,
      changes: result.changes,
    }).toEqual({ exitCode: 126, refusal: 'exec-budget-exceeded', changes: undefined });
  });

  test('doubling a shell string past 10 MiB discards earlier writes even with stderr redirected', async () => {
    const result = await runBrainCommand({
      store: memoryStore({}),
      command: `echo hi > a.md; { s=abcdefghijk; for i in {1..20}; do s="$s$s"; done; } 2>/dev/null; echo \${#s}`,
    });

    expect(result.refusal).toMatchObject({ code: 'exec-budget-exceeded' });
    expect(result.exitCode).not.toBe(0);
    expect(result.changes).toBeUndefined();
  });

  test('a hidden sh limit takes precedence over a later output limit', async () => {
    const result = await runBrainCommand({
      store: memoryStore({ 'big.txt': 'x'.repeat(9 * 1024 * 1024) }),
      command: "echo hi > a.md; sh -c 'f(){ f; }; f' 2>/dev/null || true; cat big.txt",
    });

    expect(result.stderr).toContain('output size limit exceeded');
    expect(result.refusal).toMatchObject({ code: 'exec-budget-exceeded' });
    expect(result.changes).toBeUndefined();
  });

  test('a redirected awk limit discards only its own command’s writes', async () => {
    const ordinaryWaiting = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const gated = memoryStore({ 'gate.md': 'go\n' });
    const pending = runBrainCommand({
      store: {
        ...gated,
        corpus: {
          ...gated.corpus,
          readMirroredHead: async (name) => {
            ordinaryWaiting.resolve();
            await gate.promise;
            return gated.corpus.readMirroredHead(name);
          },
        },
      },
      command: 'echo hi > a.md; cat gate.md',
    });
    const settledFirst = pending.then(
      () => 'ordinary call settled',
      () => 'ordinary call settled',
    );
    let limited: Awaited<ReturnType<typeof runBrainCommand>>;
    try {
      const first = await Promise.race([
        ordinaryWaiting.promise.then(() => 'ordinary call reading'),
        settledFirst,
      ]);
      expect(first).toBe('ordinary call reading');
      limited = await runBrainCommand({
        store: memoryStore({}),
        command: "echo hi > a.md; awk 'BEGIN { for (i=0;i<10001;i++) x++ }' 2>/dev/null || true",
      });
    } finally {
      gate.resolve();
    }
    const ordinary = await pending;

    expect(limited.refusal).toMatchObject({ code: 'exec-budget-exceeded' });
    expect(limited.changes).toBeUndefined();
    expect(ordinary.stdout).toBe('go\n');
    expect(ordinary.refusal).toBeUndefined();
    expect(ordinary.changes?.wrote).toEqual([{ path: 'a.md', op: 'create', bytes: 3 }]);
  });

  test('a limit discards earlier writes when a later redirect fails', async () => {
    const result = await runBrainCommand({
      store: memoryStore({}),
      command:
        "echo hi > a.md; awk 'BEGIN { for (i=0;i<10001;i++) x++ }' 2>/dev/null || true; { rm -f b.md; mkdir b.md; echo x; } > b.md",
    });

    expect(result.stderr).toContain('EISDIR');
    expect(result.refusal).toMatchObject({ code: 'exec-budget-exceeded' });
    expect(result.exitCode).toBe(1);
    expect(result.changes).toBeUndefined();
  });

  test.each([
    ['jq', `jq -n -r '"x" * 9000000' > out.txt`],
    [
      'awk',
      `awk 'BEGIN { s = sprintf("%1000s", ""); while (n < 9000) { print s; n++ } }' > out.txt`,
    ],
    [
      'awk printf',
      `awk 'BEGIN { s = sprintf("%10000s", ""); for (i = 0; i < 7; i++) s = s s; while (n < 9) { printf "%s", s; n++ } }' > out.txt`,
    ],
    ['printf', `s=x; for i in {1..23}; do s="$s$s"; done; printf '%s' "\${s}y" > out.txt`],
  ])('%s output past the pipe limit is refused as too large', async (_, command) => {
    const result = await runBrainCommand({
      store: memoryStore({}),
      command: `echo hi > a.md; ${command}`,
    });

    expect(result.refusal).toMatchObject({ code: 'output-too-large' });
    expect(result.changes).toBeUndefined();
  });

  test('sed building more than 10 MiB in place is refused as a work budget limit, not as output', async () => {
    const result = await runBrainCommand({
      store: memoryStore({ 'big.txt': `${'x'.repeat(999)}\n`.repeat(7 * 1024) }),
      command: "echo hi > a.md; sed -i 's/x/xx/g' big.txt",
    });

    expect(result.refusal).toMatchObject({
      code: 'exec-budget-exceeded',
      detail: expect.stringContaining('text or working memory'),
    });
    expect(result.changes).toBeUndefined();
  });

  test('a command that exits 126 on its own is not an output or budget refusal', async () => {
    const result = await runBrainCommand({
      store: memoryStore({}),
      command: 'echo "total output size exceeded" >&2; exit 126',
    });

    expect(result.refusal).toBeUndefined();
    expect(result.exitCode).toBe(126);
  });

  test('printing a limit diagnostic to stderr does not discard a write', async () => {
    const result = await runBrainCommand({
      store: memoryStore({}),
      command: 'echo hi > a.md; echo "grep: output size limit exceeded (8388608 bytes)" >&2',
    });

    expect(result.refusal).toBeUndefined();
    expect(result.changes?.wrote).toEqual([{ path: 'a.md', op: 'create', bytes: 3 }]);
  });

  test('a shell loop past the operation limit fails as exec-budget-exceeded', async () => {
    const result = await runBrainCommand({
      store: memoryStore({ 'a.md': 'alpha\n' }),
      command: 'echo x >> a.md; while true; do true; done',
    });

    expect(result.refusal).toMatchObject({ code: 'exec-budget-exceeded' });
    expect(result.changes).toBeUndefined();
  });

  test('a scan that reads past the read budget fails as exec-budget-exceeded', async () => {
    const files = Object.fromEntries(
      Array.from({ length: 40 }, (_, index) => [`notes/n${index}.md`, `note ${index}\n`]),
    );
    const result = await runBrainCommand({
      store: memoryStore(files),
      command: 'grep -rl note .',
      readBudget: { files: 30, bytes: 1024 * 1024 },
    });

    expect(result.refusal).toMatchObject({ code: 'exec-budget-exceeded' });
  });

  test('a scan inside the read budget runs', async () => {
    const files = Object.fromEntries(
      Array.from({ length: 40 }, (_, index) => [`notes/n${index}.md`, `note ${index}\n`]),
    );
    const result = await runBrainCommand({
      store: memoryStore(files),
      command: 'grep -rl note . | wc -l',
      readBudget: { files: 40, bytes: 1024 * 1024 },
    });

    expect(result.refusal).toBeUndefined();
    expect(result.stdout.trim()).toBe('40');
  });

  test('bytes read count against the read budget', async () => {
    const result = await runBrainCommand({
      store: memoryStore({ 'a.md': 'a'.repeat(600), 'b.md': 'b'.repeat(600) }),
      command: 'wc -c a.md b.md',
      readBudget: { files: 100, bytes: 1000 },
    });

    expect(result.refusal).toMatchObject({ code: 'exec-budget-exceeded' });
  });

  test('moving more files than one call may search links for refuses before any search', async () => {
    const images = (count: number) =>
      Object.fromEntries(
        Array.from({ length: count }, (_, index) => [`img/i${index}.png`, { byteLength: 3 }]),
      );
    const page = { 'a.md': '![First](img/i0.png)\n' };

    const within = await runBrainCommand({
      store: memoryStore(page, [], { assets: images(10) }),
      command: 'mkdir media && mv img/*.png media/',
    });
    expect(within.refusal).toBeUndefined();
    expect(within.changes?.documents.map((document) => document.path)).toEqual(['a.md']);

    const past = memoryStore(page, [], { assets: images(11) });
    const refused = await runBrainCommand({
      store: past,
      command: 'mkdir media && mv img/*.png media/',
    });
    expect(refused.refusal).toMatchObject({ code: 'exec-budget-exceeded' });
    expect(refused.changes).toBeUndefined();
    expect(past.calls.mentionReads).toBe(0);

    const folder = await runBrainCommand({ store: past, command: 'mv img media' });
    expect(folder.refusal).toBeUndefined();
    expect(folder.changes?.documents.map((document) => document.path)).toEqual(['a.md']);
    expect(past.calls.mentionReads).toBe(1);
  });

  test('a moved folder counts once toward the same budget as the files moved on their own', async () => {
    const assets = (count: number) =>
      Object.fromEntries([
        ...Array.from({ length: count }, (_, index) => [`img/i${index}.png`, { byteLength: 3 }]),
        ['docs/chart.png', { byteLength: 3 }],
      ]);
    const page = { 'a.md': '![First](img/i0.png) ![Chart](docs/chart.png)\n' };
    const command = 'mkdir media && mv img/*.png media/ && mv docs archive';

    const within = await runBrainCommand({
      store: memoryStore(page, [], { assets: assets(9) }),
      command,
    });
    expect(within.refusal).toBeUndefined();
    expect(within.changes?.documents.map((document) => document.path)).toEqual(['a.md']);

    const past = memoryStore(page, [], { assets: assets(10) });
    const refused = await runBrainCommand({ store: past, command });
    expect(refused.refusal).toMatchObject({ code: 'exec-budget-exceeded' });
    expect(refused.changes).toBeUndefined();
    expect(past.calls.mentionReads).toBe(0);
  });

  test('a name with a space searches two needles, so five such files move and six refuse', async () => {
    const shots = (count: number) =>
      Object.fromEntries(
        Array.from({ length: count }, (_, index) => [`img/Shot ${index}.png`, { byteLength: 3 }]),
      );
    const page = { 'a.md': '![First](img/Shot%200.png)\n' };

    const within = await runBrainCommand({
      store: memoryStore(page, [], { assets: shots(5) }),
      command: 'mkdir media && mv img/Shot*.png media/',
    });
    expect(within.refusal).toBeUndefined();
    expect(within.changes?.documents.map((document) => document.path)).toEqual(['a.md']);

    const past = memoryStore(page, [], { assets: shots(6) });
    const refused = await runBrainCommand({
      store: past,
      command: 'mkdir media && mv img/Shot*.png media/',
    });
    expect(refused.refusal).toMatchObject({ code: 'exec-budget-exceeded' });
    expect(refused.changes).toBeUndefined();
    expect(past.calls.mentionReads).toBe(0);
  });

  test('plain and spaced names share one budget, so eight plain and one spaced move and eight plain and two spaced refuse', async () => {
    const mixed = (spaced: number) =>
      Object.fromEntries([
        ...Array.from({ length: 8 }, (_, index) => [`img/i${index}.png`, { byteLength: 3 }]),
        ...Array.from({ length: spaced }, (_, index) => [
          `img/Shot ${index}.png`,
          { byteLength: 3 },
        ]),
      ]);
    const page = { 'a.md': '![First](img/i0.png)\n' };

    const within = await runBrainCommand({
      store: memoryStore(page, [], { assets: mixed(1) }),
      command: 'mkdir media && mv img/*.png media/',
    });
    expect(within.refusal).toBeUndefined();
    expect(within.changes?.documents.map((document) => document.path)).toEqual(['a.md']);

    const past = memoryStore(page, [], { assets: mixed(2) });
    const refused = await runBrainCommand({
      store: past,
      command: 'mkdir media && mv img/*.png media/',
    });
    expect(refused.refusal).toMatchObject({ code: 'exec-budget-exceeded' });
    expect(refused.changes).toBeUndefined();
    expect(past.calls.mentionReads).toBe(0);
  });

  const WAITS = [
    'echo x > a.md && sleep 3600 && echo y > b.md',
    'echo x > a.md && timeout 3600 sleep 3600',
    "echo x > a.md && timeout 1d bash -c 'sleep 3600; sleep 3600'",
  ];

  test.each(WAITS)(
    '%s fails as exec-budget-exceeded at the wall-clock deadline',
    async (command) => {
      const started = Date.now();
      const result = await runBrainCommand({ store: memoryStore({}), command, deadlineMs: 50 });

      expect(result.refusal).toMatchObject({ code: 'exec-budget-exceeded' });
      expect(result.changes).toBeUndefined();
      expect(Date.now() - started).toBeLessThan(5_000);
    },
  );

  test('a cancel that lands while the last linking page is rewritten refuses the move with nothing staged', async () => {
    const cancel = new AbortController();
    let rewritten = 0;
    const files = memoryStore({ 'a.md': '![Logo](img/logo.png)\n' }, [], {
      assets: { 'img/logo.png': { byteLength: 3 } },
    });
    const store = {
      ...files,
      rewriteAssetLinks: (...rewrite: Parameters<typeof files.rewriteAssetLinks>) => {
        rewritten += 1;
        cancel.abort();
        return files.rewriteAssetLinks(...rewrite);
      },
    };

    const result = await runBrainCommand({
      store,
      command: 'mv img/logo.png logo.png',
      signal: cancel.signal,
    });

    expect(rewritten).toBe(1);
    expect(result.refusal).toMatchObject({ code: 'exec-budget-exceeded' });
    expect(result.changes).toBeUndefined();
  });

  const quote = (script: string) => `'${script.replaceAll("'", `'\\''`)}'`;
  const NEST = `bash -c ${quote(
    `for i in $(seq 20); do bash -c ${quote(
      `for j in $(seq 20); do bash -c ${quote('for k in $(seq 3000); do true; done')}; done`,
    )}; done`,
  )}`;

  test.each([
    ['a three-level bash -c nest', `echo x > a.md; ${NEST}`],
    ['the same nest under timeout', `echo x > a.md; timeout 1d ${NEST}`],
    [
      'a nested loop past its own limit',
      "echo x > a.md; bash -c 'for i in $(seq 20000); do true; done'; true",
    ],
  ])('%s shares one work budget and refuses the whole exec', async (_name, command) => {
    const started = Date.now();
    const result = await runBrainCommand({ store: memoryStore({}), command });

    expect(result.refusal).toMatchObject({ code: 'exec-budget-exceeded' });
    expect(result.changes).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  test.each(WAITS)('%s stops when its request aborts and commits nothing', async (command) => {
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 50);
    const started = Date.now();
    const result = await runBrainCommand({
      store: memoryStore({}),
      command,
      signal: abort.signal,
    });

    expect(result.refusal).toMatchObject({ code: 'exec-budget-exceeded' });
    expect(result.changes).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe('what a connection saw in an earlier call', () => {
  const rewrite = "cat > plan.md <<'EOF'\nONE\ntwo\nEOF";

  test('a rewrite in a later call merges with an edit made after this connection read the file', async () => {
    const store = memoryStore({ 'plan.md': 'one\ntwo\n' });
    const connection = { id: 'conn-a', views: new ConnectionViews() };
    await runBrainCommand({ store, command: 'cat plan.md', connection });
    store.editAfterMirror('plan.md', (text) => text.insert(text.length, 'three from a human\n'));

    const result = await runBrainCommand({ store, command: rewrite, connection });

    const [document] = result.changes?.documents ?? [];
    expect(document?.baseVersion).toEqual({ epoch: 'e1', seq: 1 });
    expect(store.applyToHead('plan.md', await store.stagedUpdateOf(document))).toBe(
      'ONE\ntwo\nthree from a human\n',
    );
  });

  test('a rewrite given the version it read merges after that read was forgotten', async () => {
    const store = memoryStore({ 'plan.md': 'one\ntwo\n' });
    const [read] = (await runBrainCommand({ store, command: 'cat plan.md' })).reads;
    store.editAfterMirror('plan.md', (text) => text.insert(text.length, 'three from a human\n'));

    const result = await runBrainCommand({
      store,
      command: rewrite,
      base: new Map([['plan.md', read?.version ?? { epoch: '', seq: 0 }]]),
    });

    const [document] = result.changes?.documents ?? [];
    expect(store.applyToHead('plan.md', await store.stagedUpdateOf(document))).toBe(
      'ONE\ntwo\nthree from a human\n',
    );
  });

  test('a connection that never read the file cannot overwrite it', async () => {
    const store = memoryStore({ 'plan.md': 'one\ntwo\n' });
    await runBrainCommand({
      store,
      command: 'cat plan.md',
      connection: { id: 'conn-a', views: new ConnectionViews() },
    });
    store.editAfterMirror('plan.md', (text) => text.insert(text.length, 'three from a human\n'));

    const result = await runBrainCommand({
      store,
      command: rewrite,
      connection: { id: 'conn-a', views: new ConnectionViews() },
      refuseUnreadOverwrites: true,
    });

    expect(result.refusal).toMatchObject({ code: 'overwrite-unread', path: 'plan.md' });
    expect(result.changes).toBeUndefined();
  });
});

describe('replacing a page this command never read', () => {
  test('a read earlier in the same command cannot authorize an appended newer head', async () => {
    const store = memoryStore({ 'plan.md': 'one\ntwo\n' });
    const readMirroredHead = store.corpus.readMirroredHead;
    let edited = false;
    const result = await runBrainCommand({
      store: {
        ...store,
        corpus: {
          ...store.corpus,
          readMirroredHead: async (...args) => {
            const read = await readMirroredHead(...args);
            if (!edited) {
              edited = true;
              store.editAfterMirror('plan.md', (text) => text.insert(text.length, 'human\n'));
            }
            return read;
          },
        },
      },
      command: 'cat plan.md > /dev/null && echo x >> plan.md && echo new > plan.md',
      refuseUnreadOverwrites: true,
    });
    expect(edited).toBe(true);
    expect(result.refusal).toMatchObject({ code: 'overwrite-unread', path: 'plan.md' });
    expect(result.changes).toBeUndefined();
  });

  test.each(['connection', 'explicit-base'] as const)(
    'an append before replacement cannot authorize a newer unread head via %s',
    async (source) => {
      const store = memoryStore({ 'plan.md': 'one\ntwo\n' });
      const connection = { id: 'append-then-replace', views: new ConnectionViews() };
      const read = await runBrainCommand({ store, command: 'cat plan.md', connection });
      const version = read.reads?.find((entry) => entry.documentPath === 'plan.md')?.version;
      expect(version).toBeDefined();
      if (!version) throw new Error('the initial read has no version');
      store.editAfterMirror('plan.md', (text) => text.insert(text.length, 'human\n'));
      const result = await runBrainCommand({
        store,
        command: 'echo x >> plan.md && echo new > plan.md',
        ...(source === 'connection' ? { connection } : { base: new Map([['plan.md', version]]) }),
        refuseUnreadOverwrites: true,
      });
      expect(result.refusal).toMatchObject({ code: 'overwrite-unread', path: 'plan.md' });
      expect(result.changes).toBeUndefined();
      const retried = await runBrainCommand({
        store,
        command: 'echo x >> plan.md && cat plan.md && echo new > plan.md',
        ...(source === 'connection' ? { connection } : { base: new Map([['plan.md', version]]) }),
        refuseUnreadOverwrites: true,
      });
      expect(retried.refusal).toBeUndefined();
      expect(retried.stdout).toBe('one\ntwo\nhuman\nx\n');
      const [document] = retried.changes?.documents ?? [];
      expect(store.applyToHead('plan.md', await store.stagedUpdateOf(document))).toBe('new\n');
    },
  );

  test.each([
    'echo new > plan.md',
    "cat > plan.md <<'EOF'\nnew\nEOF",
    'echo new > other.md && cp other.md plan.md',
    'echo new > other.md && mv other.md plan.md',
    'echo more >> plan.md && echo new > plan.md',
    'rm plan.md && echo new > plan.md',
    'echo new > plan.md && cat plan.md > /dev/null && echo newer > plan.md',
  ])('%s is refused', async (command) => {
    const store = memoryStore({ 'plan.md': 'one\ntwo\n' });

    const result = await runBrainCommand({ store, command, refuseUnreadOverwrites: true });

    expect(result.refusal).toMatchObject({ code: 'overwrite-unread', path: 'plan.md' });
    expect(result.exitCode).not.toBe(0);
    expect(result.changes).toBeUndefined();
  });

  test.each([
    ['a read earlier in the command', 'cat plan.md > /dev/null && echo new > plan.md', 'new\n'],
    ['an edit of what it reads', "sed -i 's/one/ONE/' plan.md", 'ONE\ntwo\n'],
    ['an append', 'echo three >> plan.md', 'one\ntwo\nthree\n'],
    [
      'a write that keeps every character',
      'printf "zero\\none\\ntwo\\n" > plan.md',
      'zero\none\ntwo\n',
    ],
    [
      'an edit after an append',
      "echo x >> plan.md && sed -i 's/one/ONE/' plan.md",
      'ONE\ntwo\nx\n',
    ],
    [
      'a replace after reading an appended page',
      'echo x >> plan.md && cat plan.md > /dev/null && echo new > plan.md',
      'new\n',
    ],
  ])('%s is allowed', async (_name, command, expected) => {
    const store = memoryStore({ 'plan.md': 'one\ntwo\n' });

    const result = await runBrainCommand({ store, command, refuseUnreadOverwrites: true });

    expect(result.refusal).toBeUndefined();
    const [document] = result.changes?.documents ?? [];
    expect(store.applyToHead('plan.md', await store.stagedUpdateOf(document))).toBe(expected);
  });

  test('reading one page does not permit replacing another', async () => {
    const store = memoryStore({ 'other.md': 'other\n', 'plan.md': 'one\ntwo\n' });

    const result = await runBrainCommand({
      store,
      command: 'cat other.md > /dev/null && echo new > plan.md',
      refuseUnreadOverwrites: true,
    });

    expect(result.refusal).toMatchObject({ code: 'overwrite-unread', path: 'plan.md' });
    expect(result.changes).toBeUndefined();
  });

  test('a new page and an empty page need no read', async () => {
    const store = memoryStore({ 'empty.md': '' });

    const result = await runBrainCommand({
      store,
      command: 'echo new > fresh.md && echo new > empty.md',
      refuseUnreadOverwrites: true,
    });

    expect(result.refusal).toBeUndefined();
    expect(result.changes?.documents).toHaveLength(2);
  });

  test('a refused command leaves no view behind', async () => {
    const store = memoryStore({ 'plan.md': 'one\ntwo\n' });
    const views = new ConnectionViews();

    const refused = await runBrainCommand({
      store,
      command: 'cat plan.md && echo x > /outside',
      connection: { id: 'conn-a', views },
    });

    expect(refused.refusal).toMatchObject({ code: 'outside-brain' });
    expect(views.lastSeen('conn-a', storedDocumentPath('plan.md'))).toBeUndefined();
  });
});

describe('names the brain routes refuse', () => {
  test.each([
    'echo x > ok.md && echo x > notes..v2.md',
    'mkdir -p v1..v2/deep',
    'echo x > a.md && mv a.md a..b.md',
    'mkdir src && cp -r src v1..v2',
    "echo x > 'planning .md'",
    'echo x > .private.md',
  ])('%s accepts ordinary dots and spaces', async (command) => {
    const result = await runBrainCommand({ store: memoryStore({}), command });
    expect(result.refusal).toBeUndefined();
    expect(result.exitCode).toBe(0);
  });
  test.each([
    'echo x > ok.md && echo x > CON.md',
    "touch 'a\\b.md'",
    'mkdir -p aux/deep',
    "echo x > a.md && mv a.md 'what?.md'",
    'mkdir src && cp -r src bad.',
    "echo x > 'meeting:notes.md'",
  ])('%s fails the whole command as invalid-name', async (command) => {
    const result = await runBrainCommand({ store: memoryStore({}), command });

    expect(result.refusal).toMatchObject({ code: 'invalid-name' });
    expect(result.exitCode).not.toBe(0);
    expect(result.changes).toBeUndefined();
  });

  test.each([
    "mkdir -p 'a\nb'",
    "echo x > 'tab\there.md'",
    "echo x > a.md && mv a.md 'del\u007f.md'",
    "mkdir src && cp -r src 'src\rcopy'",
  ])(
    '%j, naming a page or folder with a control character, fails as invalid-name',
    async (command) => {
      const result = await runBrainCommand({ store: memoryStore({}), command });

      expect(result.refusal).toMatchObject({ code: 'invalid-name' });
      expect(result.exitCode).not.toBe(0);
      expect(result.changes).toBeUndefined();
    },
  );

  test.each([
    "echo x > a.md && ln -s a.md 'link\nname.md'",
    "echo x > a.md && ln -s a.md l.md && mv l.md 'l\tm.md'",
  ])('%j, naming a symlink with a control character, fails as invalid-name', async (command) => {
    const result = await runBrainCommand({ store: memoryStore({}), command });

    expect(result.refusal).toMatchObject({ code: 'invalid-name' });
    expect(result.changes).toBeUndefined();
  });

  test.each([
    "sed -i 's/old/new/' 'legacy\nname.md'",
    "echo more >> 'legacy\nname.md'",
    "mv 'legacy\ndir' renamed",
    'mv holder moved',
  ])('%j, on names that already hold a control character, runs', async (command) => {
    const result = await runBrainCommand({
      store: memoryStore(
        {
          'legacy\nname.md': 'old\n',
          'legacy\ndir/a.md': 'a\n',
          'holder/in\tside.md': 'b\n',
        },
        ['', 'legacy\ndir', 'holder'],
      ),
      command,
    });

    expect(result.refusal).toBeUndefined();
    expect(result.exitCode).toBe(0);
    expect(result.changes).toBeDefined();
  });

  test.each([
    "echo y > 'legacy\ndir/fresh.md'",
    'cp -r holder copy',
    "cp 'legacy\nname.md' holder/",
  ])('%j cannot introduce a new incompatible destination', async (command) => {
    const result = await runBrainCommand({
      store: memoryStore(
        { 'legacy\nname.md': 'old', 'legacy\ndir/a.md': 'a', 'holder/in\tside.md': 'b' },
        ['', 'legacy\ndir', 'holder'],
      ),
      command,
    });
    expect(result.refusal).toMatchObject({ code: 'invalid-name' });
    expect(result.changes).toBeUndefined();
  });

  test.each(["printf x > 'new\nline.txt'", "cp img/x.png 'img/x\ny.png'"])(
    '%j, naming a stored file with a control character, fails as invalid-name',
    async (command) => {
      const base = memoryStore({}, ['', 'img'], {
        assets: { 'img/x.png': { byteLength: 10, contentType: 'image/png' } },
      });
      const result = await runBrainCommand({
        store: { ...base, storesFiles: storedFilesOf(base) },
        command,
      });

      expect(result.refusal).toMatchObject({ code: 'invalid-name' });
      expect(result.changes).toBeUndefined();
    },
  );
});

describe('glob expansion', () => {
  test('unquoted patterns expand, quoted patterns stay literal, and an unmatched pattern stays literal', async () => {
    const store = memoryStore({ 'café/one.md': 'x\n', 'café/two.md': 'y\n', 'plain.md': 'z\n' });

    const expanded = await runBrainCommand({ store, command: 'echo café/*.md' });
    const quoted = await runBrainCommand({ store, command: "echo 'café/*.md'" });
    const unmatched = await runBrainCommand({ store, command: 'ls café/*.txt' });

    const listed = await runBrainCommand({ store, command: "ls 'café/*.md'" });

    expect(expanded.stdout).toBe('café/one.md café/two.md\n');
    expect(listed.stdout).toBe('');
    expect(listed.exitCode).not.toBe(0);
    expect(listed.stderr).toContain('café/*.md');
    expect(quoted.stdout).toBe('café/*.md\n');
    expect(unmatched.exitCode).not.toBe(0);
    expect(unmatched.stderr).toContain('café/*.txt');
  });
});

describe('a rewrite guarded by the digest of the read', () => {
  const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
  const guarded = (read: string) =>
    `[ "$(sha256sum a.md | cut -d' ' -f1)" = "${sha(read)}" ] || exit 3\ncat > a.md <<'EOF'\nagent rewrite\nEOF`;

  test('refuses when another writer changed the file after the read', async () => {
    const result = await runBrainCommand({
      store: memoryStore({ 'a.md': 'peer edit\n' }),
      command: guarded('as read\n'),
    });

    expect(result.exitCode).toBe(3);
    expect(result.changes?.wrote).toEqual([]);
  });

  test('lands when the file is unchanged since the read', async () => {
    const result = await runBrainCommand({
      store: memoryStore({ 'a.md': 'as read\n' }),
      command: guarded('as read\n'),
    });

    expect(result.exitCode).toBe(0);
    expect(result.changes?.wrote).toHaveLength(1);
  });
});
