import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, onTestFinished, test } from 'vitest';
import { CLOUD_WEB_UI_FILES } from '../oxlint.config.ts';

interface OxlintDiagnostic {
  readonly code?: string;
  readonly filename: string;
  readonly message: string;
  readonly help?: string | null;
}

interface OxlintReport {
  readonly number_of_files: number;
  readonly diagnostics: readonly OxlintDiagnostic[];
}

const ROOT = fileURLToPath(new URL('..', import.meta.url));

const DESIGN_DOC = 'packages/app/DESIGN.md';

const REPO_LINT_INPUTS = [
  'oxlint.config.ts',
  'tsconfig.json',
  'PRECEDENTS.md',
  'lint-plugins',
  'test-support/test-only-source-file.mjs',
  'packages/app/components.json',
  'packages/app/tsconfig.json',
  'packages/app/index.html',
  'packages/app/uninstall.html',
  'packages/app/src/globals.css',
  'packages/app/src/cmd-f.css',
  'packages/app/src/color-themes.generated.css',
];

const LINKED_INPUTS = ['node_modules', 'packages/app/node_modules'];

const PROBE = `export function ShadcnScopeProbe() {
  return (
    <div>
      <p className="p-[13px]" />
      <p style={{ padding: 4 }} />
      <p className="text-slate-700" />
      <p className="flex-cols" />
    </div>
  );
}
`;

const CLOUD_PROBES = CLOUD_WEB_UI_FILES.map(
  (glob) => `${glob.slice(0, -'/**'.length)}/shadcn-scope-probe.tsx`,
);
const OUTSIDE_PROBE = 'packages/app/src/components/shadcn-scope-probe.tsx';

function lintProbes(files: readonly string[]): OxlintDiagnostic[] {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-shadcn-scope-')));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const noCommentsInputs = readdirSync(ROOT).filter((name) => name.startsWith('no-comments.'));
  for (const input of [...REPO_LINT_INPUTS, ...noCommentsInputs]) {
    mkdirSync(dirname(join(root, input)), { recursive: true });
    cpSync(join(ROOT, input), join(root, input), { recursive: true });
  }
  for (const input of LINKED_INPUTS) {
    mkdirSync(dirname(join(root, input)), { recursive: true });
    symlinkSync(join(ROOT, input), join(root, input), 'dir');
  }
  for (const file of files) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), PROBE);
  }
  const result = spawnSync(
    join(ROOT, 'node_modules/.bin/oxlint'),
    ['-f', 'json', '--max-warnings', '0', ...files],
    { cwd: root, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 },
  );
  expect(result.error).toBeUndefined();
  const report: OxlintReport = JSON.parse(result.stdout);
  expect(report.number_of_files).toBe(files.length);
  return report.diagnostics.filter((diagnostic) => diagnostic.code?.startsWith('shadcn('));
}

function productionUiFiles(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return productionUiFiles(rel);
    if (!entry.name.endsWith('.tsx')) return [];
    if (/\.(test|test-helper)\./.test(entry.name)) return [];
    return [rel];
  });
}

describe('shadcn lint scope', () => {
  test('every cloud web UI folder gets both rule blocks, the cloud-only rules stay inside them, and every finding names the design doc', () => {
    const fires = lintProbes([...CLOUD_PROBES, OUTSIDE_PROBE]);

    const expected = [
      ...CLOUD_PROBES.flatMap((file) => [
        `${file} shadcn(no-arbitrary-values)`,
        `${file} shadcn(no-inline-styles)`,
        `${file} shadcn(no-raw-colors)`,
        `${file} shadcn(no-unknown-classes)`,
      ]),
      `${OUTSIDE_PROBE} shadcn(no-raw-colors)`,
      `${OUTSIDE_PROBE} shadcn(no-unknown-classes)`,
    ].sort();
    expect(fires.map((fire) => `${fire.filename} ${fire.code}`).sort()).toEqual(expected);
    for (const fire of fires) {
      expect(`${fire.message} ${fire.help ?? ''}`, `${fire.filename} ${fire.code}`).toContain(
        DESIGN_DOC,
      );
    }
  });

  test('every cloud web UI glob names a folder that holds production UI files', () => {
    expect(CLOUD_WEB_UI_FILES.length).toBeGreaterThan(0);
    for (const glob of CLOUD_WEB_UI_FILES) {
      expect(glob, glob).toMatch(/^packages\/app\/src\/[^*]+\/\*\*$/);
      const dir = glob.slice(0, -'/**'.length);
      expect(existsSync(join(ROOT, dir)), dir).toBe(true);
      expect(productionUiFiles(dir).length, dir).toBeGreaterThan(0);
    }
  });
});
