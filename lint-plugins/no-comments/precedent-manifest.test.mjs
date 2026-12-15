import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, test } from 'vitest';
import { classifyComment } from './allowlist.mjs';
import { extractComments } from './extract.mjs';
import { loadPrecedentRegistry } from './index.mjs';
import { UnvalidatedPrecedentRegistry } from './precedents.mjs';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const THIS_TREE = join(MODULE_DIR, '..', '..');
const thisTree = loadPrecedentRegistry(THIS_TREE);

function verdictFor(citation, precedentRegistry) {
  const [comment] = extractComments(citation);
  return classifyComment(comment, { precedentRegistry });
}

describe('a repo root with no PRECEDENTS.md of its own', () => {
  const foreignRoot = mkdtempSync(join(tmpdir(), 'no-comments-foreign-root-'));
  const [nameThisTreeListed] = thisTree;
  const nameThisTreeNeverListed = 'a-name-this-tree-never-listed';
  const numberThisTreeMaps = 38;
  const numberThisTreeRetired = 52;
  const numberThisTreeNeverIssued = 999;

  afterAll(() => {
    rmSync(foreignRoot, { recursive: true, force: true });
  });

  test('is a scratch tree with no PRECEDENTS.md, the shape the codemod --root flag is pointed at', () => {
    expect(existsSync(join(foreignRoot, 'PRECEDENTS.md'))).toBe(false);
    expect(foreignRoot).not.toBe(THIS_TREE);
    expect(thisTree.has(nameThisTreeListed)).toBe(true);
    expect(thisTree.has(nameThisTreeNeverListed)).toBe(false);
  });

  test('loads a registry that validates nothing rather than borrowing this tree names', () => {
    const registry = loadPrecedentRegistry(foreignRoot);
    expect(registry).toBeInstanceOf(UnvalidatedPrecedentRegistry);
    expect([...registry]).toStrictEqual([]);
  });

  test('says so rather than degrading in silence, naming the root and the missing file', () => {
    const announced = [];
    const uncachedRoot = mkdtempSync(join(tmpdir(), 'no-comments-foreign-root-'));
    try {
      loadPrecedentRegistry(uncachedRoot, { notify: (line) => announced.push(line) });
    } finally {
      rmSync(uncachedRoot, { recursive: true, force: true });
    }

    expect(announced).toHaveLength(1);
    expect(announced[0]).toContain(uncachedRoot);
    expect(announced[0]).toContain('PRECEDENTS.md');
  });

  test('says so once, not once per lane: the absent file is a cached state, not a miss', () => {
    const announced = [];
    const uncachedRoot = mkdtempSync(join(tmpdir(), 'no-comments-foreign-root-'));
    try {
      const first = loadPrecedentRegistry(uncachedRoot, { notify: (line) => announced.push(line) });
      const second = loadPrecedentRegistry(uncachedRoot, {
        notify: (line) => announced.push(line),
      });
      expect(second).toBe(first);
    } finally {
      rmSync(uncachedRoot, { recursive: true, force: true });
    }

    expect(announced).toHaveLength(1);
  });

  test('admits a citation this tree never listed instead of marking it invalid for deletion', () => {
    const verdict = verdictFor(
      `// per precedent #${nameThisTreeNeverListed}(any-part)`,
      loadPrecedentRegistry(foreignRoot),
    );
    expect(verdict.allowed).toBe(true);
    expect(verdict.class).toBe('precedent-citation');
  });

  test('reaches that verdict for every citation, so no verdict turns on this tree list', () => {
    const registry = loadPrecedentRegistry(foreignRoot);
    const shape = (name) => {
      const verdict = verdictFor(`// per precedent #${name}`, registry);
      return { allowed: verdict.allowed, class: verdict.class };
    };

    expect(shape(nameThisTreeNeverListed)).toStrictEqual(shape(nameThisTreeListed));
  });

  test('admits a citation by a number this tree retired, because retirement is this tree ruling', () => {
    const verdict = verdictFor(
      `// per precedent #${numberThisTreeRetired}`,
      loadPrecedentRegistry(foreignRoot),
    );
    expect(verdict.allowed).toBe(true);
    expect(verdict.class).toBe('precedent-citation');
  });

  test('admits a citation by a number this tree never issued instead of marking it invalid for deletion', () => {
    const verdict = verdictFor(
      `// per precedent #${numberThisTreeNeverIssued}`,
      loadPrecedentRegistry(foreignRoot),
    );
    expect(verdict.allowed).toBe(true);
    expect(verdict.class).toBe('precedent-citation');
  });

  test('reaches that verdict for every numbered citation, so no verdict turns on this tree numbering', () => {
    const shapeIn = (registry) => (number) => {
      const verdict = verdictFor(`// per precedent #${number}`, registry);
      return { allowed: verdict.allowed, class: verdict.class };
    };
    const inThisTree = shapeIn(thisTree);
    const inForeignRoot = shapeIn(loadPrecedentRegistry(foreignRoot));

    expect(inThisTree(numberThisTreeNeverIssued)).not.toStrictEqual(inThisTree(numberThisTreeMaps));
    expect(inForeignRoot(numberThisTreeNeverIssued)).toStrictEqual(
      inForeignRoot(numberThisTreeMaps),
    );
    expect(inForeignRoot(numberThisTreeRetired)).toStrictEqual(inForeignRoot(numberThisTreeMaps));
  });

  test('this tree rejects a fabricated citation against the PRECEDENTS.md it carries, the public list on the mirror', () => {
    const registry = loadPrecedentRegistry(THIS_TREE);
    expect(registry).not.toBeInstanceOf(UnvalidatedPrecedentRegistry);

    const verdict = verdictFor(`// per precedent #${nameThisTreeNeverListed}`, registry);
    expect(verdict.allowed).toBe(false);
    expect(verdict.class).toBe('invalid-precedent');
  });
});

describe('a long-lived host reads PRECEDENTS.md as it is now, not as it was at first load', () => {
  const root = mkdtempSync(join(tmpdir(), 'no-comments-precedents-mtime-'));
  const precedentsPath = join(root, 'PRECEDENTS.md');
  const ruleWrittenFirst = 'a-rule-written-first';
  const ruleAddedLater = 'a-rule-added-later';
  const PINNED_EPOCH_SECONDS = 1_700_000_000;

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const registrySource = (names) =>
    `## Scratch\n\n${names.map((name) => `- \`${name}\`: A rule.\n`).join('')}`;

  let pinsIssued = 0;
  const pinDistinctMtime = (path) => {
    pinsIssued += 1;
    const seconds = PINNED_EPOCH_SECONDS + pinsIssued;
    utimesSync(path, seconds, seconds);
  };

  const writeRegistry = (names) => {
    writeFileSync(precedentsPath, registrySource(names));
    pinDistinctMtime(precedentsPath);
  };

  test('a precedent added between two calls in one process is admitted by the second', () => {
    writeRegistry([ruleWrittenFirst]);
    const first = loadPrecedentRegistry(root);
    expect(first.has(ruleWrittenFirst)).toBe(true);
    expect(first.has(ruleAddedLater)).toBe(false);

    writeRegistry([ruleWrittenFirst, ruleAddedLater]);

    const second = loadPrecedentRegistry(root);
    expect(second.has(ruleAddedLater)).toBe(true);
    expect(verdictFor(`// per precedent #${ruleAddedLater}`, second).class).toBe(
      'precedent-citation',
    );
  });

  test('an unedited registry keeps serving the parse it already paid for', () => {
    expect(loadPrecedentRegistry(root)).toBe(loadPrecedentRegistry(root));
  });

  test('a PRECEDENTS.md that appears after an unvalidated load starts validating', () => {
    const bare = mkdtempSync(join(tmpdir(), 'no-comments-precedents-late-'));
    try {
      expect(loadPrecedentRegistry(bare, { notify: () => {} })).toBeInstanceOf(
        UnvalidatedPrecedentRegistry,
      );

      writeFileSync(
        join(bare, 'PRECEDENTS.md'),
        `## Scratch\n\n- \`${ruleWrittenFirst}\`: A rule.\n`,
      );

      const registry = loadPrecedentRegistry(bare, { notify: () => {} });
      expect(registry).not.toBeInstanceOf(UnvalidatedPrecedentRegistry);
      expect(registry.has(ruleWrittenFirst)).toBe(true);
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
  });

  test('a precedent added by a write that leaves the mtime unchanged is admitted by the second call', () => {
    const collidingRoot = mkdtempSync(join(tmpdir(), 'no-comments-precedents-same-mtime-'));
    const collidingPath = join(collidingRoot, 'PRECEDENTS.md');
    const writeAtOneInstant = (names) => {
      writeFileSync(collidingPath, registrySource(names));
      utimesSync(collidingPath, PINNED_EPOCH_SECONDS, PINNED_EPOCH_SECONDS);
    };

    try {
      writeAtOneInstant([ruleWrittenFirst]);
      const mtimeAtFirstLoad = statSync(collidingPath).mtimeMs;
      const first = loadPrecedentRegistry(collidingRoot);
      expect(first.has(ruleWrittenFirst)).toBe(true);
      expect(first.has(ruleAddedLater)).toBe(false);

      writeAtOneInstant([ruleWrittenFirst, ruleAddedLater]);
      expect(statSync(collidingPath).mtimeMs).toBe(mtimeAtFirstLoad);
      expect(readFileSync(collidingPath, 'utf8')).toContain(`\`${ruleAddedLater}\``);

      const second = loadPrecedentRegistry(collidingRoot);
      expect(second.has(ruleAddedLater)).toBe(true);
      expect(verdictFor(`// per precedent #${ruleAddedLater}`, second).class).toBe(
        'precedent-citation',
      );
    } finally {
      rmSync(collidingRoot, { recursive: true, force: true });
    }
  });
});
