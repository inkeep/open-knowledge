import { spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import {
  lintOkRulesFixture,
  readEnabledRuleIds,
  readRegisteredRuleNames,
  readRuleScope,
} from '../../../test-support/read-ok-rules-config.test-helper.ts';

import { okVitestBase } from '../../../test-support/vitest.base.ts';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const RULE = 'require-lazy-with-preload';
const FIXTURE = `lint-plugins/ok-rules/__fixtures__/${RULE}.fixture.tsx`;

describe(RULE, () => {
  test('rejects raw React lazy bindings and leaves the wrapper and unrelated lazy APIs alone', () => {
    const found = lintOkRulesFixture(FIXTURE).filter(
      (diagnostic) => diagnostic.code === `ok(${RULE})`,
    );
    expect(found.map((diagnostic) => diagnostic.position)).toEqual([
      '1:10',
      '2:10',
      '12:1',
      '13:1',
      '14:1',
      '15:9',
      '17:15',
      '19:10',
    ]);
    for (const diagnostic of found) {
      expect(diagnostic.message).toContain('Use lazyWithPreload');
      const url = new URL(diagnostic.message.split('See ')[1]);
      expect(url.href).toBe(
        `https://github.com/inkeep/open-knowledge/blob/main/lint-plugins/ok-rules/README.md#${RULE}`,
      );
    }
  });

  test('is registered at error severity in the production configuration', async () => {
    expect(await readRegisteredRuleNames(ROOT)).toContain(RULE);
    expect(await readEnabledRuleIds(ROOT)).toContain(`ok/${RULE}`);
  });

  test('covers app source and exempts only the wrapper', () => {
    expect(readRuleScope(ROOT, RULE).sort()).toEqual(
      [
        'packages/app/src/**/*.ts',
        'packages/app/src/**/*.tsx',
        'packages/app/src/**/*.mts',
        'packages/app/src/**/*.cts',
        'packages/app/src/**/*.js',
        'packages/app/src/**/*.jsx',
        'packages/app/src/**/*.mjs',
        'packages/app/src/**/*.cjs',
        '!packages/app/src/lib/lazy-with-preload.ts',
        FIXTURE,
      ].sort(),
    );
  });
});

test('the production lint invocation rejects an app factory and accepts the wrapper and other packages', () => {
  const deadline = performance.now() + okVitestBase.test.testTimeout;
  const root = mkdtempSync(join(tmpdir(), 'ok-lazy-lint-'));
  const app = 'packages/app/src/nested-added-later/component.tsx';
  const wrapper = 'packages/app/src/lib/lazy-with-preload.ts';
  const outside = 'packages/server/src/component.tsx';
  const raw =
    "import { lazy } from 'react';\nexport const Component = lazy(async () => ({ default: () => null }));\n";
  try {
    for (const path of [
      'oxlint.config.ts',
      'tsconfig.json',
      'no-comments.config.jsonc',
      'lint-plugins',
      'test-support/test-only-source-file.mjs',
    ]) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      cpSync(join(ROOT, path), join(root, path), { recursive: true });
    }
    symlinkSync(join(ROOT, 'node_modules'), join(root, 'node_modules'), 'dir');
    for (const path of [app, wrapper, outside]) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), raw);
    }
    function lint(files) {
      const remaining = Math.floor(deadline - performance.now());
      expect(remaining).toBeGreaterThan(0);
      const result = spawnSync(
        join(ROOT, 'node_modules/.bin/oxlint'),
        ['--format=json', '--max-warnings=0', ...files],
        {
          cwd: root,
          encoding: 'utf8',
          windowsHide: true,
          maxBuffer: 64 * 1024 * 1024,
          timeout: remaining,
        },
      );
      expect(result.error).toBeUndefined();
      expect(typeof result.status).toBe('number');
      const report = JSON.parse(result.stdout);
      expect(report.number_of_files).toBe(files.length);
      return { result, report };
    }
    const positive = lint([app, wrapper, outside]);
    expect(positive.result.status).toBe(1);
    expect(positive.report.diagnostics.map(({ code, filename }) => ({ code, filename }))).toEqual([
      { code: `ok(${RULE})`, filename: app },
    ]);
    cpSync(join(ROOT, wrapper), join(root, wrapper));
    writeFileSync(
      join(root, app),
      "import { lazyWithPreload } from '@/lib/lazy-with-preload';\nexport const Component = lazyWithPreload(async () => ({ default: () => null }));\n",
    );
    const negative = lint([app, wrapper, outside]);
    expect(negative.result.status).toBe(0);
    expect(negative.report.diagnostics).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the diagnostic documentation has its own nonempty section and implementation links', () => {
  const markdown = readFileSync(join(ROOT, 'lint-plugins/ok-rules/README.md'), 'utf8');
  const section = markdown.split(`### \`${RULE}\`\n`)[1]?.split('\n##')[0];
  expect(section?.trim().length).toBeGreaterThan(0);
  expect(section).toContain(`rules/${RULE}.mjs`);
  expect(section).toContain(`tests/${RULE}.uncached.test.mjs`);
});
