import { APPLY_FAST_DIFF_MAX_BYTES } from '@inkeep/openknowledge-core';
import { reconcile as reconcileWithFidelity } from '@inkeep/openknowledge-server';
import { createDocExtensions } from '@inkeep/openknowledge-server/doc-extensions';
import { reconcile } from '@inkeep/openknowledge-server/merge';
import { describe, expect, test } from 'vitest';
import { decideApply } from './apply-decision.ts';
import {
  documentReconciler,
  evaluateMerge,
  type KeepBothInput,
  mergeKeepingBoth,
  type ReconcileInput,
  type ReconcileOutcome,
} from './guarded-merge.ts';

const DOC = 'daemon-doc';

function input(base: string, ours: string, theirs: string): ReconcileInput {
  return { docName: DOC, base, ours, theirs };
}

function keepBoth(base: string, ours: string, theirs: string): KeepBothInput {
  return { relPath: `${DOC}.md`, base, ours, theirs };
}

function blockList(text: string): string[] {
  return text.replace(/\n+$/, '').split(/\n\n+/);
}

function countingReconcile(): {
  fn: (input: ReconcileInput) => ReconcileOutcome;
  count: () => number;
} {
  let count = 0;
  return {
    fn: (i) => {
      count += 1;
      return reconcile(i);
    },
    count: () => count,
  };
}

function occurrences(haystack: string, needle: string): number {
  let count = 0;
  let idx = haystack.indexOf(needle);
  while (idx !== -1) {
    count += 1;
    idx = haystack.indexOf(needle, idx + needle.length);
  }
  return count;
}

function blocks(count: number, prefix: string): string {
  return Array.from({ length: count }, (_, i) => `${prefix}${i}`).join('\n\n');
}

describe('convergence short-circuits resolve without the merge core', () => {
  test('an unchanged local side takes theirs as a clean outcome', () => {
    const core = countingReconcile();
    const outcome = evaluateMerge(input('base', 'base', 'theirs'), core.fn);
    expect(outcome).toEqual({ kind: 'clean', newContent: 'theirs' });
    expect(core.count()).toBe(0);
  });

  test('an unchanged remote side is a noop that keeps the local side', () => {
    const core = countingReconcile();
    const outcome = evaluateMerge(input('base', 'local edit', 'base'), core.fn);
    expect(outcome).toEqual({ kind: 'noop' });
    expect(core.count()).toBe(0);
  });

  test('both sides holding identical content resolves clean, advancing base', () => {
    const core = countingReconcile();
    const outcome = evaluateMerge(input('old', 'converged', 'converged'), core.fn);
    expect(outcome).toEqual({ kind: 'clean', newContent: 'converged' });
    expect(core.count()).toBe(0);
  });

  test('a genuinely divergent in-regime merge is delegated, not short-circuited', () => {
    const core = countingReconcile();
    const outcome = evaluateMerge(
      input(
        'alpha\n\nbeta\n\ngamma',
        'alpha EDITED\n\nbeta\n\ngamma',
        'alpha\n\nbeta\n\ngamma EDITED',
      ),
      core.fn,
    );
    expect(outcome.kind).toBe('merged');
    expect(core.count()).toBe(1);
    if (outcome.kind === 'merged') {
      expect(outcome.newContent).toContain('alpha EDITED');
      expect(outcome.newContent).toContain('gamma EDITED');
    }
  });
});

describe('replaying a converged merge is tolerant where the merge core is not', () => {
  test('the short-circuit returns the shared bytes without duplicating inserts', () => {
    const base = 'para one';
    const converged = 'para one\n\npara two';
    const core = countingReconcile();

    const outcome = evaluateMerge(input(base, converged, converged), core.fn);
    expect(outcome).toEqual({ kind: 'clean', newContent: converged });
    expect(occurrences((outcome as { newContent: string }).newContent, 'para two')).toBe(1);
    expect(core.count()).toBe(0);
  });
});

describe('regime preflight escalates before the production cliffs', () => {
  test('an oversized asymmetric merge escalates to conflicts without reconcile', () => {
    const base = blocks(30_000, 'b');
    const ours = blocks(100, 'o');
    const theirs = blocks(100, 't');
    const core = countingReconcile();

    const outcome = evaluateMerge(input(base, ours, theirs), core.fn);

    expect(outcome.kind).toBe('conflicts');
    expect(core.count()).toBe(0);
    expect(ours.split('\n\n').length).toBe(100);
    if (outcome.kind === 'conflicts') {
      expect(outcome.newContent).toBe(ours);
      expect(outcome.conflicts).toHaveLength(1);
      expect(outcome.conflicts[0]).toEqual({ blockIndex: 0, base, ours, theirs });
    }
  });

  test('an oversized projected target escalates even when each side is under the byte cliff', () => {
    const ours = 'a'.repeat(100_000);
    const theirs = 'b'.repeat(100_000);
    const base = 'seed';
    const core = countingReconcile();

    expect(ours.length).toBeLessThan(APPLY_FAST_DIFF_MAX_BYTES);
    expect(theirs.length).toBeLessThan(APPLY_FAST_DIFF_MAX_BYTES);

    const outcome = evaluateMerge(input(base, ours, theirs), core.fn);

    expect(outcome.kind).toBe('conflicts');
    expect(core.count()).toBe(0);
    if (outcome.kind === 'conflicts') {
      expect(outcome.conflicts[0]).toEqual({ blockIndex: 0, base, ours, theirs });
    }
  });

  test('an ordinary small merge is not escalated on either axis', () => {
    const core = countingReconcile();
    const outcome = evaluateMerge(
      input('one\n\ntwo', 'one EDITED\n\ntwo', 'one\n\ntwo EDITED'),
      core.fn,
    );
    expect(outcome.kind).toBe('merged');
    expect(core.count()).toBe(1);
  });
});

describe('outcome envelope', () => {
  test('conflict-marker content is refused before the merge core', () => {
    const marked = 'body\n\n<<<<<<< HEAD\nmine\n=======\nyours\n>>>>>>> other';
    const core = countingReconcile();
    const outcome = evaluateMerge(input('body', 'body edited', marked), core.fn);
    expect(outcome).toEqual({ kind: 'refused', reason: 'conflict-markers' });
    expect(core.count()).toBe(0);
  });

  test('all five outcome kinds are reachable through the envelope', () => {
    const kinds = new Set<ReconcileOutcome['kind']>([
      evaluateMerge(input('base', 'base', 'base')).kind,
      evaluateMerge(input('base', 'base', 'next')).kind,
      evaluateMerge(input('one\n\ntwo', 'one X\n\ntwo', 'one\n\ntwo Y')).kind,
      evaluateMerge(input(blocks(30_000, 'b'), blocks(100, 'o'), blocks(100, 't'))).kind,
      evaluateMerge(input('body', 'body edited', 'body\n\n<<<<<<< HEAD\na\n=======\nb\n>>>>>>> x'))
        .kind,
    ]);
    expect(kinds).toEqual(new Set(['noop', 'clean', 'merged', 'conflicts', 'refused']));
  });
});

describe('marker-shaped lines that are not a conflict block', () => {
  const setextBase = 'Release Notes\n=======\n\nfirst paragraph\n\nsecond paragraph';

  test('a setext underline on the cloud side merges through the core instead of being refused', () => {
    const core = countingReconcile();
    const outcome = evaluateMerge(
      input(
        setextBase,
        'Release Notes\n=======\n\nfirst paragraph LOCAL\n\nsecond paragraph',
        'Release Notes\n=======\n\nfirst paragraph\n\nsecond paragraph CLOUD',
      ),
      core.fn,
    );
    expect(outcome).toEqual({
      kind: 'merged',
      newContent: 'Release Notes\n=======\n\nfirst paragraph LOCAL\n\nsecond paragraph CLOUD\n',
      mergedBlocks: expect.any(Number),
    });
    expect(core.count()).toBe(1);
  });

  test('a merge core conflict comes back with the original marker-shaped lines', () => {
    const outcome = evaluateMerge(input(setextBase, `${setextBase} LOCAL`, `${setextBase} CLOUD`));
    expect(outcome.kind).toBe('conflicts');
    if (outcome.kind !== 'conflicts') return;
    expect(outcome.newContent).toContain('Release Notes\n=======');
    expect(outcome.newContent).not.toMatch(/[\u{F0000}-\u{F000F}]/u);
    for (const conflict of outcome.conflicts) {
      expect(`${conflict.base}${conflict.ours}${conflict.theirs}`).not.toMatch(
        /[\u{F0000}-\u{F000F}]/u,
      );
    }
  });

  test('a real conflict block on the cloud side is still refused before the core', () => {
    const core = countingReconcile();
    const outcome = evaluateMerge(
      input(
        setextBase,
        `${setextBase} LOCAL`,
        `${setextBase}\n\n<<<<<<< ours\nmine\n=======\ntheirs\n>>>>>>> theirs`,
      ),
      core.fn,
    );
    expect(outcome).toEqual({ kind: 'refused', reason: 'conflict-markers' });
    expect(core.count()).toBe(0);
  });

  test('when every shield character already appears in the text the merge refuses as before', () => {
    const crowded = Array.from({ length: 16 }, (_, index) =>
      String.fromCodePoint(0xf0000 + index),
    ).join('');
    const core = countingReconcile();
    const outcome = evaluateMerge(
      input(
        `${crowded}\n\n${setextBase}`,
        `${crowded}\n\n${setextBase} LOCAL`,
        `${crowded} CLOUD\n\n${setextBase}`,
      ),
      core.fn,
    );
    expect(outcome).toEqual({ kind: 'refused', reason: 'conflict-markers' });
    expect(core.count()).toBe(0);
  });
});

describe('literal conflict blocks in document kinds', () => {
  const base = [
    'before',
    '<<<<<<< example',
    'left fixture',
    '=======',
    'right fixture',
    '>>>>>>> example',
    'after',
    '',
  ].join('\n');

  test('a text document line-merges edits around a literal block and restores every marker byte', () => {
    const ours = base.replace('before', 'before local');
    const theirs = base.replace('after', 'after cloud');

    expect(evaluateMerge(input(base, ours, theirs), documentReconciler('fixture.txt'))).toEqual({
      kind: 'merged',
      newContent: base.replace('before', 'before local').replace('after', 'after cloud'),
      mergedBlocks: expect.any(Number),
    });
  });

  test('a Markdown page with the same complete block remains refused', () => {
    expect(
      evaluateMerge(
        input(base, base.replace('before', 'before local'), base),
        documentReconciler('notes.md'),
      ),
    ).toEqual({ kind: 'refused', reason: 'conflict-markers' });
  });

  test('a text document line-merges when every Markdown shield character is literal content', () => {
    const crowded = Array.from({ length: 16 }, (_, index) =>
      String.fromCodePoint(0xf0000 + index),
    ).join('');
    const crowdedBase = `${crowded}\n${base}`;
    const ours = crowdedBase.replace('before', 'before local');
    const theirs = crowdedBase.replace('after', 'after cloud');

    expect(
      evaluateMerge(input(crowdedBase, ours, theirs), documentReconciler('fixture.txt')),
    ).toEqual({
      kind: 'merged',
      newContent: crowdedBase.replace('before', 'before local').replace('after', 'after cloud'),
      mergedBlocks: expect.any(Number),
    });
  });
});

describe('keeping both versions instead of a conflict', () => {
  test('a block both sides changed keeps the local version first and the incoming one after it', () => {
    expect(
      mergeKeepingBoth(
        keepBoth('# T\n\nbase\n\nend\n', '# T\n\nmine\n\nend\n', '# T\n\nyours\n\nend\n'),
      ),
    ).toMatchObject({
      kind: 'merged',
      newContent: '# T\n\nmine\n\nyours\n\nend\n',
      kept: [{ ours: 'mine', theirs: 'yours', landed: 'both' }],
      propertiesKeptAside: false,
    });
  });

  test('a block one side deleted and the other changed keeps the change', () => {
    expect(
      mergeKeepingBoth(keepBoth('one\n\ntwo\n', 'one\n', 'one\n\ntwo edited\n')),
    ).toMatchObject({
      kind: 'merged',
      newContent: 'one\n\ntwo edited\n',
      kept: [{ theirs: 'two edited', landed: 'theirs' }],
      propertiesKeptAside: false,
    });
  });

  test('changes to different blocks merge as before', () => {
    expect(
      mergeKeepingBoth(keepBoth('one\n\ntwo\n', 'one mine\n\ntwo\n', 'one\n\ntwo yours\n')),
    ).toEqual({
      kind: 'merged',
      newContent: 'one mine\n\ntwo yours\n',
      kept: [],
      propertiesKeptAside: false,
    });
  });

  test('a paragraph a local edit left with a leading space keeps it through an outside edit elsewhere', () => {
    expect(
      mergeKeepingBoth(
        keepBoth(
          '# T\n\n\tindented\n\nend\n',
          '# T\n\n indented\n\nend\n',
          '# T\n\n\tindented\n\nend outside\n',
        ),
      ),
    ).toEqual({
      kind: 'merged',
      newContent: '# T\n\n indented\n\nend outside\n',
      kept: [],
      propertiesKeptAside: false,
    });
  });

  test('both versions of a block keep their leading whitespace when both are kept', () => {
    expect(
      mergeKeepingBoth(
        keepBoth(
          '# T\n\n\tindented\n\nend\n',
          '# T\n\n indented\n\nend\n',
          '# T\n\n\tindented outside\n\nend\n',
        ),
      ),
    ).toMatchObject({
      kind: 'merged',
      newContent: '# T\n\n indented\n\n\tindented outside\n\nend\n',
    });
  });

  test('an empty base merges both sides with the blocks they share once, the local version first', () => {
    expect(mergeKeepingBoth(keepBoth('', 'shared\n\nmine\n', 'shared\n\nyours\n'))).toEqual({
      kind: 'merged',
      newContent: 'shared\n\nmine\n\nyours\n',
      kept: [],
      propertiesKeptAside: false,
    });
  });

  test('an empty base places the blocks only one side has where that side has them', () => {
    expect(mergeKeepingBoth(keepBoth('', 'a\n\nb\n\nc\n', 'x\n\na\n\nc\n'))).toEqual({
      kind: 'merged',
      newContent: 'x\n\na\n\nb\n\nc\n',
      kept: [],
      propertiesKeptAside: false,
    });
  });

  test('an empty base with nothing in common merges both whole, the local version first', () => {
    expect(mergeKeepingBoth(keepBoth('', 'mine\n', 'yours\n'))).toEqual({
      kind: 'merged',
      newContent: 'mine\n\nyours\n',
      kept: [],
      propertiesKeptAside: false,
    });
  });

  test('an empty base and an outside side with no blocks keep the local version', () => {
    expect(mergeKeepingBoth(keepBoth('', 'mine\n', '\n'))).toEqual({
      kind: 'merged',
      newContent: 'mine\n',
      kept: [],
      propertiesKeptAside: false,
    });
  });

  test('an incoming Git conflict block beside local edits keeps the local version', () => {
    const marked = 'body\n\n<<<<<<< HEAD\na\n=======\nb\n>>>>>>> x\n';
    expect(mergeKeepingBoth(keepBoth('body\n', 'body edited\n', marked))).toEqual({
      kind: 'kept-live',
      newContent: 'body edited\n',
      refusal: { kind: 'refused', reason: 'conflict-markers' },
    });
  });

  test('a setext underline in the incoming version merges instead of being refused', () => {
    expect(
      mergeKeepingBoth(
        keepBoth('Title\n\nbody\n', 'Title\n\nbody edited\n', 'Title\n=======\n\nbody\n'),
      ),
    ).toEqual({
      kind: 'merged',
      newContent: 'Title\n=======\n\nbody edited\n',
      kept: [],
      propertiesKeptAside: false,
    });
  });

  test('an incoming Git conflict block with no local edits is taken as it is', () => {
    const marked = 'body\n\n<<<<<<< HEAD\na\n=======\nb\n>>>>>>> x\n';
    expect(mergeKeepingBoth(keepBoth('body\n', 'body\n', marked))).toEqual({
      kind: 'clean',
      newContent: marked,
    });
  });

  test('a document too large for the block merge keeps the local version and moves the incoming one aside', () => {
    const base = blockList(blocks(3000, 'b'));
    const ours = base.map((block, i) => (i === 10 ? 'mine' : block));
    const theirs = base.map((block, i) => (i === 2900 ? 'yours' : block));
    expect(
      mergeKeepingBoth(keepBoth(base.join('\n\n'), ours.join('\n\n'), theirs.join('\n\n'))),
    ).toEqual({
      kind: 'kept-live',
      newContent: ours.join('\n\n'),
      refusal: { kind: 'refused', reason: 'too-large' },
    });
  });

  test('properties both sides changed in different keys merge into one frontmatter region', () => {
    const base = '---\ntitle: Plan\nstatus: draft\n---\n\nBody.\n';
    const ours = '---\ntitle: Plan v2\nstatus: draft\n---\n\nBody.\n';
    const theirs = '---\ntitle: Plan\nstatus: final\n---\n\nBody.\n';
    expect(mergeKeepingBoth(keepBoth(base, ours, theirs))).toEqual({
      kind: 'merged',
      newContent: '---\ntitle: Plan v2\nstatus: final\n---\n\nBody.\n',
      kept: [],
      propertiesKeptAside: false,
    });
  });

  test('a property both sides changed keeps the local value and sets the incoming one aside in the body', () => {
    const base = '---\ntitle: Plan\ntags: [a]\n---\n\nPara.\n';
    const ours = '---\ntitle: Mine\ntags: [a]\n---\n\nPara mine.\n';
    const theirs = '---\ntitle: Yours\ntags: [a, b]\n---\n\nPara yours.\n';
    const outcome = mergeKeepingBoth(keepBoth(base, ours, theirs));
    expect(outcome).toMatchObject({
      kind: 'merged',
      newContent:
        '---\ntitle: Mine\ntags: [a, b]\n---\n\n```yaml\ntitle: Yours\n```\n\nPara mine.\n\nPara yours.\n',
      kept: [{ ours: 'Para mine.', theirs: 'Para yours.', landed: 'both' }],
      propertiesKeptAside: true,
    });
    if (outcome.kind !== 'merged') throw new Error('expected a merge');
    expect(outcome.newContent.match(/^---$/gm)).toHaveLength(2);
  });

  test('properties that cannot be merged by key keep the local region and set the incoming one aside', () => {
    const base = '---\n- a\n---\n\nBody.\n';
    const ours = '---\n- mine\n---\n\nBody.\n';
    const theirs = '---\n- yours\n---\n\nBody.\n';
    expect(mergeKeepingBoth(keepBoth(base, ours, theirs))).toEqual({
      kind: 'merged',
      newContent: '---\n- mine\n---\n\n```yaml\n- yours\n```\n\nBody.\n',
      kept: [],
      propertiesKeptAside: true,
    });
  });

  test('an unchanged incoming side changes nothing', () => {
    expect(mergeKeepingBoth(keepBoth('base\n', 'mine\n', 'base\n'))).toEqual({ kind: 'noop' });
  });
});

describe('the fidelity check the single-file server runs before keeping both', () => {
  const documentFacts = createDocExtensions();
  const SAVED = '# Doc\n\nA\n\nB\n\nC\n';
  const EDITED_HERE = '# Doc\n\nA\n\nX\n\nB edited\n\nC\n';
  const EDITED_OUTSIDE = '# Doc\n\nA\n\nX\n\nB\n\nC\n';

  test('the single-file server refuses this input on a repeated block', () => {
    expect(
      reconcileWithFidelity(documentFacts, {
        docName: DOC,
        base: SAVED,
        ours: EDITED_HERE,
        theirs: EDITED_OUTSIDE,
      }),
    ).toMatchObject({
      kind: 'refused',
      reason: 'check-failed',
      failure: { check: 'single-occurrence' },
    });
  });

  test('the folder host keeps the local version and moves the incoming one aside', () => {
    expect(mergeKeepingBoth(keepBoth(SAVED, EDITED_HERE, EDITED_OUTSIDE))).toMatchObject({
      kind: 'kept-live',
      newContent: EDITED_HERE,
      refusal: { reason: 'check-failed', failure: { check: 'single-occurrence' } },
    });
  });
});

describe('files with no merge engine', () => {
  test.each(['diagram.mmd', 'board.excalidraw', 'notes.txt'])(
    '%s keeps the local version and not the incoming one',
    (relPath) => {
      expect(
        mergeKeepingBoth({ relPath, base: 'base\n', ours: 'mine\n', theirs: 'yours\n' }),
      ).toEqual({ kind: 'no-engine', newContent: 'mine\n' });
    },
  );

  test.each(['api.json.md', 'script.py.md', 'flow.mmd.md', 'board.excalidraw.mdx'])(
    '%s is Markdown and merges',
    (relPath) => {
      expect(
        mergeKeepingBoth({
          relPath,
          base: 'one\n\ntwo\n',
          ours: 'one mine\n\ntwo\n',
          theirs: 'one\n\ntwo yours\n',
        }),
      ).toEqual({
        kind: 'merged',
        newContent: 'one mine\n\ntwo yours\n',
        kept: [],
        propertiesKeptAside: false,
      });
    },
  );

  test('an outside change to an engine-less file nobody edited here is taken as it is', () => {
    expect(
      mergeKeepingBoth({
        relPath: 'diagram.mmd',
        base: 'base\n',
        ours: 'base\n',
        theirs: 'yours\n',
      }),
    ).toEqual({ kind: 'clean', newContent: 'yours\n' });
  });
});

describe('a document merges by the kind its path names', () => {
  function decide(relPath: string, docName: string, base: string, ours: string, theirs: string) {
    const merge: ReconcileInput = { docName, base, ours, theirs };
    return decideApply(merge, evaluateMerge(merge, documentReconciler(relPath)));
  }

  test('a code file edited on different lines on each side applies both edits byte for byte', () => {
    const base =
      'export function a() {\r\n\treturn 1;\r\n}\r\n\r\nexport function b() {\r\n\treturn 2;\r\n}';
    const ours =
      'export function a() {\r\n\treturn 10;\r\n}\r\n\r\nexport function b() {\r\n\treturn 2;\r\n}';
    const theirs =
      'export function a() {\r\n\treturn 1;\r\n}\r\n\r\nexport function b() {\r\n\treturn 20;\r\n}';

    expect(decide('src/app.ts', 'src/app.ts', base, ours, theirs)).toEqual({
      kind: 'apply',
      newContent:
        'export function a() {\r\n\treturn 10;\r\n}\r\n\r\nexport function b() {\r\n\treturn 20;\r\n}',
    });
  });

  test.each([
    {
      relPath: 'config.json',
      base: '{\n  "a": 1,\n  "b": 2,\n  "c": 3\n}\n',
      ours: '{\n  "a": 10,\n  "b": 2,\n  "c": 3\n}\n',
      theirs: '{\n  "a": 1,\n  "b": 2,\n  "c": 30\n}\n',
      merged: '{\n  "a": 10,\n  "b": 2,\n  "c": 30\n}\n',
    },
    {
      relPath: 'deploy/config.yaml',
      base: 'app:\n  name: x\n  replicas: 1\nenv:\n  - A\n  - B\n',
      ours: 'app:\n  name: y\n  replicas: 1\nenv:\n  - A\n  - B\n',
      theirs: 'app:\n  name: x\n  replicas: 1\nenv:\n  - A\n  - C\n',
      merged: 'app:\n  name: y\n  replicas: 1\nenv:\n  - A\n  - C\n',
    },
    {
      relPath: 'flow.mmd',
      base: 'graph TD\n  A --> B\n  B --> C\n  C --> D\n',
      ours: 'graph TD\n  A --> X\n  B --> C\n  C --> D\n',
      theirs: 'graph TD\n  A --> B\n  B --> C\n  C --> Y\n',
      merged: 'graph TD\n  A --> X\n  B --> C\n  C --> Y\n',
    },
    {
      relPath: 'board.excalidraw',
      base: '{\n  "type": "excalidraw",\n  "version": 2,\n  "elements": [],\n  "appState": {}\n}',
      ours: '{\n  "type": "excalidraw",\n  "version": 3,\n  "elements": [],\n  "appState": {}\n}',
      theirs:
        '{\n  "type": "excalidraw",\n  "version": 2,\n  "elements": [],\n  "appState": {"gridSize": 20}\n}',
      merged:
        '{\n  "type": "excalidraw",\n  "version": 3,\n  "elements": [],\n  "appState": {"gridSize": 20}\n}',
    },
    {
      relPath: 'Makefile',
      base: 'all: build\n\nbuild:\n\tcc -o app main.c\n\ntest:\n\t./app --test\n',
      ours: 'all: build\n\nbuild:\n\tcc -O2 -o app main.c\n\ntest:\n\t./app --test\n',
      theirs: 'all: build\n\nbuild:\n\tcc -o app main.c\n\ntest:\n\t./app --test --verbose\n',
      merged: 'all: build\n\nbuild:\n\tcc -O2 -o app main.c\n\ntest:\n\t./app --test --verbose\n',
    },
  ])(
    '$relPath edited on different lines on each side merges by line',
    ({ relPath, base, ours, theirs, merged }) => {
      expect(decide(relPath, relPath, base, ours, theirs)).toEqual({
        kind: 'apply',
        newContent: merged,
      });
    },
  );

  test('a code file edited on the same line on each side is a conflict that keeps every side', () => {
    const base = 'def main():\n    port = 80\n    run(port)\n';
    const ours = 'def main():\n    port = 8080\n    run(port)\n';
    const theirs = 'def main():\n    port = 9090\n    run(port)\n';

    expect(decide('scripts/serve.py', 'scripts/serve.py', base, ours, theirs)).toEqual({
      kind: 'conflict',
      record: { reason: 'block-conflict', base, ours, theirs },
    });
  });

  test('a file with a byte order mark merges different-line edits and keeps the mark', () => {
    const base = '\uFEFFname,qty\r\napples,1\r\npears,2\r\nplums,3\r\n';
    const ours = '\uFEFFname,qty\r\napples,10\r\npears,2\r\nplums,3\r\n';
    const theirs = '\uFEFFname,qty\r\napples,1\r\npears,2\r\nplums,30\r\n';

    expect(decide('stock.csv', 'stock.csv', base, ours, theirs)).toEqual({
      kind: 'apply',
      newContent: '\uFEFFname,qty\r\napples,10\r\npears,2\r\nplums,30\r\n',
    });
  });

  test('a page keeps the Markdown block merge', () => {
    const base = 'alpha\n\nbeta\n\ngamma\n';
    const ours = 'alpha EDITED\n\nbeta\n\ngamma\n';
    const theirs = 'alpha\n\nbeta\n\ngamma EDITED\n';
    const merge: ReconcileInput = { docName: 'notes', base, ours, theirs };

    expect(evaluateMerge(merge, documentReconciler('notes.md'))).toEqual(reconcile(merge));
    expect(decide('notes.md', 'notes', base, ours, theirs)).toEqual({
      kind: 'apply',
      newContent: 'alpha EDITED\n\nbeta\n\ngamma EDITED\n',
    });
  });

  test('a page whose name ends in a code extension merges its blocks instead of dropping both edits', () => {
    const base = '# Notes on test.py\n\nfirst\n\nsecond\n';
    const ours = '# Notes on test.py\n\nfirst EDITED\n\nsecond\n';
    const theirs = '# Notes on test.py\n\nfirst\n\nsecond EDITED\n';

    expect(decide('test.py.md', 'test.py', base, ours, theirs)).toEqual({
      kind: 'apply',
      newContent: '# Notes on test.py\n\nfirst EDITED\n\nsecond EDITED\n',
    });
  });
});

describe('a text document merges by line within the work budget at any size the document limit admits', () => {
  function decide(relPath: string, base: string, ours: string, theirs: string) {
    const merge: ReconcileInput = { docName: relPath, base, ours, theirs };
    return decideApply(merge, evaluateMerge(merge, documentReconciler(relPath)));
  }

  function replaced(rows: readonly string[], index: number, row: string): string[] {
    return rows.map((existing, at) => (at === index ? row : existing));
  }

  test.each([
    {
      size: 'over 85K characters a side',
      rows: Array.from(
        { length: 9_000 },
        (_, i) => `item-${String(i).padStart(5, '0')},${i % 7}\n`,
      ),
    },
    {
      size: '500 KiB',
      rows: Array.from(
        { length: 16_000 },
        (_, i) => `record-${String(i).padStart(6, '0')},${'v'.repeat(17)}\n`,
      ),
    },
  ])('edits to the first and next-to-last lines of a file $size both land', ({ rows }) => {
    const last = rows.length - 2;
    const ours = replaced(rows, 0, 'header,edited\n');
    const theirs = replaced(rows, last, 'footer,edited\n');

    expect(rows.join('').length).toBeGreaterThan(85_000);
    expect(decide('data.csv', rows.join(''), ours.join(''), theirs.join(''))).toEqual({
      kind: 'apply',
      newContent: replaced(ours, last, 'footer,edited\n').join(''),
    });
  });

  test('one edit a side to a file of 4,000 identical rows merges row for row', () => {
    const rows = Array.from({ length: 4_000 }, () => 'same,row\n');
    const ours = replaced(rows, 10, 'ours,row\n');
    const theirs = replaced(rows, 3_990, 'theirs,row\n');

    expect(decide('data.csv', rows.join(''), ours.join(''), theirs.join(''))).toEqual({
      kind: 'apply',
      newContent: replaced(ours, 3_990, 'theirs,row\n').join(''),
    });
  });

  test('a 2,100-line block deletion on one side and a one-line edit on the other both land', () => {
    const rows = Array.from(
      { length: 3_000 },
      (_, i) => `line-${String(i).padStart(5, '0')},${'x'.repeat(39)}\n`,
    );
    const ours = [...rows.slice(0, 500), ...rows.slice(2_600)];
    const theirs = replaced(rows, 2_900, 'edited,row\n');

    expect(rows.join('').length).toBeGreaterThan(148 * 1024);
    expect(decide('data.csv', rows.join(''), ours.join(''), theirs.join(''))).toEqual({
      kind: 'apply',
      newContent: [
        ...rows.slice(0, 500),
        ...replaced(rows, 2_900, 'edited,row\n').slice(2_600),
      ].join(''),
    });
  });

  test('a 2,001-row append on one side and a one-row edit on the other both land', () => {
    const rows = Array.from({ length: 2_000 }, (_, i) => `row-${i}\n`);
    const appended = Array.from({ length: 2_001 }, (_, i) => `new-${i}\n`);
    const ours = [...rows, ...appended];
    const theirs = replaced(rows, 5, 'edited\n');

    expect(decide('data.csv', rows.join(''), ours.join(''), theirs.join(''))).toEqual({
      kind: 'apply',
      newContent: [...replaced(rows, 5, 'edited\n'), ...appended].join(''),
    });
  });

  test('forty scattered edits a side in a 2,000-line file merge within the work budget', () => {
    const rows = Array.from({ length: 2_000 }, (_, i) => `entry-${i}: ${i * 7}\n`);
    const editedAt = (offset: number, mark: string): string[] =>
      rows.map((row, i) => (i % 50 === offset ? `${mark}${row}` : row));

    expect(
      decide('config.yaml', rows.join(''), editedAt(0, 'o-').join(''), editedAt(25, 't-').join('')),
    ).toEqual({
      kind: 'apply',
      newContent: rows
        .map((row, i) => (i % 50 === 0 ? `o-${row}` : i % 50 === 25 ? `t-${row}` : row))
        .join(''),
    });
  });

  test('edits scattered across a file on both sides beyond the work budget raise the conflict row', () => {
    const rows = Array.from({ length: 15_000 }, (_, i) => `${i.toString(36)}\n`);
    const base = rows.join('');
    const ours = rows.map((row, i) => (i % 20 === 0 ? `o${row}` : row)).join('');
    const theirs = rows.map((row, i) => (i % 20 === 10 ? `t${row}` : row)).join('');

    expect(ours.length + theirs.length).toBeLessThan(APPLY_FAST_DIFF_MAX_BYTES * 0.6);
    expect(decide('data.csv', base, ours, theirs)).toEqual({
      kind: 'conflict',
      record: { reason: 'block-conflict', base, ours, theirs },
    });
  });
});
