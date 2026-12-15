import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { EXPECTATIONS_URL } from './no-per-backend-branch.reads';

const EXPECTATIONS_DIR = fileURLToPath(EXPECTATIONS_URL);

const FORBIDDEN: ReadonlyArray<{ readonly label: string; readonly pattern: RegExp }> = [
  { label: 'skipIf', pattern: /\.skipIf\s*\(/ },
  { label: 'describe/it/test .skip', pattern: /\b(?:describe|it|test)\.skip\b/ },
  { label: 'instanceof (provider-class comparison)', pattern: /\binstanceof\b/ },
  { label: 'constructor.name', pattern: /\.constructor\.name\b/ },
  {
    label: "backend-label comparison ('local'/'cloud')",
    pattern: /[=!]==\s*['"](?:local|cloud)['"]|['"](?:local|cloud)['"]\s*===/,
  },
];

function findPerBackendBranches(source: string): string[] {
  return FORBIDDEN.filter((entry) => entry.pattern.test(source)).map((entry) => entry.label);
}

describe('conformance expectations branch on declared capability, never on the backend', () => {
  const files = readdirSync(EXPECTATIONS_DIR).filter(
    (name) => name.endsWith('.ts') && name !== 'index.ts',
  );

  it('scans a non-empty set of expectation files', () => {
    expect(files.length).toBeGreaterThan(0);
  });

  for (const file of files) {
    it(`${file} contains no per-backend branch`, () => {
      const source = readFileSync(`${EXPECTATIONS_DIR}/${file}`, 'utf8');
      expect(findPerBackendBranches(source)).toEqual([]);
    });
  }

  it('the detector flags a planted per-backend branch (guard the guard)', () => {
    const planted = [
      "if (ctx.profile.historyCapability === 'cloud') return;",
      "it.skip('branches on the backend', () => {});",
      'if (store instanceof SqliteHistoryStore) doThing();',
    ].join('\n');
    expect(findPerBackendBranches(planted).sort()).toEqual(
      [
        "backend-label comparison ('local'/'cloud')",
        'describe/it/test .skip',
        'instanceof (provider-class comparison)',
      ].sort(),
    );
  });
});
