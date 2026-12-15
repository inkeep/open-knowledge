import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { describe, expect, test } from 'vitest';
import { runBrainCommand } from './brain-shell.ts';
import { ConnectionViews } from './connection-views.ts';
import { memoryStore } from './crdt-fs.test-helper.ts';

const FILES = {
  'a.md': '# Alpha\nwebhook setup\n',
  'b.md': '# Beta\nnothing here\n',
  'c.md': '# Gamma\nWEBHOOK shouting\n',
  'guides/d.md': '# Delta\nagent webhook\nagent again\n',
  'guides/e.md': '# Epsilon\nagent only\n',
  'f.md': { content: '# Zeta\nwebhook not mirrored yet\n', mirrored: false },
  'g.md': '# Eta\na cla\u017fs apart\n',
  'h.md': '# Theta\nbin\u0000ary\n',
};

const COMMANDS = [
  'grep -rln webhook .',
  'grep -rn webhook .',
  'grep -ril webhook .',
  'grep -rc webhook .',
  'grep -rL webhook .',
  'grep -rv webhook .',
  'grep -rn -e zzqq -e webhook .',
  'grep -rn agent guides',
  'grep -rl webhook . | head -1',
  'grep -rl webhook . ; cat b.md',
  'cat b.md | grep -c nothing',
  'grep -rl webhook . | xargs cat',
  "echo 'webhook staged' > new.md && grep -rl webhook .",
  'grep -rE "web.?hook" -l .',
  'grep -ril class .',
  'rg -l webhook .',
  'rg -n webhook',
  'rg -c webhook .',
  'rg -c --include-zero webhook .',
  'rg -il class .',
  'rg -S Webhook -l .',
  'rg -i webhook --count-matches',
  'rg -n -e zzqq -e webhook .',
  'rg -F -l "agent webhook" .',
  'rg -w agent guides',
  'rg -o "web.?hook" .',
  'rg -v webhook -l .',
  'rg --files-without-match webhook .',
  'rg -l webhook . | head -1',
  "echo 'webhook staged' > new.md && rg -l webhook .",
];

async function outputs(noMentionScan: boolean) {
  const store = memoryStore(FILES, [], { noMentionScan });
  const results = [];
  for (const command of COMMANDS) {
    const run = await runBrainCommand({ store, command });
    results.push({ command, stdout: run.stdout, stderr: run.stderr, exitCode: run.exitCode });
  }
  return { results, store };
}

describe('the grep and rg prefilter changes what they read, never what they print', () => {
  test('every command prints the same with and without the mirrored mention scan', async () => {
    const scanned = await outputs(false);
    const unscanned = await outputs(true);
    expect(scanned.results).toEqual(unscanned.results);
    expect(scanned.store.calls.mentionScans).toBeGreaterThan(0);
    expect(scanned.store.counts.mirrorReads).toBeLessThan(unscanned.store.counts.mirrorReads);
  });

  test('a recursive grep reads only mirrored documents that mention the literal', async () => {
    const store = memoryStore(FILES);
    const run = await runBrainCommand({ store, command: 'grep -rl webhook .' });
    expect(run.stdout.split('\n').filter(Boolean).sort()).toEqual(['a.md', 'f.md', 'guides/d.md']);
    expect(run.reads.map((read) => read.path).sort()).toEqual([
      'a.md',
      'c.md',
      'f.md',
      'guides/d.md',
    ]);
  });

  test('a recursive grep reads a document with no mirrored size once, not again to stat it', async () => {
    const store = memoryStore(FILES);
    await runBrainCommand({ store, command: 'grep -rl webhook .' });
    expect(store.counts.headReads).toBe(1);
  });

  test('a grep that later reads a file outside the scan still sees its text', async () => {
    const store = memoryStore(FILES);
    const run = await runBrainCommand({ store, command: 'grep -rl webhook . ; cat b.md' });
    expect(run.stdout).toContain('nothing here');
  });

  test('a recursive rg reads only mirrored documents that mention the literal', async () => {
    const store = memoryStore(FILES);
    const run = await runBrainCommand({ store, command: 'rg -l webhook' });
    expect(run.stdout.split('\n').filter(Boolean).sort()).toEqual([
      'a.md',
      'c.md',
      'f.md',
      'guides/d.md',
    ]);
    expect(run.reads.map((read) => read.path).sort()).toEqual([
      'a.md',
      'c.md',
      'f.md',
      'guides/d.md',
    ]);
  });

  test('a case-insensitive search finds a long s that folds to s with and without the scan', async () => {
    for (const command of ['grep -ril class .', 'rg -il class']) {
      const store = memoryStore(FILES);
      const run = await runBrainCommand({ store, command });
      expect(run.stdout).toBe('g.md\n');
    }
  });

  test.each([
    ['grep -rl webhook .', ['a.md', 'b.md', 'f.md', 'guides/d.md']],
    ['rg -l webhook', ['a.md', 'b.md', 'c.md', 'f.md', 'guides/d.md']],
  ])(
    'a page this connection wrote after its mirror is searched though the scan rules it out: %s',
    async (command, listed) => {
      const store = memoryStore(FILES);
      store.editAfterMirror('b.md', (text) => text.insert(text.length, 'webhook added later\n'));
      store.recordWrite('conn-a', 'b.md');
      const scans: (readonly string[])[] = [];
      const run = await runBrainCommand({
        store: {
          ...store,
          corpus: {
            ...store.corpus,
            mirroredHeadsMentioning: async (needles: readonly string[]) => {
              scans.push(needles);
              return new Map([[storedDocumentPath('b.md'), false]]);
            },
          },
        },
        command,
        connection: { id: 'conn-a', views: new ConnectionViews() },
      });
      expect(scans).toHaveLength(1);
      expect(run.stdout.split('\n').filter(Boolean).sort()).toEqual(listed);
    },
  );
});
