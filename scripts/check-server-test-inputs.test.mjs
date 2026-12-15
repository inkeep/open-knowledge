import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, test } from 'vitest';
import { createTempDirFactory } from '../test-support/temp-dir.test-helper.ts';
import {
  escapingReads,
  globalDependencyCovers,
  KNOWN_UNSWEPT,
  knownUnsweptWitness,
  missingKnownUnswept,
  packageRelativeGlobCovers,
  uncoveredReads,
} from './check-server-test-inputs.mjs';
import { memberDirs } from './check-typescript-resolution.mjs';
import { readJsoncOrError } from './read-jsonc.mjs';

const makeTempDir = createTempDirFactory(afterAll);

const OK_ROOT = fileURLToPath(new URL('..', import.meta.url));
const TASK = '@inkeep/openknowledge-server#test';

function fixtureRootWithout(glob) {
  const turbo = JSON.parse(readFileSync(join(OK_ROOT, 'turbo.json'), 'utf-8'));
  const inputs = turbo.tasks[TASK].inputs;
  expect(inputs, `fixture precondition: ${glob} must be declared`).toContain(glob);
  turbo.tasks[TASK].inputs = inputs.filter((entry) => entry !== glob);

  const root = makeTempDir('ok-server-inputs-');
  writeFileSync(join(root, 'turbo.json'), JSON.stringify(turbo, null, 2));

  for (const [target, readers] of escapingReads(OK_ROOT)) {
    for (const reader of readers) {
      const dest = join(root, 'packages/server', reader);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, readFileSync(join(OK_ROOT, 'packages/server', reader), 'utf-8'));
    }
    const targetPath = join(root, target);
    if (statSync(join(OK_ROOT, target)).isDirectory()) {
      mkdirSync(targetPath, { recursive: true });
      continue;
    }
    mkdirSync(dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, '');
  }
  return root;
}

describe('check-server-test-inputs', () => {
  test.each([['../../test-support/*.ts', 'test-support/']])(
    'reds when %s is dropped from the task inputs',
    (glob, expectedTarget) => {
      const uncovered = uncoveredReads(fixtureRootWithout(glob));
      expect(uncovered.length).toBeGreaterThan(0);
      expect(uncovered.map((entry) => entry.target).join('\n')).toContain(expectedTarget);
    },
  );

  function fixtureRootReading(testFile) {
    const root = makeTempDir('ok-server-inputs-');
    mkdirSync(join(root, 'packages/server/src'), { recursive: true });
    mkdirSync(join(root, 'docs'), { recursive: true });
    writeFileSync(join(root, 'docs/guide.md'), '');
    writeFileSync(
      join(root, 'packages/server/src', testFile),
      "const guide = join(REPO_ROOT, 'docs', 'guide.md');\n",
    );
    writeFileSync(
      join(root, 'turbo.json'),
      JSON.stringify({ tasks: { [TASK]: { inputs: ['$TURBO_DEFAULT$'] } } }),
    );
    return root;
  }

  test('a read composed through join(<*ROOT*>, ...) is derived, not only a quoted ../ literal', () => {
    expect(uncoveredReads(fixtureRootReading('reads-docs.test.ts'))).toEqual([
      { target: 'docs/guide.md', readers: ['src/reads-docs.test.ts'] },
    ]);
  });

  test('a test with the .uncached.test suffix is outside the sweep, because the uncached tier runs it', () => {
    expect(uncoveredReads(fixtureRootReading('reads-docs.uncached.test.ts'))).toEqual([]);
  });

  const PINNED = {
    '../app/src/editor/pinned.ts':
      'its reader composes the path in a shape the sweep does not recognise',
  };

  function fixtureRootDeclaring(inputs) {
    const root = makeTempDir('ok-server-inputs-');
    writeFileSync(join(root, 'turbo.json'), JSON.stringify({ tasks: { [TASK]: { inputs } } }));
    return root;
  }

  test('a KNOWN_UNSWEPT pin reds when no task input covers it, even though the sweep cannot see its reader', () => {
    expect(missingKnownUnswept(fixtureRootDeclaring(['$TURBO_DEFAULT$']), PINNED)).toEqual([
      '../app/src/editor/pinned.ts',
    ]);
  });

  test('every KNOWN_UNSWEPT glob is genuinely in the blind spot, not just listed', () => {
    expect(
      Object.keys(KNOWN_UNSWEPT).filter(
        (glob) => uncoveredReads(fixtureRootWithout(glob)).length > 0,
      ),
      'each glob listed here IS derivable now - drop it from KNOWN_UNSWEPT rather than pinning it twice',
    ).toEqual([]);
  });

  test('every KNOWN_UNSWEPT entry carries a reason', () => {
    expect(
      Object.entries(KNOWN_UNSWEPT)
        .filter(([, reason]) => !/\S/.test(reason))
        .map(([glob]) => glob),
    ).toEqual([]);
  });

  test('a trailing /** covers the directory itself, not only paths beneath it', () => {
    expect(packageRelativeGlobCovers('../cli/src/**', 'packages/cli/src')).toBe(true);
    expect(packageRelativeGlobCovers('../cli/src/**', 'packages/cli/src/index.ts')).toBe(true);
    expect(packageRelativeGlobCovers('../cli/src/**', 'packages/cli/tsdown.config.ts')).toBe(false);
  });

  test('a single-segment * does not cross a directory boundary', () => {
    expect(packageRelativeGlobCovers('../*/package.json', 'packages/app/package.json')).toBe(true);
    expect(packageRelativeGlobCovers('../*/package.json', 'packages/app/src/package.json')).toBe(
      false,
    );
  });

  test('globalDependencyCovers escapes glob metacharacters before matching', () => {
    expect(globalDependencyCovers('turbo-cache-key.json', 'turbo-cache-key.json')).toBe(true);
    expect(globalDependencyCovers('turbo-cache-key.json', 'turbo-cache-keyXjson')).toBe(false);
    expect(globalDependencyCovers('patches/*.patch', 'patches/a.patch')).toBe(true);
    expect(globalDependencyCovers('patches/*.patch', 'patches/nested/a.patch')).toBe(false);
  });

  test('network-tier reads are outside the cached sweep while ordinary readers stay guarded', () => {
    const root = fixtureRootReading('reads-docs.network.test.ts');
    writeFileSync(
      join(root, 'packages/server/src/reads-docs.test.ts'),
      readFileSync(join(root, 'packages/server/src/reads-docs.network.test.ts'), 'utf-8'),
    );
    expect(uncoveredReads(root)).toEqual([
      { target: 'docs/guide.md', readers: ['src/reads-docs.test.ts'] },
    ]);
  });

  test('globalDependencyCovers honours a trailing globstar like its sibling', () => {
    expect(globalDependencyCovers('generated/**', 'generated')).toBe(true);
    expect(globalDependencyCovers('generated/**', 'generated/a/b.ts')).toBe(true);
    expect(globalDependencyCovers('generated/**', 'generated-other')).toBe(false);
  });

  test('a KNOWN_UNSWEPT pin is satisfied by coverage, not by its exact spelling', () => {
    for (const inputs of [['../app/src/editor/pinned.ts'], ['../app/src/**']]) {
      expect(
        missingKnownUnswept(fixtureRootDeclaring(['$TURBO_DEFAULT$', ...inputs]), PINNED),
      ).toEqual([]);
    }
  });

  test('knownUnsweptWitness trims only a trailing globstar', () => {
    expect(knownUnsweptWitness('../../lint-plugins/**')).toBe('../../lint-plugins');
    expect(knownUnsweptWitness('../../oxlint.config.ts')).toBe('../../oxlint.config.ts');
  });
});

describe('the uncached tier is a root task of its own', () => {
  test('the tier is never cached, and no finite task carries a with sibling', () => {
    const turbo = JSON.parse(readFileSync(join(OK_ROOT, 'turbo.json'), 'utf-8'));
    const refused = [];
    const members = memberDirs(
      OK_ROOT,
      readFileSync(join(OK_ROOT, 'pnpm-workspace.yaml'), 'utf-8'),
      (entry) => refused.push(`unreadable: ${entry}`),
      (pattern) => refused.push(`no member: ${pattern}`),
    );
    expect(
      refused,
      'pnpm-workspace.yaml has entries this derivation cannot read or that name no member, so their turbo configs would leave the scan',
    ).toEqual([]);
    expect(members.map((dir) => relative(OK_ROOT, dir))).toEqual(
      expect.arrayContaining(['packages/server', 'docs']),
    );
    const configs = [['turbo.json', turbo]];
    for (const dir of members) {
      for (const name of ['turbo.json', 'turbo.jsonc']) {
        const read = readJsoncOrError(join(dir, name));
        if (read.code === 'ENOENT') continue;
        expect(read.ok, read.reason).toBe(true);
        configs.push([relative(OK_ROOT, join(dir, name)), read.value]);
      }
    }
    const finiteWith = configs.flatMap(([path, config]) =>
      Object.entries(config.tasks ?? {})
        .filter(
          ([name, task]) =>
            task.with !== undefined && (task.persistent ?? turbo.tasks[name]?.persistent) !== true,
        )
        .map(([name]) => `${path}: ${name}`),
    );
    expect(
      finiteWith,
      'turbo 2.11.3 and later stop a `with` task once its parent exits, so a finite parent cuts its sibling short and the run still passes; name the sibling in the turbo run instead, as every whole-suite run names test:uncached',
    ).toEqual([]);
    expect(turbo.tasks['//#test:uncached']).toMatchObject({ cache: false });
    const pkg = JSON.parse(readFileSync(join(OK_ROOT, 'package.json'), 'utf-8'));
    expect(pkg.scripts['test:uncached']).toBe('vitest run --config vitest.uncached.config.ts');
  });
});
