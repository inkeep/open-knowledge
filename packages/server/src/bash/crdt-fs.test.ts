import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { Bash, type IFileSystem, InMemoryFs, MountableFs } from 'just-bash/browser';
import { describe, expect, onTestFinished, test } from 'vitest';
import * as Y from 'yjs';
import { setRuntimeLoggerFactory } from '../runtime-logger.ts';
import { runBrainCommand } from './brain-shell.ts';
import { ConnectionViews } from './connection-views.ts';
import { memoryStore, type StoreOptions, storedFilesOf } from './crdt-fs.test-helper.ts';
import { CrdtFileSystem } from './crdt-fs.ts';
import { execSettled } from './refusals.ts';

function mountAtWorkspace(filesystem: IFileSystem): Bash {
  return new Bash({
    fs: new MountableFs({ mounts: [{ mountPoint: '/workspace', filesystem }] }),
    cwd: '/workspace',
  });
}

describe('CrdtFileSystem listings', () => {
  test('bash lists stored documents under the filenames it would see on disk', async () => {
    const store = memoryStore({
      'notes/plan.md': '# Plan\n',
      'page.mdx': '# Page\n',
      Makefile: 'all:\n',
      'src/a.ts': 'export const a = 1;\n',
    });
    const bash = mountAtWorkspace(new CrdtFileSystem(store));

    expect((await bash.exec('ls notes')).stdout).toBe('plan.md\n');
    expect((await bash.exec('ls')).stdout).toBe('Makefile\nnotes\npage.mdx\nsrc\n');
    expect((await bash.exec('ls src')).stdout).toBe('a.ts\n');
  });

  test('an empty folder in the registry lists as a directory', async () => {
    const store = memoryStore({ 'a.md': 'a\n' }, ['', 'drafts']);
    const bash = mountAtWorkspace(new CrdtFileSystem(store));

    expect((await bash.exec('ls')).stdout).toBe('a.md\ndrafts\n');
    expect((await bash.exec('test -d drafts && echo dir')).stdout).toBe('dir\n');
  });

  test('glob expansion resolves against stored documents', async () => {
    const store = memoryStore({ 'notes/a.md': 'a\n', 'notes/b.md': 'b\n', 'notes/c.ts': 'c\n' });
    const bash = mountAtWorkspace(new CrdtFileSystem(store));

    expect((await bash.exec('echo notes/*.md')).stdout).toBe('notes/a.md notes/b.md\n');
  });
});

describe('CrdtFileSystem reads', () => {
  test('cat returns the exact stored bytes of any text file type', async () => {
    const content = 'export const a: number = 1;\n// ünïcödé ✓\n';
    const store = memoryStore({ 'src/a.ts': content, 'data/rows.csv': 'id,name\n1,"a, b"\n' });
    const bash = mountAtWorkspace(new CrdtFileSystem(store));

    expect((await bash.exec('cat src/a.ts')).stdout).toBe(content);
    expect((await bash.exec('cat data/rows.csv')).stdout).toBe('id,name\n1,"a, b"\n');
  });

  test('a document with no mirror row reports its real size, so split reads it whole', async () => {
    const store = memoryStore({ 'fresh.md': { content: 'one\ntwo\n', mirrored: false } });
    const fs = new CrdtFileSystem(store);
    const bash = mountAtWorkspace(fs);

    expect((await bash.exec('stat -c %s fresh.md')).stdout).toBe('8\n');
    const split = await bash.exec('split -l 1 fresh.md part- && cat part-aa part-ab');
    expect(split).toMatchObject({ exitCode: 0, stdout: 'one\ntwo\n' });
  });

  test('each read records the path, document name and mirror version it returned', async () => {
    const store = memoryStore({ 'notes/plan.md': '# Plan\n', 'src/a.ts': 'x\n' });
    const fs = new CrdtFileSystem(store);
    const bash = mountAtWorkspace(fs);

    await bash.exec('cat notes/plan.md src/a.ts');

    expect(fs.readLog()).toEqual([
      { path: 'notes/plan.md', documentPath: 'notes/plan.md', version: { epoch: 'e1', seq: 1 } },
      { path: 'src/a.ts', documentPath: 'src/a.ts', version: { epoch: 'e1', seq: 1 } },
    ]);
  });

  test('a document with no mirror row reads through the head-exact service with its version', async () => {
    const store = memoryStore({ 'fresh.md': { content: 'just written\n', mirrored: false } });
    const fs = new CrdtFileSystem(store);
    const bash = mountAtWorkspace(fs);

    expect((await bash.exec('cat fresh.md')).stdout).toBe('just written\n');
    expect(store.counts.headReads).toBe(1);
    expect(fs.readLog()).toEqual([
      { path: 'fresh.md', documentPath: 'fresh.md', version: { epoch: 'e1', seq: 1 } },
    ]);
  });

  test.each([
    { name: 'sequence', expected: { epoch: 'e1', seq: 2 } },
    { name: 'epoch', expected: { epoch: 'e2', seq: 1 } },
  ])(
    'an expected head with a different $name cannot read an older mirror',
    async ({ expected }) => {
      const store = memoryStore({ 'todo.md': 'first\n' });
      store.editAfterMirror('todo.md', (text) => text.insert(text.length, 'appended\n'));
      const fs = new CrdtFileSystem({
        ...store,
        expectedHeads: new Map([[storedDocumentPath('todo.md'), expected]]),
      });
      const bash = mountAtWorkspace(fs);

      expect((await bash.exec('cat todo.md')).stdout).toBe('first\nappended\n');
      expect(store.counts.headReads).toBe(1);
      expect(fs.readLog()).toEqual([
        { path: 'todo.md', documentPath: 'todo.md', version: { epoch: 'e1', seq: 2 } },
      ]);
    },
  );

  test('an expected head can reuse a mirror at that exact version', async () => {
    const store = memoryStore({ 'todo.md': 'first\n' });
    const fs = new CrdtFileSystem({
      ...store,
      expectedHeads: new Map([[storedDocumentPath('todo.md'), { epoch: 'e1', seq: 1 }]]),
    });
    const bash = mountAtWorkspace(fs);

    expect((await bash.exec('cat todo.md')).stdout).toBe('first\n');
    expect(store.counts.headReads).toBe(0);
  });

  test('a path this connection wrote recently reads the head, not the lagging mirror', async () => {
    const store = memoryStore({ 'todo.md': 'first\n', 'other.md': 'other\n' });
    store.editAfterMirror('todo.md', (text) => text.insert(text.length, 'appended\n'));
    store.editAfterMirror('other.md', (text) => text.insert(text.length, 'unseen\n'));
    store.recordWrite('conn-a', 'todo.md');
    store.recordWrite('conn-b', 'other.md');
    const connection = { id: 'conn-a', views: new ConnectionViews() };
    const fs = new CrdtFileSystem({ ...store, connection });
    const bash = mountAtWorkspace(fs);

    const result = await bash.exec('cat todo.md other.md');

    expect(result.stdout).toBe('first\nappended\nother\n');
    expect(fs.readLog()).toEqual([
      { path: 'todo.md', documentPath: 'todo.md', version: { epoch: 'e1', seq: 2 } },
      { path: 'other.md', documentPath: 'other.md', version: { epoch: 'e1', seq: 1 } },
    ]);
  });

  test('without a connection every mirrored read comes from the mirror', async () => {
    const store = memoryStore({ 'todo.md': 'first\n' });
    store.editAfterMirror('todo.md', (text) => text.insert(text.length, 'appended\n'));
    store.recordWrite('conn-a', 'todo.md');
    const bash = mountAtWorkspace(new CrdtFileSystem(store));

    expect((await bash.exec('cat todo.md')).stdout).toBe('first\n');
    expect(store.counts.headReads).toBe(0);
  });

  test('a missing path reads as No such file or directory', async () => {
    const bash = mountAtWorkspace(new CrdtFileSystem(memoryStore({ 'a.md': 'a\n' })));

    const result = await bash.exec('cat missing.md');

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain('No such file or directory');
  });
});

describe('CrdtFileSystem stat', () => {
  test('a document reports its ledger time, mirror size and mode 644', async () => {
    const modifiedAt = Date.UTC(2026, 8, 1, 12, 0, 0);
    const store = memoryStore({ 'notes/plan.md': { content: 'ünï\n', modifiedAt } });
    const bash = mountAtWorkspace(new CrdtFileSystem(store));

    expect((await bash.exec("stat -c '%s %a %F' notes/plan.md")).stdout).toBe(
      '6 644 regular file\n',
    );
    expect((await bash.exec('stat notes/plan.md')).stdout).toContain(
      `Modify: ${new Date(modifiedAt).toISOString()}`,
    );
  });

  test('a folder reports its newest descendant time and mode 755', async () => {
    const older = Date.UTC(2026, 0, 1);
    const newer = Date.UTC(2026, 5, 1);
    const store = memoryStore({
      'notes/a.md': { content: 'a\n', modifiedAt: older },
      'notes/deep/b.md': { content: 'b\n', modifiedAt: newer },
      'other.md': { content: 'c\n', modifiedAt: Date.UTC(2027, 0, 1) },
    });
    const bash = mountAtWorkspace(new CrdtFileSystem(store));

    expect((await bash.exec("stat -c '%a %F' notes")).stdout).toBe('755 directory\n');
    expect((await bash.exec('stat notes')).stdout).toContain(
      `Modify: ${new Date(newer).toISOString()}`,
    );
  });

  test('nothing ever reports as a link', async () => {
    const bash = mountAtWorkspace(new CrdtFileSystem(memoryStore({ 'a.md': 'a\n' })));

    expect((await bash.exec('test -L a.md || echo not-a-link')).stdout).toBe('not-a-link\n');
    expect((await bash.exec('test -h notes || echo not-a-link')).stdout).toBe('not-a-link\n');
  });
});

describe('CrdtFileSystem path admission', () => {
  const store = () =>
    memoryStore({
      '.github/workflows/ci.yml': 'on: push\n',
      '.gitignore': 'node_modules\n',
      '.claude/skills/x/SKILL.md': '# Skill\n',
      '.openknowledge/state.md': 'reserved\n',
      '.git/HEAD': 'ref: refs/heads/main\n',
      'docs/.openknowledge/templates/daily.md': '# Daily\n',
      '.ok/state.md': 'retired\n',
      'docs/.ok/templates/daily.md': '# Retired daily\n',
      __system__: 'system\n',
    });

  test.each([
    ['.github/workflows/ci.yml', 'on: push\n'],
    ['.gitignore', 'node_modules\n'],
    ['.claude/skills/x/SKILL.md', '# Skill\n'],
  ])('%s is readable', async (path, content) => {
    const bash = mountAtWorkspace(new CrdtFileSystem(store()));

    expect((await bash.exec(`cat ${path}`)).stdout).toBe(content);
  });

  test.each([
    '.openknowledge/state.md',
    '.git/HEAD',
    'docs/.openknowledge/templates/daily.md',
    '.ok/state.md',
    'docs/.ok/templates/daily.md',
    '__system__',
    'logo.png',
  ])('%s reads as No such file or directory', async (path) => {
    const bash = mountAtWorkspace(new CrdtFileSystem(store()));

    const result = await bash.exec(`cat ${path}`);

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain('No such file or directory');
  });

  test('reserved folders do not list', async () => {
    const bash = mountAtWorkspace(new CrdtFileSystem(store()));

    expect((await bash.exec('ls -A')).stdout).toBe('.claude\n.github\n.gitignore\n');
    expect((await bash.exec('ls -A docs/.openknowledge')).exitCode).not.toBe(0);
    expect((await bash.exec('ls -A docs/.ok')).exitCode).not.toBe(0);
  });
});

describe('CrdtFileSystem scans', () => {
  const corpus = () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 300; i++) {
      files[`area-${i % 12}/doc-${i}.md`] = i % 50 === 0 ? `needle ${i}\n` : `hay ${i}\n`;
    }
    return memoryStore(files);
  };

  test('a whole-workspace grep reads each document once and nothing else', async () => {
    const store = corpus();
    const bash = mountAtWorkspace(new CrdtFileSystem(store));

    const result = await bash.exec('grep -rl needle . | sort');

    expect(result.stdout.trim().split('\n')).toHaveLength(6);
    expect(store.counts.mirrorReads).toBe(300);
  });

  test('a targeted read touches only the named document', async () => {
    const store = corpus();
    const bash = mountAtWorkspace(new CrdtFileSystem(store));

    await bash.exec('grep -c hay area-7/doc-7.md');

    expect(store.counts.mirrorReads).toBe(1);
  });

  test('repeated reads go back to the store rather than a cache', async () => {
    const store = corpus();
    const bash = mountAtWorkspace(new CrdtFileSystem(store));

    await bash.exec('cat area-7/doc-7.md area-7/doc-7.md && cat area-7/doc-7.md');

    expect(store.counts.mirrorReads).toBe(3);
  });
});

describe('CrdtFileSystem staged writes', () => {
  test('a later command in the same call reads what an earlier one wrote', async () => {
    const store = memoryStore({ 'notes/todo.md': 'a line\nanother a\nzzz\n' });
    const bash = mountAtWorkspace(new CrdtFileSystem(store));

    const sed = await bash.exec("sed -i 's/a/b/' notes/todo.md && grep -c b notes/todo.md");
    const created = await bash.exec('echo x > new.md && cat new.md && ls');

    expect(sed.stdout).toBe('2\n');
    expect(created.stdout).toBe('x\nnew.md\nnotes\n');
  });

  test('staging leaves every stored document untouched', async () => {
    const store = memoryStore({ 'a.md': 'alpha\n', 'b.md': 'beta\n' });
    const bash = mountAtWorkspace(new CrdtFileSystem(store));

    const result = await bash.exec(
      "sed -i 's/alpha/ALPHA/' a.md && echo more >> b.md && echo c > c.md && rm b.md",
    );

    expect(result.exitCode).toBe(0);
    expect(store.headText('a.md')).toBe('alpha\n');
    expect(store.headText('b.md')).toBe('beta\n');
    expect(store.registry.catalogSnapshot().map((entry) => entry.path)).toEqual(['a.md', 'b.md']);
  });

  test('a rewrite of a file read at a lagging version merges with the edit made since', async () => {
    const store = memoryStore({ 'plan.md': 'one\ntwo\n' });
    const fs = new CrdtFileSystem(store);
    const bash = mountAtWorkspace(fs);
    store.editAfterMirror('plan.md', (text) => text.insert(text.length, 'three from a human\n'));

    await bash.exec("sed -i 's/one/ONE/' plan.md");

    const [document] = fs.stagedChanges().documents;
    expect(document).toMatchObject({
      path: 'plan.md',
      documentPath: 'plan.md',
      baseVersion: { epoch: 'e1', seq: 1 },
    });
    expect(store.applyToHead('plan.md', await store.stagedUpdateOf(document))).toBe(
      'ONE\ntwo\nthree from a human\n',
    );
  });

  test('a write to a file the command never read seeds from the head', async () => {
    const store = memoryStore({ 'log.md': 'first\n' });
    const fs = new CrdtFileSystem(store);
    const bash = mountAtWorkspace(fs);
    store.editAfterMirror('log.md', (text) => text.insert(text.length, 'second\n'));

    await bash.exec('echo third >> log.md');

    const [document] = fs.stagedChanges().documents;
    expect(document?.baseVersion).toEqual({ epoch: 'e1', seq: 2 });
    expect(store.applyToHead('log.md', await store.stagedUpdateOf(document))).toBe(
      'first\nsecond\nthird\n',
    );
  });

  test('a created file stages its whole content as a document with no seed', async () => {
    const store = memoryStore({});
    const fs = new CrdtFileSystem(store);
    const bash = mountAtWorkspace(fs);

    await bash.exec("mkdir -p src && cat > src/a.ts <<'EOF'\nexport const a = 1;\nEOF");

    const [document] = fs.stagedChanges().documents;
    expect(document).toMatchObject({
      path: 'src/a.ts',
      documentPath: undefined,
      baseVersion: undefined,
    });
    const doc = new Y.Doc();
    Y.applyUpdate(doc, await store.stagedUpdateOf(document));
    expect(doc.getText('source').toString()).toBe('export const a = 1;\n');
  });

  test('the staged byte count tracks deltas, not whole documents', async () => {
    const lines = Array.from({ length: 4000 }, (_, i) => `line ${i} of a long document\n`);
    const store = memoryStore({ 'big.md': lines.join('') });
    const fs = new CrdtFileSystem(store);
    const bash = mountAtWorkspace(fs);

    await bash.exec("sed -i 's/^line 1234 of/LINE 1234 OF/' big.md");

    const { stagedBytes } = fs.stagedChanges();
    expect(store.headText('big.md').length).toBeGreaterThan(100_000);
    expect(stagedBytes).toBeGreaterThan(0);
    expect(stagedBytes).toBeLessThan(1024);
  });

  test('an append to a long file with no line breaks stages only the appended characters', async () => {
    const blob = 'QUJD'.repeat(25_600);
    const store = memoryStore({ '.tmp-chunks.md': blob });
    const fs = new CrdtFileSystem(store);
    const bash = mountAtWorkspace(fs);

    await bash.exec("printf 'x' >> .tmp-chunks.md");

    const { documents, stagedBytes } = fs.stagedChanges();
    expect(blob.length).toBe(102_400);
    expect(store.applyToHead('.tmp-chunks.md', await store.stagedUpdateOf(documents[0]))).toBe(
      `${blob}x`,
    );
    expect(stagedBytes).toBeLessThan(1024);
  });
});

function replay(updates: readonly Uint8Array[]): Y.Doc {
  const doc = new Y.Doc();
  for (const update of updates) Y.applyUpdate(doc, update);
  return doc;
}

function redeletedUnits(seed: Y.Doc, update: Uint8Array): number {
  const deleted = Y.createDeleteSetFromStructStore(seed.store);
  let units = 0;
  for (const [client, ranges] of Y.decodeUpdate(update).ds.clients) {
    for (const { clock, len } of ranges) {
      for (let offset = 0; offset < len; offset++) {
        if (Y.isDeleted(deleted, Y.createID(client, clock + offset))) units++;
      }
    }
  }
  return units;
}

function seededRandom(seed: number): (bound: number) => number {
  let state = seed;
  return (bound) => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state % bound;
  };
}

function churn(store: ReturnType<typeof memoryStore>, name: string, rounds: number): void {
  for (let round = 0; round < rounds; round++) {
    store.editAfterMirror(name, (text) => {
      const at = (round * 37) % Math.max(1, text.length - 20);
      text.delete(at, Math.min(5, text.length - at));
      text.insert(at, `r${round}`);
    });
  }
  store.catchUpMirror(name);
}

describe('CrdtFileSystem staged deletions', () => {
  const list = Array.from({ length: 200 }, (_, i) => `- item ${i} done\n`).join('');

  test('an append to a document with a long deletion history stages none of the old deletions', async () => {
    const store = memoryStore({ 'notes.md': list });
    churn(store, 'notes.md', 100);
    const head = store.headText('notes.md');
    const fs = new CrdtFileSystem(store);

    await mountAtWorkspace(fs).exec("echo 'one more' >> notes.md");

    const [document] = fs.stagedChanges().documents;
    const update = await store.stagedUpdateOf(document);
    expect(store.applyToHead('notes.md', update)).toBe(`${head}one more\n`);
    expect(Y.decodeUpdate(update).ds.clients.size).toBe(0);
    expect(update.byteLength).toBeLessThan(64);
  });

  test('an edit to a document with a long deletion history stages only the deletions it makes', async () => {
    const store = memoryStore({ 'notes.md': list });
    churn(store, 'notes.md', 100);
    const head = store.headText('notes.md');
    const fs = new CrdtFileSystem(store);

    await mountAtWorkspace(fs).exec("sed -i '$d' notes.md && echo 'last' >> notes.md");

    const [document] = fs.stagedChanges().documents;
    const update = await store.stagedUpdateOf(document);
    const seed = replay(store.log('notes.md'));
    const lines = head.split('\n');
    expect(store.applyToHead('notes.md', update)).toBe(`${lines.slice(0, -2).join('\n')}\nlast\n`);
    expect(Y.decodeUpdate(update).ds.clients.size).toBeGreaterThan(0);
    expect(redeletedUnits(seed, update)).toBe(0);
    expect(update.byteLength).toBeLessThan(256);
    seed.destroy();
  });

  test('replaying a log of staged writes reaches the same state as replaying full-delete-set rows', async () => {
    for (let run = 0; run < 40; run++) {
      const random = seededRandom(run + 1);
      const store = memoryStore({ 'doc.md': list.slice(0, 600) });
      const fullDeleteSetLog: Uint8Array[] = [...store.log('doc.md')];
      const commands = [
        () => `sed -i '${1 + random(8)}d' doc.md`,
        () => `sed -i '${1 + random(8)}s/item/ITEM ${random(99)}/' doc.md`,
        () => `echo 'appended ${random(99)}' >> doc.md`,
        () => `sed -i 's/done/d${random(9)}/g' doc.md`,
        () => `printf 'rewritten ${random(99)}\\n' > doc.md`,
        () => `sed -i '${1 + random(8)}d' doc.md && echo 'moved ${random(99)}' >> doc.md`,
      ];
      for (let step = 0; step < 12; step++) {
        if (random(3) === 0) {
          store.editAfterMirror('doc.md', (text) => {
            const at = random(Math.max(1, text.length));
            text.delete(at, Math.min(1 + random(6), text.length - at));
            text.insert(at, `h${step}`);
          });
          fullDeleteSetLog.push(store.log('doc.md').at(-1) ?? new Uint8Array());
          if (random(2) === 0) store.catchUpMirror('doc.md');
          continue;
        }
        const fs = new CrdtFileSystem(store);
        const command = commands[random(commands.length)]?.() ?? '';
        await mountAtWorkspace(fs).exec(command);
        const [document] = fs.stagedChanges().documents;
        if (!document) continue;
        const seedSeq = document.baseVersion?.seq ?? 0;
        const update = await store.stagedUpdateOf(document);
        const seed = replay(store.log('doc.md').slice(0, seedSeq));
        expect(redeletedUnits(seed, update)).toBe(0);
        const oracle = new InMemoryFs();
        oracle.writeFileSync('/doc.md', seed.getText('source').toString());
        await mountAtWorkspace(oracle).exec(command);
        Y.applyUpdate(seed, update);
        expect(seed.getText('source').toString()).toBe(await oracle.readFile('/doc.md'));
        seed.destroy();
        const oldSeed = replay(fullDeleteSetLog.slice(0, seedSeq));
        const oldVector = Y.encodeStateVector(oldSeed);
        Y.applyUpdate(oldSeed, update);
        const fullDeleteSetRow = Y.encodeStateAsUpdate(oldSeed, oldVector);
        oldSeed.destroy();
        store.commit('doc.md', update);
        fullDeleteSetLog.push(fullDeleteSetRow);
        if (random(2) === 0) store.catchUpMirror('doc.md');
      }
      const log = store.log('doc.md');
      const replayed = replay(log);
      const replayedReference = replay(fullDeleteSetLog);
      const cut = 1 + random(log.length);
      const keyframed = replay([
        Y.encodeStateAsUpdate(replay(log.slice(0, cut))),
        ...log.slice(cut),
      ]);
      for (const candidate of [replayedReference, keyframed]) {
        expect(candidate.getText('source').toString()).toBe(replayed.getText('source').toString());
        expect(Y.equalSnapshots(Y.snapshot(candidate), Y.snapshot(replayed))).toBe(true);
      }
      for (const doc of [replayed, replayedReference, keyframed]) doc.destroy();
    }
  }, 60_000);
});

const NO_CATALOG_CHANGES = {
  deletedDocs: [],
  renamedDocs: [],
  deletedFolders: [],
  createdFolders: [],
  renamedFolders: [],
  renamedAssets: [],
  deletedAssets: [],
  createdAssets: [],
};

describe('CrdtFileSystem mutation set', () => {
  async function run(files: Record<string, string>, command: string, folders: string[] = []) {
    const fs = new CrdtFileSystem(memoryStore(files, folders));
    const result = await mountAtWorkspace(fs).exec(command);
    return { result, changes: fs.stagedChanges() };
  }

  test('lists every store mutation of a compound command in the order it happened', async () => {
    const { result, changes } = await run(
      { 'old.md': 'old\n', 'old2.md': 'two\n', 'gone.md': 'bye\n' },
      'echo a > new.md && echo b >> old.md && mkdir -p dir/sub && mv old2.md dir/moved.md && rm gone.md',
    );

    expect(result.exitCode).toBe(0);
    expect(changes.wrote).toEqual([
      { path: 'new.md', op: 'create', bytes: 2 },
      { path: 'old.md', op: 'update', bytes: 6 },
      { path: 'dir', op: 'mkdir' },
      { path: 'dir/sub', op: 'mkdir' },
      { path: 'dir/moved.md', op: 'rename', from: 'old2.md' },
      { path: 'gone.md', op: 'delete' },
    ]);
    expect(changes.unchanged).toEqual([]);
  });

  test('a read-only command stages nothing', async () => {
    const { changes } = await run({ 'a.md': 'a\n' }, 'cat a.md && ls -R && grep -r a .');

    expect(changes).toEqual({
      wrote: [],
      unchanged: [],
      documents: [],
      files: [],
      catalog: NO_CATALOG_CHANGES,
      movedDocs: [],
      movedAssets: [],
      stagedBytes: 0,
      assetLinkRewrites: 0,
      linkRewriteOnlyDocuments: 0,
    });
  });

  test('a sed with no match is reported under unchanged and stages nothing', async () => {
    const { result, changes } = await run({ 'f.md': 'text\n' }, "sed -i 's/absent/x/' f.md");

    expect(result.exitCode).toBe(0);
    expect(changes).toEqual({
      wrote: [],
      unchanged: [{ path: 'f.md', op: 'update' }],
      documents: [],
      files: [],
      catalog: NO_CATALOG_CHANGES,
      movedDocs: [],
      movedAssets: [],
      stagedBytes: 0,
      assetLinkRewrites: 0,
      linkRewriteOnlyDocuments: 0,
    });
  });

  test('chmod and touch on an existing document apply nothing and are reported', async () => {
    const { result, changes } = await run({ 'f.md': 'text\n' }, 'chmod +x f.md && touch f.md');

    expect(result.exitCode).toBe(0);
    expect(changes.wrote).toEqual([]);
    expect(changes.unchanged).toEqual([
      { path: 'f.md', op: 'chmod' },
      { path: 'f.md', op: 'utimes' },
    ]);
  });

  test('touch on a new path creates an empty document', async () => {
    const { changes } = await run({}, 'touch empty.md');

    expect(changes.wrote).toEqual([{ path: 'empty.md', op: 'create', bytes: 0 }]);
    expect(changes.unchanged).toEqual([]);
  });

  test('an edit reverted within the command nets to unchanged', async () => {
    const { changes } = await run(
      { 'f.md': 'alpha\n' },
      "sed -i 's/alpha/beta/' f.md && sed -i 's/beta/alpha/' f.md",
    );

    expect(changes.wrote).toEqual([]);
    expect(changes.documents).toEqual([]);
    expect(changes.stagedBytes).toBe(0);
    expect(changes.unchanged).toEqual([{ path: 'f.md', op: 'update' }]);
  });

  test('a file created and removed in one command leaves nothing', async () => {
    const { changes } = await run({}, 'echo x > tmp.md && rm tmp.md');

    expect(changes).toEqual({
      wrote: [],
      unchanged: [],
      documents: [],
      files: [],
      catalog: NO_CATALOG_CHANGES,
      movedDocs: [],
      movedAssets: [],
      stagedBytes: 0,
      assetLinkRewrites: 0,
      linkRewriteOnlyDocuments: 0,
    });
  });

  test('moving a folder stages one folder rename that carries everything under it', async () => {
    const { changes } = await run(
      { 'notes/a.md': 'a\n', 'notes/deep/b.md': 'b\n' },
      'mv notes archive',
    );

    expect(changes.wrote).toEqual([{ path: 'archive', op: 'rename', from: 'notes' }]);
    expect(changes.catalog).toEqual({
      ...NO_CATALOG_CHANGES,
      renamedFolders: [{ from: 'notes', to: 'archive' }],
    });
    expect(changes.documents).toEqual([]);
  });

  test('a folder moved, then edited, entered and left in one command stages the folder rename beside each change under it', async () => {
    const { changes } = await run(
      { 'notes/a.md': 'a\n', 'notes/b.md': 'b\n', 'notes/deep/c.md': 'c\n', 'loose.md': 'l\n' },
      'mv notes archive && echo more >> archive/a.md && mv archive/b.md b.md && mv loose.md archive/deep/loose.md && mkdir notes',
    );

    expect(changes.wrote).toEqual([
      { path: 'archive', op: 'rename', from: 'notes' },
      { path: 'archive/a.md', op: 'update', bytes: 7 },
      { path: 'b.md', op: 'rename', from: 'notes/b.md' },
      { path: 'archive/deep/loose.md', op: 'rename', from: 'loose.md' },
      { path: 'notes', op: 'mkdir' },
    ]);
    expect(changes.catalog).toEqual({
      ...NO_CATALOG_CHANGES,
      renamedFolders: [{ from: 'notes', to: 'archive' }],
      renamedDocs: [
        { from: 'loose.md', to: 'archive/deep/loose.md' },
        { from: 'notes/b.md', to: 'b.md' },
      ],
      createdFolders: ['notes'],
    });
    expect(changes.documents).toMatchObject([{ path: 'archive/a.md', documentPath: 'notes/a.md' }]);
  });

  test('a folder moved inside a moved folder stages its own rename, and a folder swap stages both', async () => {
    const nested = await run(
      { 'a/one.md': '1\n', 'a/sub/two.md': '2\n' },
      'mv a b && mv b/sub b/moved',
    );
    expect(nested.changes.catalog.renamedFolders).toEqual([
      { from: 'a', to: 'b' },
      { from: 'a/sub', to: 'b/moved' },
    ]);
    expect(nested.changes.catalog.renamedDocs).toEqual([]);

    const swap = await run({ 'a/one.md': '1\n', 'b/two.md': '2\n' }, 'mv a t && mv b a && mv t b');
    expect(swap.changes.catalog).toEqual({
      ...NO_CATALOG_CHANGES,
      renamedFolders: [
        { from: 'b', to: 'a' },
        { from: 'a', to: 'b' },
      ],
    });
  });

  test('a folder removed and recreated at its own path stays that folder, while one recreated where a moved folder stood is new', async () => {
    const recreated = await run({ 'a/one.md': '1\n' }, 'rm -r a && mkdir a');
    expect(recreated.changes.catalog).toEqual({
      ...NO_CATALOG_CHANGES,
      deletedDocs: [{ path: 'a/one.md' }],
    });

    const replaced = await run({ 'a/one.md': '1\n', 'b/two.md': '2\n' }, 'rm -r b && mv a b');
    expect(replaced.changes.catalog).toEqual({
      ...NO_CATALOG_CHANGES,
      deletedDocs: [{ path: 'b/two.md' }],
      deletedFolders: ['b'],
      renamedFolders: [{ from: 'a', to: 'b' }],
    });
  });

  test('a moved and edited document reports both the rename and the update', async () => {
    const { changes } = await run({ 'a.md': 'one\n' }, "mv a.md b.md && sed -i 's/one/two/' b.md");

    expect(changes.wrote).toEqual([
      { path: 'b.md', op: 'rename', from: 'a.md' },
      { path: 'b.md', op: 'update', bytes: 4 },
    ]);
    expect(changes.documents).toMatchObject([{ path: 'b.md', documentPath: 'a.md' }]);
  });

  test('moving onto an existing document writes into it and deletes the moved one', async () => {
    const result = await run({ 'a.md': 'a\n', 'b.md': 'b\n' }, 'mv a.md b.md');

    expect(result.changes.wrote).toEqual([
      { path: 'a.md', op: 'delete' },
      { path: 'b.md', op: 'update', bytes: 2 },
    ]);
    expect(result.changes.catalog.renamedDocs).toEqual([]);
    expect(result.changes.catalog.deletedDocs).toEqual([{ path: 'a.md' }]);
    expect(result.changes.documents.map((document) => document.documentPath)).toEqual(['b.md']);
  });

  test.each([
    ['removed and recreated', "rm b.md && printf 'new\\n' > b.md"],
    ['replaced by a moved temp file', "printf 'new\\n' > tmp.md && mv tmp.md b.md"],
    [
      'removed, then replaced by a moved temp file',
      "printf 'new\\n' > tmp.md && rm b.md && mv tmp.md b.md",
    ],
  ])('a document %s in one command keeps its identity', async (_, command) => {
    const { changes } = await run({ 'b.md': 'b\n' }, command);

    expect(changes.wrote).toEqual([{ path: 'b.md', op: 'update', bytes: 4 }]);
    expect(changes.catalog.deletedDocs).toEqual([]);
    expect(changes.documents.map((document) => document.documentPath)).toEqual(['b.md']);
  });

  test('the catalog plan names deleted documents by stored name and only the outermost deleted folder', async () => {
    const { changes } = await run(
      { 'notes/a.md': 'a\n', 'notes/deep/b.md': 'b\n', 'old/x.ts': 'x\n', 'gone.md': 'g\n' },
      'mv notes archive && rm -r old && rm gone.md && mkdir -p fresh/sub',
      ['old/empty/leaf'],
    );

    expect({
      ...changes.catalog,
      deletedFolders: [...changes.catalog.deletedFolders].sort(),
    }).toEqual({
      deletedDocs: [{ path: 'old/x.ts' }, { path: 'gone.md' }],
      renamedDocs: [],
      deletedFolders: ['old'],
      createdFolders: ['fresh', 'fresh/sub'],
      renamedFolders: [{ from: 'notes', to: 'archive' }],
      renamedAssets: [],
      deletedAssets: [],
      createdAssets: [],
    });
  });

  test('removing a folder deletes every document under it', async () => {
    const { changes } = await run(
      { 'notes/a.md': 'a\n', 'notes/b.md': 'b\n', 'keep.md': 'k\n' },
      'rm -r notes',
    );

    expect(changes.wrote).toEqual([
      { path: 'notes/a.md', op: 'delete' },
      { path: 'notes/b.md', op: 'delete' },
      { path: 'notes', op: 'delete' },
    ]);
  });

  test('copying a folder creates every document under the copy', async () => {
    const { changes } = await run(
      { 'notes/a.md': 'aa\n', 'notes/sub/b.ts': 'b\n' },
      'cp -r notes copy',
    );

    expect(changes.wrote).toEqual([
      { path: 'copy', op: 'mkdir' },
      { path: 'copy/a.md', op: 'create', bytes: 3 },
      { path: 'copy/sub', op: 'mkdir' },
      { path: 'copy/sub/b.ts', op: 'create', bytes: 2 },
    ]);
  });
});

describe('CrdtFileSystem over assets', () => {
  const LOGO_MODIFIED = Date.UTC(2026, 8, 1, 12, 0);
  const assets: StoreOptions['assets'] = {
    'img/logo.png': { byteLength: 48 * 1024, contentModifiedAt: LOGO_MODIFIED },
    'img/photo.png': { byteLength: 3, state: 'uploading' },
    'img/clip.mp4': { byteLength: 9, state: 'unfinished' },
    'only/empty.bin': { byteLength: 0, contentModifiedAt: Date.UTC(2026, 8, 2) },
  };
  const pages = { 'notes.md': '# Notes\n', 'img/readme.md': 'r\n' };

  function project(
    extra: StoreOptions['assets'] = {},
    files: Record<string, string> = pages,
  ): { store: ReturnType<typeof memoryStore>; fs: CrdtFileSystem; bash: Bash } {
    const store = memoryStore(files, [], { assets: { ...assets, ...extra } });
    const fs = new CrdtFileSystem(store);
    return { store, fs, bash: mountAtWorkspace(fs) };
  }

  test('ls, find, tree, globs and test -f list every asset and held upload beside the pages', async () => {
    const { bash } = project();

    expect((await bash.exec('ls img')).stdout).toBe('clip.mp4\nlogo.png\nphoto.png\nreadme.md\n');
    expect((await bash.exec("find . -name '*.png' | sort")).stdout).toBe(
      './img/logo.png\n./img/photo.png\n',
    );
    expect((await bash.exec('echo img/*.png')).stdout).toBe('img/logo.png img/photo.png\n');
    expect((await bash.exec('[ -f img/logo.png ] && echo file')).stdout).toBe('file\n');
    expect((await bash.exec('tree only')).stdout).toBe(
      'only\n`-- empty.bin\n\n0 directories, 1 file\n',
    );
  });

  test('stat, ls -l and du answer an asset from its record: byte length, content time and mode 0644', async () => {
    const { bash } = project();

    expect((await bash.exec('stat img/logo.png')).stdout).toBe(
      '  File: img/logo.png\n  Size: 49152\t\tBlocks: 96\nAccess: (0644/-rw-r--r--)\nModify: 2026-09-01T12:00:00.000Z\n',
    );
    expect((await bash.exec('stat img')).stdout).toContain('Modify: 2026-09-01T12:00:00.000Z\n');
    const long = (await bash.exec('ls -l img')).stdout.split('\n');
    expect(long.find((line) => line.endsWith(' logo.png'))).toMatch(/^-rw-r--r-- .* 49152 /);
    expect(long.find((line) => line.endsWith(' photo.png'))).toMatch(/^-rw-r--r-- .* 3 /);
    expect(long.find((line) => line.endsWith(' clip.mp4'))).toMatch(/^-rw-r--r-- .* 9 /);
    expect((await bash.exec('du -a img')).stdout).toContain('48\timg/logo.png\n');
  });

  test('a folder holding only assets is not empty, so rmdir and rm fail without a refusal', async () => {
    const { store, fs, bash } = project();

    const rmdir = await bash.exec('rmdir only');
    const rm = await bash.exec('rm only');

    expect(rmdir).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('not empty') });
    expect(rm.exitCode).toBe(1);
    expect(store.refusals.entries()).toEqual([]);
    expect(fs.stagedChanges().wrote).toEqual([]);
  });

  test('assets under reserved and hidden folders stay out of the tree', async () => {
    const { bash } = project({
      '.openknowledge/theme.png': { byteLength: 1 },
      'img/.openknowledge/mark.png': { byteLength: 1 },
      'img/.git/blob.png': { byteLength: 1 },
    });

    expect((await bash.exec('find . | sort')).stdout).toBe(
      '.\n./img\n./img/clip.mp4\n./img/logo.png\n./img/photo.png\n./img/readme.md\n./notes.md\n./only\n./only/empty.bin\n',
    );
  });

  test('listing assets never stats or reads stored content, even for a zero-byte asset', async () => {
    const { store, bash } = project();

    const result = await bash.exec('ls -l only && stat only/empty.bin && du -a only');

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Size: 0\t');
    expect(store.calls.statStoredHeads).toBe(0);
    expect(store.counts).toEqual({ mirrorReads: 0, headReads: 0, replays: 0 });
  });

  test('reading an asset fails only that reader and the command goes on without a refusal', async () => {
    const { store, bash } = project();

    const result = await bash.exec('cat notes.md img/logo.png; echo after');

    expect(result).toMatchObject({ exitCode: 0, stdout: '# Notes\nafter\n' });
    expect(result.stderr).toContain('img/logo.png');
    expect(store.refusals.entries()).toEqual([]);
  });

  test('a binary asset read gives the reader no bytes and is noted once, never refused', async () => {
    const { store, fs, bash } = project();

    const result = await bash.exec(
      'cat img/logo.png img/logo.png; wc -c < img/logo.png; od -c img/logo.png; echo after',
    );

    expect(result.stdout).toBe('after\n');
    expect(store.refusals.entries()).toEqual([]);
    expect(store.calls.assetReads).toBe(0);
    expect(fs.assetReads()).toEqual([
      { path: 'img/logo.png', outcome: 'binary', type: 'image/png', size: 48 * 1024 },
    ]);
  });

  test('a text asset prints its stored bytes to cat, grep -r and wc like a page', async () => {
    const csv = 'id,name\n1,foo\n2,bar\n';
    const { store, fs, bash } = project({
      'data/rows.csv': { byteLength: Buffer.byteLength(csv), content: csv },
      'data/shape.svg': { byteLength: 6, content: '<svg/>' },
    });

    expect((await bash.exec('cat data/rows.csv')).stdout).toBe(csv);
    expect((await bash.exec('grep -r foo data')).stdout).toBe('data/rows.csv:1,foo\n');
    expect((await bash.exec('wc -l < data/rows.csv')).stdout.trim()).toBe('3');
    expect((await bash.exec('cat data/shape.svg')).stdout).toBe('<svg/>');
    expect(store.refusals.entries()).toEqual([]);
    expect(fs.assetReads()).toEqual([]);
  });

  test('text asset reads spend the read budget; binary reads spend none', async () => {
    const extra = {
      'a.csv': { byteLength: 2, content: 'a\n' },
      'b.csv': { byteLength: 2, content: 'b\n' },
      'c.csv': { byteLength: 2, content: 'c\n' },
    };
    const store = memoryStore({}, [], { assets: { ...assets, ...extra } });
    const binary = new CrdtFileSystem({ ...store, readBudget: { files: 2, bytes: 1024 } });
    await mountAtWorkspace(binary).exec(
      'cat img/logo.png img/logo.png img/logo.png only/empty.bin',
    );
    expect(store.refusals.entries()).toEqual([]);

    const text = new CrdtFileSystem({ ...store, readBudget: { files: 2, bytes: 1024 } });
    await mountAtWorkspace(text).exec('cat a.csv b.csv c.csv');
    expect(store.refusals.entries()).toEqual([
      expect.objectContaining({ code: 'exec-budget-exceeded', path: 'c.csv' }),
    ]);
  });

  test.each([
    ['whose store read fails', { failingAssetReads: ['bad.csv'] }, true],
    ['on a host with no asset reader', {}, false],
  ])('a text asset %s is noted unreadable and the command goes on', async (_, options, served) => {
    const store = memoryStore(pages, [], {
      assets: { 'bad.csv': { byteLength: 2, content: 'x\n' } },
      ...options,
    });
    const fs = new CrdtFileSystem(served ? store : { ...store, assets: undefined });

    const result = await mountAtWorkspace(fs).exec('cat bad.csv; echo after');

    expect(result.stdout).toBe('after\n');
    expect(store.refusals.entries()).toEqual([]);
    expect(fs.assetReads()).toEqual([
      { path: 'bad.csv', outcome: 'unreadable', type: 'text/csv', size: 2 },
    ]);
  });

  test('a held upload is not readable, noted not ready while uploading and stopped once it stopped', async () => {
    const { store, fs, bash } = project();

    const result = await bash.exec('cat img/photo.png img/clip.mp4; echo after');

    expect(result.stdout).toBe('after\n');
    expect(store.refusals.entries()).toEqual([]);
    expect(fs.assetReads()).toEqual([
      { path: 'img/photo.png', outcome: 'not-ready', type: 'application/octet-stream', size: 3 },
      { path: 'img/clip.mp4', outcome: 'stopped', type: 'application/octet-stream', size: 9 },
    ]);
  });

  test('moving and removing assets stage asset renames and deletes, reported as assets', async () => {
    const { fs, bash } = project({ 'a.png': { byteLength: 1 }, 'b.png': { byteLength: 1 } });

    const result = await bash.exec(
      'mkdir brand && mv img/logo.png brand/logo.png && mv *.png brand/ && rm only/empty.bin && rm -f gone.png',
    );

    expect(result.exitCode).toBe(0);
    const changes = fs.stagedChanges();
    expect(changes.wrote).toEqual([
      { path: 'brand', op: 'mkdir' },
      { path: 'brand/logo.png', op: 'rename', from: 'img/logo.png', kind: 'asset' },
      { path: 'brand/a.png', op: 'rename', from: 'a.png', kind: 'asset' },
      { path: 'brand/b.png', op: 'rename', from: 'b.png', kind: 'asset' },
      { path: 'only/empty.bin', op: 'delete', kind: 'asset' },
    ]);
    expect(changes.catalog).toEqual({
      ...NO_CATALOG_CHANGES,
      createdFolders: ['brand'],
      renamedAssets: [
        { from: 'a.png', to: 'brand/a.png' },
        { from: 'b.png', to: 'brand/b.png' },
        { from: 'img/logo.png', to: 'brand/logo.png' },
      ],
      deletedAssets: ['only/empty.bin'],
    });
    expect(changes.documents).toEqual([]);
  });

  test('rm -r of a folder lists every asset and held upload under it beside the folder delete', async () => {
    const { fs, bash } = project();

    expect((await bash.exec('rm -r img')).exitCode).toBe(0);

    const changes = fs.stagedChanges();
    expect(changes.wrote).toEqual(
      expect.arrayContaining([
        { path: 'img/logo.png', op: 'delete', kind: 'asset' },
        { path: 'img/photo.png', op: 'delete', kind: 'asset' },
        { path: 'img/clip.mp4', op: 'delete', kind: 'asset' },
        { path: 'img/readme.md', op: 'delete' },
        { path: 'img', op: 'delete' },
      ]),
    );
    expect(changes.wrote).toHaveLength(5);
    expect([...changes.catalog.deletedAssets].sort()).toEqual([
      'img/clip.mp4',
      'img/logo.png',
      'img/photo.png',
    ]);
    expect(changes.catalog.deletedFolders).toEqual(['img']);
  });

  test('assets carried by a folder move are not staged on their own, unless they move again', async () => {
    const carried = project();
    await carried.bash.exec('mv img media');
    expect(carried.fs.stagedChanges().catalog).toEqual({
      ...NO_CATALOG_CHANGES,
      renamedFolders: [{ from: 'img', to: 'media' }],
    });

    const moved = project();
    await moved.bash.exec('mv img media && mv media/logo.png media/mark.png && rm media/clip.mp4');
    expect(moved.fs.stagedChanges().catalog).toEqual({
      ...NO_CATALOG_CHANGES,
      renamedFolders: [{ from: 'img', to: 'media' }],
      renamedAssets: [{ from: 'img/logo.png', to: 'media/mark.png' }],
      deletedAssets: ['img/clip.mp4'],
    });
  });

  test.each([
    ['mkdir brand && touch brand/logo.png && mv img/logo.png brand/logo.png', 'brand/logo.png'],
    ['mv img/logo.png img/photo.png', 'img/photo.png'],
    ['mv notes.md img/logo.png', 'img/logo.png'],
    ['echo x > img/logo.png', 'img/logo.png'],
    ['echo x >> img/logo.png', 'img/logo.png'],
    ['echo x | tee img/logo.png', 'img/logo.png'],
    ['mkdir img/logo.png', 'img/logo.png'],
    ['cp notes.md img/logo.png', 'img/logo.png'],
    ['mv img/logo.png notes.md', 'notes.md'],
    ['cp img/logo.png img/readme.md', 'img/readme.md'],
  ])('%s is refused name-collision', async (command, path) => {
    const { store, fs, bash } = project();

    const result = await execSettled(bash, command);

    expect(result.exitCode).not.toBe(0);
    expect(store.refusals.entries()).toEqual([
      expect.objectContaining({ code: 'name-collision', path }),
    ]);
    expect(fs.stagedChanges().catalog).toMatchObject({ renamedAssets: [], createdAssets: [] });
  });

  test.each([
    ['mv img/logo.png img/CLIP.MP4', 'img/CLIP.MP4', 'img/clip.mp4'],
    ['mv notes.md img/LOGO.PNG', 'img/LOGO.PNG', 'img/logo.png'],
    ['mv img/logo.png img/README.MD', 'img/README.MD', 'img/readme.md'],
    ['touch img/LOGO.PNG', 'img/LOGO.PNG', 'img/logo.png'],
    ['mkdir -p img/Logo.png/deep', 'img/Logo.png/deep', 'img/logo.png'],
    ['cp notes.md img/LOGO.PNG', 'img/LOGO.PNG', 'img/logo.png'],
    ['mv only img/LOGO.png', 'img/LOGO.png', 'img/logo.png'],
    ['mv img/logo.png ONLY', 'ONLY', 'only'],
    ['cp img/logo.png img/Readme.md', 'img/Readme.md', 'img/readme.md'],
    ['cp img/logo.png img/PHOTO.PNG', 'img/PHOTO.PNG', 'img/photo.png'],
    ['cp img/logo.png only/EMPTY.BIN', 'only/EMPTY.BIN', 'only/empty.bin'],
    ['cp img/logo.png ONLY', 'ONLY', 'only'],
    ['cp -r img only/EMPTY.BIN', 'only/EMPTY.BIN', 'only/empty.bin'],
  ])('%s is refused as a case clash naming %s', async (command, path, existing) => {
    const { store, fs, bash } = project();

    const result = await execSettled(bash, command);

    expect(result.exitCode).not.toBe(0);
    expect(store.refusals.entries()).toEqual([
      expect.objectContaining({ code: 'case-clash', path, detail: existing }),
    ]);
    expect(fs.stagedChanges().catalog).toMatchObject({ renamedAssets: [], createdAssets: [] });
  });

  test('chmod and touch on an asset change nothing and are reported under unchanged', async () => {
    const { store, fs, bash } = project();

    expect((await bash.exec('chmod +x img/logo.png && touch img/logo.png')).exitCode).toBe(0);

    expect(fs.stagedChanges()).toMatchObject({
      wrote: [],
      unchanged: [
        { path: 'img/logo.png', op: 'chmod' },
        { path: 'img/logo.png', op: 'utimes' },
      ],
      catalog: NO_CATALOG_CHANGES,
    });
    expect(store.refusals.entries()).toEqual([]);
  });

  test.each([['ln img/logo.png l.png', 'l.png']])(
    '%s is refused as for a page',
    async (command, path) => {
      const { store, bash } = project();

      await bash.exec(command);

      expect(store.refusals.entries()).toEqual([
        expect.objectContaining({ code: 'symlink-unsupported', path }),
      ]);
    },
  );

  test('a page and an asset already stored under one name list once, as the page', async () => {
    const { fs, bash } = project({ 'data.csv': { byteLength: 7 } }, { 'data.csv': 'a,b\n' });

    expect((await bash.exec('ls')).stdout).toBe('data.csv\nimg\nonly\n');
    expect((await bash.exec('cat data.csv')).stdout).toBe('a,b\n');
    await bash.exec('rm data.csv');
    expect(fs.stagedChanges().catalog).toMatchObject({
      deletedDocs: [{ path: 'data.csv' }],
      deletedAssets: [],
    });
  });

  test('cp of an asset stages a copy of its record without reading it, and survives rm of the source', async () => {
    const { store, fs, bash } = project();

    const result = await bash.exec(
      'cp img/logo.png img/logo-2.png && cp img/logo-2.png top.png && rm img/logo.png',
    );

    expect(result.exitCode).toBe(0);
    const changes = fs.stagedChanges();
    expect(changes.wrote).toEqual([
      { path: 'img/logo-2.png', op: 'create', kind: 'asset' },
      { path: 'top.png', op: 'create', kind: 'asset' },
      { path: 'img/logo.png', op: 'delete', kind: 'asset' },
    ]);
    expect(changes.catalog).toEqual({
      ...NO_CATALOG_CHANGES,
      createdAssets: [
        { from: 'img/logo.png', to: 'img/logo-2.png' },
        { from: 'img/logo.png', to: 'top.png' },
      ],
      deletedAssets: ['img/logo.png'],
    });
    expect((await bash.exec('stat top.png')).stdout).toContain('Size: 49152\t');
    expect(fs.assetReads()).toEqual([]);
    expect(store.calls.assetReads).toBe(0);
    expect(store.refusals.entries()).toEqual([]);
  });

  test('a copied asset moved or removed in the same command stages only where it ends up', async () => {
    const { fs, bash } = project();

    await bash.exec(
      'cp img/logo.png a.png && mv a.png only/b.png && cp img/logo.png c.png && rm c.png',
    );

    expect(fs.stagedChanges().catalog).toEqual({
      ...NO_CATALOG_CHANGES,
      createdAssets: [{ from: 'img/logo.png', to: 'only/b.png' }],
    });
  });

  test('cp -r copies completed assets and pages, skipping held uploads with a note', async () => {
    const { store, fs, bash } = project();

    expect((await bash.exec('cp -r img copy')).exitCode).toBe(0);

    const changes = fs.stagedChanges();
    expect(changes.wrote).toEqual([
      { path: 'copy', op: 'mkdir' },
      { path: 'copy/logo.png', op: 'create', kind: 'asset' },
      { path: 'copy/readme.md', op: 'create', bytes: 2 },
    ]);
    expect(changes.catalog.createdAssets).toEqual([{ from: 'img/logo.png', to: 'copy/logo.png' }]);
    expect(fs.assetReads()).toEqual([
      {
        path: 'img/clip.mp4',
        outcome: 'stopped-not-copied',
        type: 'application/octet-stream',
        size: 9,
      },
      { path: 'img/photo.png', outcome: 'not-copied', type: 'application/octet-stream', size: 3 },
    ]);
    expect(store.refusals.entries()).toEqual([]);
  });

  test('cp of a held upload fails only that copy, with a note and no refusal', async () => {
    const { store, fs, bash } = project();

    const result = await bash.exec('cp img/photo.png x.png; echo after');

    expect(result.stdout).toBe('after\n');
    expect(result.stderr).toContain('img/photo.png');
    expect(fs.stagedChanges().catalog).toEqual(NO_CATALOG_CHANGES);
    expect(fs.assetReads()).toEqual([
      { path: 'img/photo.png', outcome: 'not-copied', type: 'application/octet-stream', size: 3 },
    ]);
    expect(store.refusals.entries()).toEqual([]);
  });
});

describe('CrdtFileSystem write errors follow POSIX', () => {
  async function run(command: string) {
    const fs = new CrdtFileSystem(memoryStore({ 'a.md': 'a\n', 'd/x.md': 'x\n' }));
    const result = await mountAtWorkspace(fs).exec(command);
    return { result, changes: fs.stagedChanges() };
  }

  test.each([
    ['mkdir d', 'File exists'],
    ['mkdir q/r', 'No such file or directory'],
    ['rm d', 'Is a directory'],
    ['rm missing.md', 'No such file or directory'],
    ['mv missing.md b.md', 'No such file or directory'],
    ['mv a.md nodir/a.md', 'No such file or directory'],
    ['cp d d2', 'directory'],
    ['mv d d/sub', ''],
    ['cp -r d d/sub', ''],
  ])('%s fails and stages nothing', async (command, message) => {
    const { result, changes } = await run(command);

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain(message);
    expect(changes.wrote).toEqual([]);
    expect(changes.documents).toEqual([]);
  });

  test('a write under a path whose parent is a file is refused with ENOTDIR', async () => {
    const fs = new CrdtFileSystem(memoryStore({ 'a.md': 'a\n' }));

    await expect(fs.writeFile('/a.md/b.md', 'x')).rejects.toMatchObject({ code: 'ENOTDIR' });
    expect(fs.stagedChanges().wrote).toEqual([]);
  });

  test('a redirect into a missing folder creates the folder, as the reference filesystem does', async () => {
    const { result, changes } = await run('echo x > new/dir/a.md');

    expect(result.exitCode).toBe(0);
    expect(changes.wrote).toEqual([
      { path: 'new', op: 'mkdir' },
      { path: 'new/dir', op: 'mkdir' },
      { path: 'new/dir/a.md', op: 'create', bytes: 2 },
    ]);
  });

  test('rm -f on a missing path succeeds and stages nothing', async () => {
    const { result, changes } = await run('rm -f missing.md');

    expect(result.exitCode).toBe(0);
    expect(changes.wrote).toEqual([]);
  });
});

describe('CrdtFileSystem matches an in-memory filesystem for writes', () => {
  const tree: Record<string, string> = {
    'README.md': '# Readme\nline two\n',
    'notes/plan.md': '# Plan\n- [ ] TODO write\n',
    'notes/archive/old.md': 'old TODO\n',
    'src/a.ts': 'export const a = 1;\n',
    'data/rows.csv': 'id,name\n1,alpha\n',
  };
  const listing =
    ' && find . | sort && for f in $(find . -type f | sort); do echo "== $f"; cat "$f"; done';

  const commands = [
    'echo x > new.md',
    'echo x > fresh/dir/new.md',
    'echo more >> README.md',
    "sed -i 's/TODO/DONE/' notes/plan.md",
    "sed -i 's/absent/x/' README.md",
    "cat > src/b.ts <<'EOF'\nexport const b = 2;\nEOF",
    'echo ünï ✓ > unicode.md && cat unicode.md',
    'tee copy.csv < data/rows.csv',
    'mkdir -p deep/er/est && mkdir other',
    'cp README.md notes/README.md',
    'cp -r notes notes-copy',
    'mv src/a.ts src/renamed.ts',
    'mv notes journal',
    'mv README.md notes/',
    'rm data/rows.csv',
    'rm -r notes',
    'rmdir data || true',
    'touch notes/new.md notes/plan.md',
    'awk \'BEGIN{print "appended" >> "data/rows.csv"}\'',
    "sed -i 's/one/two/' src/a.ts && echo '// tail' >> src/a.ts && cat src/a.ts",
    'echo a > t.md && mv t.md u.md && cp u.md v.md && rm u.md',
  ];

  test.each(commands)('%s', async (command) => {
    const reference = new InMemoryFs();
    for (const [path, content] of Object.entries(tree)) {
      reference.writeFileSync(`/${path}`, content);
    }
    const expected = await mountAtWorkspace(reference).exec(command + listing);
    const actual = await mountAtWorkspace(new CrdtFileSystem(memoryStore(tree))).exec(
      command + listing,
    );

    expect({ stdout: actual.stdout, stderr: actual.stderr, exitCode: actual.exitCode }).toEqual({
      stdout: expected.stdout,
      stderr: expected.stderr,
      exitCode: expected.exitCode,
    });
  });
});

describe('CrdtFileSystem matches an in-memory filesystem for reads', () => {
  const tree: Record<string, string> = {
    'README.md': '# Readme\nline two\nline three\n',
    'notes/plan.md': '# Plan\n- [ ] TODO write\n- [x] done\n',
    'notes/ideas.mdx': 'import X from "y"\n\nTODO idea\n',
    'notes/archive/old.md': 'old TODO\n',
    'src/a.ts': 'export const a = 1; // TODO\n',
    'src/b.py': 'def b():\n    return 2\n',
    'data/rows.csv': 'id,name\n1,alpha\n2,beta\n',
    '.github/workflows/ci.yml': 'on: push\n',
    Makefile: 'all:\n\techo hi\n',
  };

  const commands = [
    'cat notes/plan.md src/a.ts',
    'ls',
    'ls -A',
    'ls -R',
    'ls notes notes/archive',
    'find . | sort',
    "find . -type f -name '*.md' | sort",
    'find . -type d | sort',
    'grep -rn TODO . | sort',
    'grep -ril todo notes | sort',
    'head -n 2 README.md',
    'tail -n 1 data/rows.csv',
    'wc -l notes/plan.md src/b.py data/rows.csv',
    'cat notes/*.md | grep -c TODO',
    'cut -d, -f2 data/rows.csv | sort -r',
    'test -d notes && echo dir; test -f notes/plan.md && echo file; test -e nope || echo absent',
    'cat nope.md',
    'ls nope',
    'cd notes && cat ../README.md | head -n 1',
    'for f in src/*; do echo "$f"; done',
  ];

  test.each(commands)('%s', async (command) => {
    const reference = new InMemoryFs();
    for (const [path, content] of Object.entries(tree)) {
      reference.writeFileSync(`/${path}`, content);
    }
    const expected = await mountAtWorkspace(reference).exec(command);
    const actual = await mountAtWorkspace(new CrdtFileSystem(memoryStore(tree))).exec(command);

    expect({ stdout: actual.stdout, stderr: actual.stderr, exitCode: actual.exitCode }).toEqual({
      stdout: expected.stdout,
      stderr: expected.stderr,
      exitCode: expected.exitCode,
    });
  });
});

describe('CrdtFileSystem refuses writes it cannot honor', () => {
  async function run(
    files: Record<string, string>,
    command: string,
    options: StoreOptions & { readonly folders?: readonly string[] } = {},
  ) {
    const store = memoryStore(files, options.folders, options);
    const fs = new CrdtFileSystem(store);
    const result = await execSettled(mountAtWorkspace(fs), command);
    return { store, fs, result, refusals: store.refusals.entries(), changes: fs.stagedChanges() };
  }

  const refusal = (code: string, op: string, path: string) => ({
    code,
    op,
    path,
    retryable: code === 'read-failed',
  });

  test.each([
    ["printf '\\x00\\x01' > b.png", 'b.png'],
    ['base64 -d < logo.b64 > logo.png', 'logo.png'],
    ["printf 'iVBORw0KGgr//g==' | base64 -d > x.png", 'x.png'],
    ["printf '\\x00' >> notes.md", 'notes.md'],
  ])('%s is refused as binary and none of its bytes land', async (command, path) => {
    const files: Record<string, string> = { 'notes.md': 'text\n', 'logo.b64': 'iVBORw0KGgo=\n' };
    const { result, refusals, fs, store } = await run(files, `echo kept > a.md && ${command}`);

    expect(result.exitCode).not.toBe(0);
    const expectedRefusal = refusal('binary-unsupported', 'open', path);
    expect(refusals).toEqual([
      path === 'notes.md'
        ? {
            ...expectedRefusal,
            detail:
              'C0 U+0000; zero-based UTF-16 offset 0. TAB/LF/CR allowed. New text/requested repair: remove/replace with printable escapes. Ask the content owner before removing retained controls.',
          }
        : expectedRefusal,
    ]);
    expect(await fs.readFile(`/${path}`).catch(() => '')).toBe(files[path] ?? '');
    expect(store.headText('notes.md')).toBe('text\n');
  });

  test('stored non-ASCII text copies through a byte-level command without a refusal', async () => {
    const content = 'id,name\n1,ünï ✓\n';
    const { result, refusals, changes } = await run(
      { 'a.csv': content },
      'cat a.csv > copy.csv && cat copy.csv',
    );

    expect(result).toMatchObject({ exitCode: 0, stdout: content });
    expect(refusals).toEqual([]);
    expect(changes.wrote).toEqual([
      { path: 'copy.csv', op: 'create', bytes: Buffer.byteLength(content) },
    ]);
  });

  test.each([
    ["cat a.md - > out.md <<'EOF'\nnew — ok\nEOF", 'OKF §9\nRefresh — 44 → 42\nend\nnew — ok\n'],
    [
      "{ head -n 2 a.md; cat <<'EOF'\nnew — ok\nEOF\ntail -n +3 a.md; } > out.md",
      'OKF §9\nRefresh — 44 → 42\nnew — ok\nend\n',
    ],
  ])(
    'stored text joined with heredoc text keeps every character: %s',
    async (command, expected) => {
      const { result, refusals, fs } = await run(
        { 'a.md': 'OKF §9\nRefresh — 44 → 42\nend\n' },
        command,
      );

      expect(result.exitCode).toBe(0);
      expect(refusals).toEqual([]);
      expect(await fs.readFile('/out.md')).toBe(expected);
    },
  );

  test.each(['café crème\n', 'Unicode ✓\n'])(
    'stderr redirected after an ASCII prefix preserves %s',
    async (tail) => {
      const store = memoryStore({});
      const fs = new CrdtFileSystem(store);
      const text = `${'a'.repeat(9000)}${tail}`;
      const bash = new Bash({
        fs: new MountableFs({ mounts: [{ mountPoint: '/workspace', filesystem: fs }] }),
        cwd: '/workspace',
        customCommands: [
          {
            name: 'diagnostic',
            execute: async () => ({ stdout: '', stderr: text, exitCode: 1 }),
          },
        ],
      });

      const result = await bash.exec('diagnostic 2> diagnostic.txt');

      expect(result).toMatchObject({ exitCode: 1, stdout: '', stderr: '' });
      expect(store.refusals.entries()).toEqual([]);
      expect(await fs.readFile('/diagnostic.txt')).toBe(text);
    },
  );

  test('text emitted after 8192 ASCII characters keeps every character', async () => {
    const tail = 'ünï ✓\n';
    const { result, refusals } = await run(
      { 'long.md': `${'a'.repeat(9000)}${tail}` },
      "sed 's/a/b/' long.md > out.md && cat out.md",
    );

    expect(refusals).toEqual([]);
    expect(result.stdout).toBe(`b${'a'.repeat(8999)}${tail}`);
  });

  test.each([
    ['accented Latin-1 letters', 'café crème, naïve\n'],
    ['a copyright sign and a non-breaking space', '© 2026, 5\u00a0km\n'],
  ])(
    'text whose only non-ASCII after 8192 ASCII characters is %s keeps every character',
    async (_label, tail) => {
      const { result, refusals } = await run(
        { 'long.md': `${'a'.repeat(9000)}${tail}` },
        "sed 's/a/b/' long.md > out.md && cat out.md",
      );

      expect(refusals).toEqual([]);
      expect(result.stdout).toBe(`b${'a'.repeat(8999)}${tail}`);
    },
  );

  test.each([
    ['a lone surrogate', `half ${String.fromCharCode(0xd800)} pair`, 'utf8'],
    ['a zero byte in a Unicode string', `a${String.fromCharCode(0)}b`, 'utf8'],
    ['a byte string of invalid UTF-8', String.fromCharCode(0xc3, 0x28), 'binary'],
    ['a byte array of invalid UTF-8', Uint8Array.of(0xc3, 0x28), undefined],
  ] as const)('%s is binary', async (_label, content, encoding) => {
    const store = memoryStore({});
    const fs = new CrdtFileSystem(store);

    await expect(fs.writeFile('/f.txt', content, encoding)).rejects.toMatchObject({
      code: 'EINVAL',
    });
    expect(store.refusals.entries()).toEqual([refusal('binary-unsupported', 'open', 'f.txt')]);
    expect(fs.stagedChanges().wrote).toEqual([]);
  });

  test.each([
    ['a byte string of UTF-8', Buffer.from('ünï', 'utf8').toString('binary'), 'binary', 'ünï'],
    ['a byte array of UTF-8', new TextEncoder().encode('ünï'), undefined, 'ünï'],
    [
      'a byte array with a byte order mark',
      Uint8Array.of(0xef, 0xbb, 0xbf, 0x68, 0x69),
      undefined,
      `${String.fromCharCode(0xfeff)}hi`,
    ],
  ] as const)('%s is text, stored exactly', async (_label, content, encoding, text) => {
    const store = memoryStore({});
    const fs = new CrdtFileSystem(store);

    await fs.writeFile('/f.txt', content, encoding);

    expect(store.refusals.entries()).toEqual([]);
    expect(await fs.readFile('/f.txt')).toBe(text);
  });

  test.each([['ln a.md c.md', 'link', 'c.md']])(
    '%s is refused as a hard link',
    async (command, op, path) => {
      const { result, refusals, changes } = await run({ 'a.md': 'a\n' }, command);

      expect(result.exitCode).not.toBe(0);
      expect(refusals).toEqual([refusal('symlink-unsupported', op, path)]);
      expect(changes.wrote).toEqual([]);
    },
  );

  test.each([
    ['echo x > .openknowledge/state.md', 'open', '.openknowledge/state.md'],
    ['echo x > .git/HEAD', 'open', '.git/HEAD'],
    ['echo x > docs/.openknowledge/notes.md', 'open', 'docs/.openknowledge/notes.md'],
    ['echo x > docs/.openknowledge/templates/t.md', 'open', 'docs/.openknowledge/templates/t.md'],
    ['echo x > docs/.openknowledge', 'open', 'docs/.openknowledge'],
    ['mkdir -p docs/.openknowledge/local', 'mkdir', 'docs/.openknowledge/local'],
    ['mkdir -p docs/.openknowledge/templates', 'mkdir', 'docs/.openknowledge/templates'],
    ['echo x > __system__', 'open', '__system__'],
    ['mkdir -p .git/hooks', 'mkdir', '.git/hooks'],
    ['cp a.md .openknowledge', 'cp', '.openknowledge'],
    ['mv a.md .git', 'rename', '.git'],
    ['mv docs .openknowledge', 'rename', '.openknowledge'],
    ['mv docs __file__', 'rename', '__file__'],
    ['echo x > .ok/state.md', 'open', '.ok/state.md'],
    ['echo x > docs/.ok/templates/t.md', 'open', 'docs/.ok/templates/t.md'],
    ['mv docs .ok', 'rename', '.ok'],
    ["sed -n 'w .openknowledge/config.yml' a.md", 'open', '.openknowledge/config.yml'],
  ])('%s is refused as a reserved path', async (command, op, path) => {
    const { refusals, changes } = await run({ 'a.md': 'a\n', 'docs/b.md': 'b\n' }, command);

    expect(refusals).toEqual([refusal('reserved-path', op, path)]);
    expect(changes.documents).toEqual([]);
  });

  test.each([
    ['echo x > .envrc', 'open', '.envrc'],
    ['echo x >> .env', 'open', '.env'],
    ['echo k > keys/id_rsa', 'open', 'keys/id_rsa'],
    ['echo k > certs/server.key', 'open', 'certs/server.key'],
    ['echo x > infra/.config/gh/hosts.yml', 'open', 'infra/.config/gh/hosts.yml'],
    ['mkdir -p home/.ssh', 'mkdir', 'home/.ssh'],
    ['cp a.md .env.md', 'cp', '.env.md'],
    ['mv a.md .env.md', 'rename', '.env.md'],
    ['mv docs .aws', 'rename', '.aws'],
    ['cp -r docs .ssh', 'cp', '.ssh'],
  ])('%s is refused as a credentials path and nothing lands', async (command, op, path) => {
    const { refusals, changes } = await run({ 'a.md': 'a\n', 'docs/b.md': 'b\n' }, command);

    expect(refusals).toEqual([refusal('secret-path', op, path)]);
    expect(changes.documents).toEqual([]);
  });

  test('a stored .key file moves to another .key name but never onto another credentials name', async () => {
    const assets = { 'decks/q3.key': { byteLength: 4 } };
    const kept = await run({ 'a.md': 'a\n' }, 'mv decks/q3.key decks/q3-final.key', { assets });
    expect(kept.refusals).toEqual([]);
    expect(kept.changes.movedAssets).toEqual([{ from: 'decks/q3.key', to: 'decks/q3-final.key' }]);

    const refused = await run({ 'a.md': 'a\n' }, 'mv decks/q3.key .env', { assets });
    expect(refused.refusals).toEqual([refusal('secret-path', 'rename', '.env')]);
    expect(refused.changes.movedAssets).toEqual([]);
  });

  test('a file whose name only resembles a credentials name is written', async () => {
    const { refusals, changes } = await run(
      { 'a.md': 'a\n' },
      'echo x > src/env.ts && echo y > .envrc.md && mkdir -p credentials',
    );

    expect(refusals).toEqual([]);
    expect(changes.wrote.map((entry) => entry.path)).toEqual([
      'src',
      'src/env.ts',
      '.envrc.md',
      'credentials',
    ]);
  });

  test.each(['mv a.md a.md', 'mv ./a.md a.md', 'mv a.md ../workspace/a.md', 'mv a.md .'])(
    '%s moves nothing and the file survives',
    async (command) => {
      const { result, changes } = await run({ 'a.md': 'a\n' }, `${command}; cat a.md`);

      expect(result.stdout).toBe('a\n');
      expect(changes.wrote).toEqual([]);
    },
  );

  test('a failed read is refused as retryable, and the append that swallowed it overwrites nothing stored', async () => {
    const { refusals, store } = await run(
      { 'a.md': 'keep me\n' },
      'awk \'BEGIN{print "x" >> "a.md"}\'',
      { failingReads: ['a.md'] },
    );

    expect(refusals).toContainEqual(refusal('read-failed', 'open', 'a.md'));
    expect(refusals.filter((entry) => entry.code !== 'read-failed')).toEqual([]);
    expect(store.headText('a.md')).toBe('keep me\n');
  });

  test.each([
    ['cat a.md', 'open'],
    ['stat a.md', 'stat'],
  ])(
    '%s against a failing store fails the command with a retryable refusal',
    async (command, op) => {
      const { result, refusals } = await run({ 'a.md': 'a\n' }, command, {
        failingReads: ['a.md'],
      });

      expect(result.exitCode).not.toBe(0);
      expect(refusals).toEqual([refusal('read-failed', op, 'a.md')]);
    },
  );

  test('a failed stat of one page logs that page', async () => {
    const warnings: unknown[] = [];
    const previous = setRuntimeLoggerFactory(() => ({
      error: () => {},
      warn: (data) => warnings.push(data),
      info: () => {},
      debug: () => {},
    }));
    onTestFinished(() => {
      setRuntimeLoggerFactory(previous);
    });

    await run({ 'notes/a.md': 'a\n' }, 'stat notes/a.md', { failingReads: ['notes/a.md'] });

    expect(warnings).toEqual([expect.objectContaining({ op: 'stat', docName: 'notes/a.md' })]);
  });

  test('a failed store read logs the stored page it read, even after the same exec moved its folder', async () => {
    const warnings: unknown[] = [];
    const previous = setRuntimeLoggerFactory(() => ({
      error: () => {},
      warn: (data) => warnings.push(data),
      info: () => {},
      debug: () => {},
    }));
    onTestFinished(() => {
      setRuntimeLoggerFactory(previous);
    });

    const store = memoryStore({ 'notes/a.md': 'a\n' });
    const failingContent = {
      ...store,
      corpus: {
        ...store.corpus,
        readMirroredHead: async () => {
          throw new Error('store down');
        },
      },
    };

    const { stdout } = await execSettled(
      mountAtWorkspace(new CrdtFileSystem(failingContent)),
      'mv notes moved && ls moved && cat moved/a.md',
    );

    expect(stdout).toBe('a.md\n');
    expect(warnings).toEqual([expect.objectContaining({ op: 'open', docName: 'notes/a.md' })]);
    expect(JSON.stringify(warnings)).not.toContain('moved');
  });

  test.each([
    ['cat big.md big.md > twice.md', 'twice.md', 1402],
    ['cat big.md >> small.md', 'small.md', 1102],
  ])('%s is refused as too large for the document limit', async (command, path, bytes) => {
    const files: Record<string, string> = {
      'big.md': `${'x'.repeat(700)}\n`,
      'small.md': `${'s'.repeat(400)}\n`,
    };
    const { refusals, fs } = await run(files, command, { maxDocBytes: 1024 });

    expect(refusals).toEqual([
      {
        ...refusal('document-too-large', 'open', path),
        detail: `document source text is ${bytes} UTF-8 bytes, over the 1024-byte limit. Split the content into linked pages without losing text, or reduce it with the user's approval.`,
      },
    ]);
    expect(await fs.readFile(`/${path}`)).toBe(files[path] ?? '');
  });

  test('a write that stays under the document limit stages normally', async () => {
    const { refusals, changes } = await run({ 'small.md': 's\n' }, 'echo more >> small.md', {
      maxDocBytes: 1024,
    });

    expect(refusals).toEqual([]);
    expect(changes.wrote).toEqual([{ path: 'small.md', op: 'update', bytes: 7 }]);
  });

  test('staged changes past 24 MiB are refused and the earlier write stays staged', async () => {
    const store = memoryStore({}, [], { maxDocBytes: 32 * 1024 * 1024 });
    const fs = new CrdtFileSystem(store);
    const thirteenMiB = 13 * 1024 * 1024;

    await fs.writeFile('/a.txt', 'a'.repeat(thirteenMiB));
    await expect(fs.writeFile('/b.txt', 'b'.repeat(thirteenMiB))).rejects.toMatchObject({
      code: 'EFBIG',
    });

    expect(store.refusals.entries()).toEqual([refusal('staged-too-large', 'open', 'b.txt')]);
    expect(fs.stagedChanges().wrote).toEqual([{ path: 'a.txt', op: 'create', bytes: thirteenMiB }]);
  });

  test.each([
    ['echo x > LICENSE', 'LICENSE'],
    ['cp notes.txt LICENSE', 'LICENSE'],
    ['mv notes.txt LICENSE', 'LICENSE'],
    ['echo x > page.mdx', 'page.mdx'],
  ])('%s succeeds beside a same-stem sibling with another extension', async (command, path) => {
    const { refusals, changes } = await run(
      { 'LICENSE.md': 'MIT\n', 'page.md': '# Page\n', 'notes.txt': 'n\n' },
      command,
    );

    expect(refusals).toEqual([]);
    expect([
      ...changes.documents.map((doc) => doc.path),
      ...changes.movedDocs.map((move) => move.to),
    ]).toContain(path);
  });

  test('a document renamed onto its own stored name, or a same name in another folder, does not collide', async () => {
    const { refusals, changes } = await run(
      { 'LICENSE.md': 'MIT\n' },
      'mv LICENSE.md LICENSE && echo x > sub/LICENSE.md',
    );

    expect(refusals).toEqual([]);
    expect(changes.wrote).toEqual([
      { path: 'LICENSE', op: 'rename', from: 'LICENSE.md' },
      { path: 'sub', op: 'mkdir' },
      { path: 'sub/LICENSE.md', op: 'create', bytes: 2 },
    ]);
  });

  test('a failed redirection and a silent sed failure both record the refused write', async () => {
    const redirected = await run({ 'a.md': 'a\n' }, 'echo x > .openknowledge/x.md; echo after');
    const swallowed = await run(
      { 'a.md': 'a\n' },
      "sed -n 'w .openknowledge/x.md' a.md; echo after",
    );

    expect(redirected.result).toMatchObject({
      exitCode: 0,
      stdout: 'after\n',
      stderr: 'bash: .openknowledge/x.md: Permission denied\n',
    });
    expect(swallowed.result).toMatchObject({ exitCode: 0, stdout: 'after\n' });
    expect(redirected.refusals).toEqual([refusal('reserved-path', 'open', '.openknowledge/x.md')]);
    expect(swallowed.refusals).toEqual(redirected.refusals);
  });

  test('a refused redirect discards earlier writes even when the next command succeeds', async () => {
    const result = await runBrainCommand({
      store: memoryStore({ 'a.md': 'a\n' }),
      command: 'echo staged >> a.md; echo x > .openknowledge/x.md; echo after',
    });

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe('after\n');
    expect(result.refusal).toEqual(refusal('reserved-path', 'open', '.openknowledge/x.md'));
    expect(result.changes).toBeUndefined();
  });

  test('an ordinary filesystem error through a redirection fails the command with no refusal', async () => {
    const { result, refusals } = await run({ 'a.md': 'a\n' }, 'echo x > a.md/b.md');

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain('a.md/b.md: Not a directory');
    expect(refusals).toEqual([]);
  });
});

describe('CrdtFileSystem asset link rewrites', () => {
  test('a copied duplicate destination name makes a renamed wiki embed use a brain path', async () => {
    const store = memoryStore({ 'notes/page.md': '![[old.png]]\n' }, [], {
      assets: { 'assets/old.png': { byteLength: 3 }, 'misc/final.png': { byteLength: 3 } },
    });
    const fs = new CrdtFileSystem(store);
    await execSettled(
      mountAtWorkspace(fs),
      'cp misc/final.png notes/final.png; mv assets/old.png assets/final.png',
    );
    await fs.stageAssetLinkRewrites();
    expect(store.refusals.entries()).toEqual([]);
    expect(await fs.readFile('/notes/page.md')).toBe('![[assets/final.png]]\n');
  });

  test('deleting the selected duplicate does not retarget its embed to another renamed asset', async () => {
    const store = memoryStore({ 'notes/page.md': '![[old.png]]\n' }, [], {
      assets: { 'assets/old.png': { byteLength: 3 }, 'notes/old.png': { byteLength: 3 } },
    });
    const fs = new CrdtFileSystem(store);
    await execSettled(mountAtWorkspace(fs), 'rm notes/old.png; mv assets/old.png assets/final.png');
    await fs.stageAssetLinkRewrites();
    expect(store.refusals.entries()).toEqual([]);
    expect(await fs.readFile('/notes/page.md')).toBe('![[old.png]]\n');
  });

  test('a folder move disambiguates bare embeds in stored pages outside the folder', async () => {
    const store = memoryStore({ 'notes/page.md': '![[pic.png]]\n' }, [], {
      assets: { 'assets/pic.png': { byteLength: 3 }, 'other/pic.png': { byteLength: 3 } },
    });
    const fs = new CrdtFileSystem(store);
    await execSettled(mountAtWorkspace(fs), 'mv assets zassets');
    await fs.stageAssetLinkRewrites();
    expect(store.refusals.entries()).toEqual([]);
    expect(await fs.readFile('/notes/page.md')).toBe('![[zassets/pic.png]]\n');
  });

  test('counts the pages staged only for a link rewrite apart from pages the command wrote', async () => {
    const store = memoryStore(
      {
        'notes/linked.md': '![p](../assets/pic.png)\n',
        'notes/edited.md': '![p](../assets/pic.png)\n',
      },
      [],
      { assets: { 'assets/pic.png': { byteLength: 3 } } },
    );
    const fs = new CrdtFileSystem(store);
    await execSettled(
      mountAtWorkspace(fs),
      "printf 'more\\n' >> notes/edited.md && mv assets/pic.png assets/moved.png",
    );
    await fs.stageAssetLinkRewrites();

    expect(store.refusals.entries()).toEqual([]);
    expect(await fs.readFile('/notes/linked.md')).toBe('![p](../assets/moved.png)\n');
    expect(await fs.readFile('/notes/edited.md')).toBe('![p](../assets/moved.png)\nmore\n');
    const changes = fs.stagedChanges();
    expect(changes.documents.map((document) => document.path).sort()).toEqual([
      'notes/edited.md',
      'notes/linked.md',
    ]);
    expect(changes.linkRewriteOnlyDocuments).toBe(1);
  });

  test('unrelated wiki links do not exhaust the candidate cap for a folder carrying many assets', async () => {
    const store = memoryStore(
      {
        'notes/page.md': '![[pic.png]]\n',
        'unrelated/a.md': '[[Other page]]\n',
        'unrelated/b.md': '![[unrelated.png]]\n',
      },
      [],
      {
        assets: {
          'assets/pic.png': { byteLength: 3 },
          'other/pic.png': { byteLength: 3 },
          ...Object.fromEntries(
            Array.from({ length: 12 }, (_, index) => [
              `assets/image-${index}.png`,
              { byteLength: 3 },
            ]),
          ),
        },
      },
    );
    const fs = new CrdtFileSystem({ ...store, linkCandidateCap: 1 });
    await execSettled(mountAtWorkspace(fs), 'mv assets zassets');
    await fs.stageAssetLinkRewrites();

    expect(store.refusals.entries()).toEqual([]);
    expect(store.calls.mentionReads).toBe(1);
    expect(await fs.readFile('/notes/page.md')).toBe('![[zassets/pic.png]]\n');
    expect(fs.stagedChanges().assetLinkRewrites).toBe(1);
  });

  test('a thousand asset folder move finds bare embeds in later candidate batches', async () => {
    const store = memoryStore({ 'notes/page.md': '![[image-999.png]]\n' }, [], {
      assets: {
        ...Object.fromEntries(
          Array.from({ length: 1_000 }, (_, index) => [
            `assets/image-${index}.png`,
            { byteLength: 3 },
          ]),
        ),
        'other/image-999.png': { byteLength: 3 },
      },
    });
    const fs = new CrdtFileSystem({ ...store, linkCandidateCap: 1 });
    await execSettled(mountAtWorkspace(fs), 'mv assets zassets');
    await fs.stageAssetLinkRewrites();

    expect(store.refusals.entries()).toEqual([]);
    expect(await fs.readFile('/notes/page.md')).toBe('![[zassets/image-999.png]]\n');
    expect(store.calls.mentionReads).toBe(6);
    expect(fs.stagedChanges().assetLinkRewrites).toBe(1);
  });

  const logo = { 'img/logo.png': { byteLength: 3 } };

  async function moved(files: Record<string, string>, command: string) {
    const store = memoryStore(files, [], { assets: logo });
    const fs = new CrdtFileSystem(store);
    const result = await execSettled(mountAtWorkspace(fs), command);
    await fs.stageAssetLinkRewrites().catch((error: unknown) => {
      if (store.refusals.entries().length === 0) throw error;
    });
    return { store, fs, result, refusals: store.refusals.entries() };
  }

  test('a page this command created is rewritten even though no stored head mentions it yet', async () => {
    const { fs, refusals } = await moved(
      {},
      "mkdir -p notes && echo '![Logo](../img/logo.png)' > notes/new.md && mv img/logo.png logo.png",
    );

    expect(refusals).toEqual([]);
    const changes = fs.stagedChanges();
    expect(changes.wrote).toContainEqual({
      path: 'notes/new.md',
      op: 'create',
      bytes: expect.any(Number),
    });
    expect(await fs.readFile('/notes/new.md')).toBe('![Logo](../logo.png)\n');
  });

  test('a page that names the file only in prose is neither written nor listed as unchanged', async () => {
    const { fs, refusals } = await moved(
      { 'prose.md': 'we renamed logo.png last week\n' },
      'mv img/logo.png logo.png',
    );

    expect(refusals).toEqual([]);
    const { wrote, unchanged, assetLinkRewrites } = fs.stagedChanges();
    expect(wrote).toEqual([
      { path: 'logo.png', op: 'rename', from: 'img/logo.png', kind: 'asset' },
    ]);
    expect(unchanged).toEqual([]);
    expect(assetLinkRewrites).toBe(0);
  });

  test('the rewrite count counts each changed page once, however many moved files it links', async () => {
    const store = memoryStore(
      {
        'both.md': '![Logo](img/logo.png) ![Mark](img/mark.png)\n',
        'one.md': '![Mark](img/mark.png)\n',
        'prose.md': 'logo.png and mark.png\n',
      },
      [],
      { assets: { ...logo, 'img/mark.png': { byteLength: 3 } } },
    );
    const fs = new CrdtFileSystem(store);
    await execSettled(mountAtWorkspace(fs), 'mkdir brand && mv img/logo.png img/mark.png brand/');
    await fs.stageAssetLinkRewrites();

    expect(store.refusals.entries()).toEqual([]);
    const { wrote, assetLinkRewrites } = fs.stagedChanges();
    expect(wrote.filter((entry) => entry.op === 'update').map((entry) => entry.path)).toEqual([
      'both.md',
      'one.md',
    ]);
    expect(assetLinkRewrites).toBe(2);
  });

  test('a move whose candidate pages exceed the link cap refuses exec-budget-exceeded and stages no page', async () => {
    const store = memoryStore(
      { 'a.md': '![Logo](img/logo.png)\n', 'b.md': '![Logo](img/logo.png)\n' },
      [],
      { assets: logo },
    );
    const fs = new CrdtFileSystem({ ...store, linkCandidateCap: 1 });
    await execSettled(mountAtWorkspace(fs), 'mv img/logo.png logo.png');

    await expect(fs.stageAssetLinkRewrites()).rejects.toThrow();

    expect(store.refusals.entries()).toEqual([
      { code: 'exec-budget-exceeded', op: 'rename', path: 'img/logo.png', retryable: false },
    ]);
    expect(fs.stagedChanges().wrote).toEqual([
      { path: 'logo.png', op: 'rename', from: 'img/logo.png', kind: 'asset' },
    ]);
  });

  test('a candidate search that fails in storage still refuses read-failed', async () => {
    const store = memoryStore({ 'a.md': '![Logo](img/logo.png)\n' }, [], { assets: logo });
    const fs = new CrdtFileSystem({
      ...store,
      corpus: {
        ...store.corpus,
        readStoredHeadsMentioning: () => Promise.reject(new Error('disk I/O error')),
      },
    });
    await execSettled(mountAtWorkspace(fs), 'mv img/logo.png logo.png');

    await expect(fs.stageAssetLinkRewrites()).rejects.toThrow();

    expect(store.refusals.entries()).toEqual([
      { code: 'read-failed', op: 'rename', path: 'img/logo.png', retryable: true },
    ]);
  });

  test('a candidate search that fails in storage as the deadline passes still refuses read-failed', async () => {
    const store = memoryStore({ 'a.md': '![Logo](img/logo.png)\n' }, [], { assets: logo });
    const deadline = new AbortController();
    const fs = new CrdtFileSystem({
      ...store,
      corpus: {
        ...store.corpus,
        readStoredHeadsMentioning: () => {
          deadline.abort();
          return Promise.reject(new Error('disk I/O error'));
        },
      },
    });
    await execSettled(mountAtWorkspace(fs), 'mv img/logo.png logo.png');

    await expect(fs.stageAssetLinkRewrites(deadline.signal)).rejects.toThrow();

    expect(store.refusals.entries()).toEqual([
      { code: 'read-failed', op: 'rename', path: 'img/logo.png', retryable: true },
    ]);
  });

  test('a deadline that passes while the candidate search runs refuses exec-budget-exceeded and stages no page', async () => {
    const store = memoryStore({ 'a.md': '![Logo](img/logo.png)\n' }, [], { assets: logo });
    const deadline = new AbortController();
    const fs = new CrdtFileSystem({
      ...store,
      corpus: {
        ...store.corpus,
        readStoredHeadsMentioning: (needles) => {
          deadline.abort();
          return store.corpus.readStoredHeadsMentioning(needles);
        },
      },
    });
    await execSettled(mountAtWorkspace(fs), 'mv img/logo.png logo.png');

    await expect(fs.stageAssetLinkRewrites(deadline.signal)).rejects.toThrow();

    expect(store.calls.mentionReads).toBe(1);
    expect(store.refusals.entries()).toEqual([
      {
        code: 'exec-budget-exceeded',
        op: 'rename',
        path: 'img/logo.png',
        retryable: false,
        detail: expect.stringContaining('60 seconds of running time'),
      },
    ]);
    expect(fs.stagedChanges().wrote).toEqual([
      { path: 'logo.png', op: 'rename', from: 'img/logo.png', kind: 'asset' },
    ]);
  });

  test('a candidate search the deadline overtook is refused even when it found no page', async () => {
    const store = memoryStore({ 'a.md': 'nothing linked here\n' }, [], { assets: logo });
    const deadline = new AbortController();
    const fs = new CrdtFileSystem({
      ...store,
      corpus: {
        ...store.corpus,
        readStoredHeadsMentioning: (needles) => {
          deadline.abort();
          return store.corpus.readStoredHeadsMentioning(needles);
        },
      },
    });
    await execSettled(mountAtWorkspace(fs), 'mv img/logo.png logo.png');

    await expect(fs.stageAssetLinkRewrites(deadline.signal)).rejects.toThrow();

    expect(store.refusals.entries()).toEqual([
      {
        code: 'exec-budget-exceeded',
        op: 'rename',
        path: 'img/logo.png',
        retryable: false,
        detail: expect.stringContaining('60 seconds of running time'),
      },
    ]);
  });

  test('a candidate search that stops on the deadline signal it was handed refuses exec-budget-exceeded, not read-failed', async () => {
    const store = memoryStore({ 'a.md': '![Logo](img/logo.png)\n' }, [], { assets: logo });
    const deadline = new AbortController();
    const fs = new CrdtFileSystem({
      ...store,
      corpus: {
        ...store.corpus,
        readStoredHeadsMentioning: async (needles, options) => {
          deadline.abort();
          options.signal?.throwIfAborted();
          return store.corpus.readStoredHeadsMentioning(needles);
        },
      },
    });
    await execSettled(mountAtWorkspace(fs), 'mv img/logo.png logo.png');

    await expect(fs.stageAssetLinkRewrites(deadline.signal)).rejects.toThrow();

    expect(store.refusals.entries()).toEqual([
      {
        code: 'exec-budget-exceeded',
        op: 'rename',
        path: 'img/logo.png',
        retryable: false,
        detail: expect.stringContaining('60 seconds of running time'),
      },
    ]);
    expect(store.calls.mentionReads).toBe(0);
  });

  test('a deadline that passes after the first linking page is staged stops before the next page', async () => {
    const pages = { 'a.md': '![Logo](img/logo.png)\n', 'b.md': '![Logo](img/logo.png)\n' };
    const store = memoryStore(pages, [], { assets: logo });
    const deadline = new AbortController();
    const fs = new CrdtFileSystem({
      ...store,
      rewriteAssetLinks: (...rewrite) => {
        deadline.abort();
        return store.rewriteAssetLinks(...rewrite);
      },
    });
    await execSettled(mountAtWorkspace(fs), 'mv img/logo.png logo.png');

    await expect(fs.stageAssetLinkRewrites(deadline.signal)).rejects.toThrow();

    expect(store.refusals.entries()).toEqual([
      {
        code: 'exec-budget-exceeded',
        op: 'rename',
        path: 'img/logo.png',
        retryable: false,
        detail: expect.stringContaining('60 seconds of running time'),
      },
    ]);
    expect(fs.stagedChanges().wrote.filter((entry) => entry.op === 'update')).toHaveLength(1);
  });

  test('a command that moves no asset, or only copies one, asks the corpus for nothing', async () => {
    for (const command of ['mv a.md b.md', 'cp img/logo.png img/copy.png']) {
      const { store, refusals } = await moved({ 'a.md': '![Logo](img/logo.png)\n' }, command);

      expect(refusals, command).toEqual([]);
      expect(store.calls.mentionReads, command).toBe(0);
      expect(store.counts.replays, command).toBe(0);
    }
  });

  test('a page whose cover is the moved file has its cover rewritten and counts as a linking page', async () => {
    const { fs, refusals } = await moved(
      { 'trip.md': '---\ncover: /img/logo.png\n---\n# Trip\n' },
      'mv img/logo.png brand.png',
    );

    expect(refusals).toEqual([]);
    expect(fs.stagedChanges().wrote).toContainEqual({
      path: 'trip.md',
      op: 'update',
      bytes: expect.any(Number),
    });
    expect(await fs.readFile('/trip.md')).toBe('---\ncover: /brand.png\n---\n# Trip\n');

    const covers = Object.fromEntries(
      Array.from({ length: 501 }, (_, index) => [
        `c${index}.md`,
        '---\nbanner: img/logo.png\n---\n',
      ]),
    );
    expect((await moved(covers, 'mv img/logo.png brand.png')).refusals).toEqual([
      {
        code: 'asset-rename-too-many-references',
        op: 'rename',
        path: 'img/logo.png',
        retryable: false,
      },
    ]);
  });

  test('500 linking pages are rewritten and a 501st refuses asset-rename-too-many-references', async () => {
    const pages = (count: number) =>
      Object.fromEntries(
        Array.from({ length: count }, (_, index) => [`p${index}.md`, '![Logo](img/logo.png)\n']),
      );

    const atCeiling = await moved(pages(500), 'mv img/logo.png logo.png');
    const overCeiling = await moved(pages(501), 'mv img/logo.png logo.png');

    expect(atCeiling.refusals).toEqual([]);
    expect(atCeiling.fs.stagedChanges().documents).toHaveLength(500);
    expect(overCeiling.refusals).toEqual([
      {
        code: 'asset-rename-too-many-references',
        op: 'rename',
        path: 'img/logo.png',
        retryable: false,
      },
    ]);
  });

  test('link rewrites count toward the staged cap, so a move whose rewrites cross it is refused staged-too-large and applies nothing', async () => {
    const big = 'f'.repeat(24 * 1024 * 1024 - 1024);
    const target = `brand/${'n'.repeat(120)}.png`;
    const pages = Object.fromEntries(
      Array.from({ length: 40 }, (_, index) => [`p${index}.md`, '![Logo](img/logo.png)\n']),
    );
    const run = (files: Record<string, string>, command: string) =>
      runBrainCommand({
        store: memoryStore(files, [], { assets: logo, maxDocBytes: 32 * 1024 * 1024 }),
        command,
      });
    const move = `mkdir brand && mv img/logo.png ${target}`;
    const copyThenMove = `cp big.txt filler.txt && ${move}`;

    const fillerOnly = await run({ 'big.txt': big }, copyThenMove);
    expect(fillerOnly.refusal).toBeUndefined();
    expect(fillerOnly.changes?.wrote).toContainEqual({
      path: 'filler.txt',
      op: 'create',
      bytes: big.length,
    });
    const rewritesOnly = await run(pages, move);
    expect(rewritesOnly.refusal).toBeUndefined();
    expect(rewritesOnly.changes?.documents).toHaveLength(40);

    const both = await run({ 'big.txt': big, ...pages }, copyThenMove);
    expect(both.refusal).toEqual({
      code: 'staged-too-large',
      op: 'rename',
      path: expect.stringMatching(/^p\d+\.md$/),
      retryable: false,
    });
    expect(both.exitCode).not.toBe(0);
    expect(both.changes).toBeUndefined();
  });

  async function movedWith(
    files: Record<string, string>,
    assets: StoreOptions['assets'],
    command: string,
  ) {
    const store = memoryStore(files, [], { assets });
    const fs = new CrdtFileSystem(store);
    const result = await execSettled(mountAtWorkspace(fs), command);
    await fs.stageAssetLinkRewrites().catch((error: unknown) => {
      if (store.refusals.entries().length === 0) throw error;
    });
    return { store, fs, result, refusals: store.refusals.entries() };
  }

  test('a folder move rewrites links to the files it carries, relative and from the root, in pages outside it', async () => {
    const { fs, refusals } = await movedWith(
      {
        'notes/a.md': '![Logo](../img/logo.png)\n',
        'b.md': '![Chart](/img/deep/chart.png) [Logo](img/logo.png)\n',
        'c.md': 'img is only mentioned here\n',
      },
      { 'img/logo.png': { byteLength: 3 }, 'img/deep/chart.png': { byteLength: 3 } },
      'mv img media',
    );

    expect(refusals).toEqual([]);
    const { wrote, assetLinkRewrites } = fs.stagedChanges();
    expect(wrote).toEqual([
      { path: 'media', op: 'rename', from: 'img' },
      { path: 'b.md', op: 'update', bytes: expect.any(Number) },
      { path: 'notes/a.md', op: 'update', bytes: expect.any(Number) },
    ]);
    expect(assetLinkRewrites).toBe(2);
    expect(await fs.readFile('/notes/a.md')).toBe('![Logo](../media/logo.png)\n');
    expect(await fs.readFile('/b.md')).toBe(
      '![Chart](/media/deep/chart.png) [Logo](media/logo.png)\n',
    );
    expect(await fs.readFile('/c.md')).toBe('img is only mentioned here\n');
  });

  test('a page moved with its folder keeps its relative links to files moved with it and has its root links follow', async () => {
    const { fs, refusals } = await movedWith(
      {
        'img/page.md': '![Same](logo.png) ![Root](/img/logo.png) ![Up](../img/logo.png)\n',
        'img/plain.md': '![Same](logo.png)\n',
      },
      { 'img/logo.png': { byteLength: 3 } },
      'mkdir a && mv img a/media',
    );

    expect(refusals).toEqual([]);
    expect(fs.stagedChanges().wrote).toEqual([
      { path: 'a', op: 'mkdir' },
      { path: 'a/media', op: 'rename', from: 'img' },
      { path: 'a/media/page.md', op: 'update', bytes: expect.any(Number) },
    ]);
    expect(await fs.readFile('/a/media/page.md')).toBe(
      '![Same](logo.png) ![Root](/a/media/logo.png) ![Up](logo.png)\n',
    );
    expect(await fs.readFile('/a/media/plain.md')).toBe('![Same](logo.png)\n');
  });

  test('a folder move searches for the folder name, not for each file it carries', async () => {
    const images = Object.fromEntries(
      Array.from({ length: 50 }, (_, index) => [`img/i${index}.png`, { byteLength: 3 }]),
    );
    const plain = await movedWith(
      { 'a.md': '![First](img/i0.png) ![Last](img/i49.png)\n' },
      images,
      'mv img media',
    );
    const spaced = await movedWith(
      { 'a.md': '![Shot](my%20img/shot.png)\n' },
      { 'my img/shot.png': { byteLength: 3 } },
      "mv 'my img' media",
    );

    expect(plain.refusals).toEqual([]);
    expect(plain.store.calls.mentionReads).toBe(1);
    expect(await plain.fs.readFile('/a.md')).toBe(
      '![First](media/i0.png) ![Last](media/i49.png)\n',
    );
    expect(spaced.refusals).toEqual([]);
    expect(spaced.store.calls.mentionReads).toBe(1);
    expect(await spaced.fs.readFile('/a.md')).toBe('![Shot](media/shot.png)\n');
  });

  test('moving a file whose name mixes & with a space rewrites a page that links it the way the editor writes it', async () => {
    const { fs, refusals } = await movedWith(
      { 'docs/page.md': '<img src="/docs/page.assets/R%26D plan.png" />\n' },
      { 'docs/page.assets/R&D plan.png': { byteLength: 3 } },
      "mv 'docs/page.assets/R&D plan.png' docs/page.assets/rd.png",
    );

    expect(refusals).toEqual([]);
    expect(await fs.readFile('/docs/page.md')).toBe('<img src="/docs/page.assets/rd.png" />\n');
  });

  test('five files whose names mix & with a space move in one command within the documented spelling limit', async () => {
    const names = [1, 2, 3, 4, 5].map((index) => `R&D plan ${index}.png`);
    const { fs, refusals } = await movedWith(
      { 'page.md': '![Plan](img/R%26D%20plan%201.png)\n' },
      Object.fromEntries(names.map((name) => [`img/${name}`, { byteLength: 3 }])),
      names.map((name, index) => `mv 'img/${name}' img/rd${index + 1}.png`).join('; '),
    );

    expect(refusals).toEqual([]);
    expect(await fs.readFile('/page.md')).toBe('![Plan](img/rd1.png)\n');
  });

  test('pages that leave the moved folder on their own, or with a folder nested in it, have their links to its files rebuilt', async () => {
    const { fs, refusals } = await movedWith(
      {
        'a/out.md': '![X](sub/x.png)\n',
        'a/sub/p.md': '![Y](../y.png) ![X](x.png)\n',
      },
      { 'a/y.png': { byteLength: 3 }, 'a/sub/x.png': { byteLength: 3 } },
      'mv a/out.md out.md && mv a/sub c && mv a b',
    );

    expect(refusals).toEqual([]);
    expect(await fs.readFile('/out.md')).toBe('![X](c/x.png)\n');
    expect(await fs.readFile('/c/p.md')).toBe('![Y](../b/y.png) ![X](x.png)\n');
  });

  test('a held upload moves with its folder and links to it follow', async () => {
    const { fs, refusals } = await movedWith(
      { 'a.md': '![Photo](img/photo.png)\n' },
      { 'img/photo.png': { byteLength: 3, state: 'uploading' } },
      'mv img media',
    );

    expect(refusals).toEqual([]);
    expect(fs.stagedChanges().catalog.renamedFolders).toEqual([{ from: 'img', to: 'media' }]);
    expect(await fs.readFile('/a.md')).toBe('![Photo](media/photo.png)\n');
  });
});

describe('a stored file whose bytes stop being UTF-8 past the probed head', () => {
  const bytes = new Uint8Array([...new Uint8Array(9000).fill(0x61), 0xe9, 0x0a]);

  test.each([
    ['whose head is probed', 'data/latin1.csv', 'text/csv'],
    ['stored as text', 'data/latin1.text', 'application/octet-stream'],
  ])(
    'a file %s is noted as not UTF-8 and an in-place edit stages nothing',
    async (_, path, type) => {
      const store = memoryStore({}, [''], {
        assets: { [path]: { byteLength: bytes.byteLength, bytes, contentType: type } },
      });
      const fs = new CrdtFileSystem({ ...store, storesFiles: storedFilesOf(store) });

      await mountAtWorkspace(fs).exec(`sed -i 's/absent/x/' ${path}`);

      expect(fs.stagedChanges().files).toEqual([]);
      expect(fs.assetReads()).toEqual([
        { path, outcome: 'not-utf8', type, size: bytes.byteLength },
      ]);
    },
  );

  test('a pipeline from such a file writes none of its bytes re-encoded into another file', async () => {
    const path = 'data/latin1.csv';
    const store = memoryStore({}, [''], {
      assets: { [path]: { byteLength: bytes.byteLength, bytes, contentType: 'text/csv' } },
    });
    const fs = new CrdtFileSystem({ ...store, storesFiles: storedFilesOf(store) });

    await mountAtWorkspace(fs).exec(`cat ${path} | sed 's/z/y/' > data/copy.csv`);

    expect(
      fs.stagedChanges().files.flatMap((file) => (file.bytes.byteLength > 0 ? [file.path] : [])),
    ).toEqual([]);
    expect(fs.assetReads()).toEqual([
      { path, outcome: 'not-utf8', type: 'text/csv', size: bytes.byteLength },
    ]);
  });
});

describe('a stored file an exec move makes from a document', () => {
  const RUN = '#!/bin/sh\necho one\n';

  async function staged(command: string) {
    const store = memoryStore({ 'run.sh': RUN }, ['']);
    const fs = new CrdtFileSystem({ ...store, storesFiles: storedFilesOf(store) });
    await mountAtWorkspace(fs).exec(command);
    const changes = fs.stagedChanges();
    return {
      files: changes.files.map((file) => ({ path: file.path, replaces: file.replacesDocument })),
      deletedDocs: changes.catalog.deletedDocs.map((doc) => doc.path),
      documents: changes.documents.map((doc) => doc.path),
    };
  }

  test('names the document it replaces when the move deletes it', async () => {
    expect(await staged('mv run.sh run')).toEqual({
      files: [{ path: 'run', replaces: 'run.sh' }],
      deletedDocs: ['run.sh'],
      documents: [],
    });
  });

  test.each([
    [
      'a rewrite from the moved copy',
      'mv run.sh run.sh.orig && sed s/one/two/ run.sh.orig > run.sh',
      'run.sh.orig',
    ],
    ['a fresh write', "mv run.sh run && printf 'x\\n' > run.sh", 'run'],
  ])(
    'names no document when %s brings the document back to its path',
    async (_, command, moved) => {
      expect(await staged(command)).toEqual({
        files: [{ path: moved, replaces: undefined }],
        deletedDocs: [],
        documents: ['run.sh'],
      });
    },
  );

  test('names the document only on the file that holds its last move', async () => {
    expect(await staged('mv run.sh a; echo x > run.sh; mv run.sh b')).toEqual({
      files: [
        { path: 'a', replaces: undefined },
        { path: 'b', replaces: 'run.sh' },
      ],
      deletedDocs: ['run.sh'],
      documents: [],
    });
  });
});

describe('creating a Markdown page beside a same-stem text document', () => {
  test('leaves the text document untouched as a document instead of converting it to a file', async () => {
    const store = memoryStore({ README: 'start\n' }, ['']);
    const fs = new CrdtFileSystem({
      ...store,
      storesFiles: {},
    });

    await mountAtWorkspace(fs).exec("printf '# Read me\\n' > README.md");

    const { files, documents, catalog } = fs.stagedChanges();
    expect(files).toEqual([]);
    expect(catalog.deletedDocs).toEqual([]);
    expect(documents.map((doc) => doc.path)).toEqual(['README.md']);
  });
});
