import type { SpawnOptions, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { basename, delimiter, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DESKTOP_PRODUCTS, shellSingleQuote } from '@inkeep/openknowledge-core';
import { exportReleaseVersion } from '@inkeep/openknowledge-core/brain-discovery';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { aroundAll, describe, expect, type TestContext, test, vi } from 'vitest';
import { z } from 'zod';
import { spawnUnderOwnerLifeline } from '../../../../test-support/owner-lifeline.ts';
import { withTempDir } from '../../../../test-support/temp-dir.test-helper.ts';
import { runSingleFileOpen } from '../../../cli/src/commands/single-file-open.ts';
import { openTarget } from '../../../cli/src/utils/open-target.ts';

const desktopVersion = '0.89.21-cloud.105';
const otherCliVersion = '0.89.21-cloud.100';
const foreignVersion = '7.7.7';
const desktopStartModule = fileURLToPath(
  new URL('../../src/main/release-at-start.ts', import.meta.url),
);
const desktopReport = z.object({
  argv: z.array(z.string()),
  cwd: z.string(),
  inherited: z.string().nullable(),
  version: z.string().nullable(),
});

function packagedMainStandIn(resources: string): string {
  return [
    "import { renameSync, writeFileSync } from 'node:fs';",
    'const inherited = process.env.OK_RELEASE_VERSION ?? null;',
    `process.resourcesPath = ${JSON.stringify(resources)};`,
    `const { exportOwnReleaseAtStart } = await import(${JSON.stringify(pathToFileURL(desktopStartModule).href)});`,
    'exportOwnReleaseAtStart();',
    'const reportPath = process.env.OK_TEST_DESKTOP_REPORT;',
    'const report = { argv: process.argv.slice(1), cwd: process.cwd(), inherited, version: process.env.OK_RELEASE_VERSION ?? null };',
    "const partialPath = reportPath + '.partial';",
    'writeFileSync(partialPath, JSON.stringify(report));',
    'renameSync(partialPath, reportPath);',
  ].join('\n');
}

function writeRelease(dir: string, version: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'release.json'), JSON.stringify({ version }));
}

function readReport(path: string) {
  return desktopReport.parse(JSON.parse(readFileSync(path, 'utf8')));
}

function launchOwnedByTest(
  command: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
  { signal, onTestFinished }: Pick<TestContext, 'signal' | 'onTestFinished'>,
) {
  const { child, commandResult } = spawnUnderOwnerLifeline(command, args, options);
  const closed = once(child, 'close');
  const stop = () => child.stdin?.destroy();
  signal.addEventListener('abort', stop, { once: true });
  onTestFinished(async () => {
    signal.removeEventListener('abort', stop);
    stop();
    await closed;
  });
  let stderr = '';
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  return {
    child,
    finished: async () => {
      await closed;
      return { result: await commandResult, stderr };
    },
  };
}

describe.skipIf(process.platform === 'win32')(
  "the desktop's startup release lookup, with no inherited release, takes the release in its own resources",
  () => {
    let fixture: { root: string; resources: string; desktop: string; otherCliEntry: string };

    aroundAll(async (runSuite) => {
      await withTempDir('ok-desktop-release-at-start-', async (dir) => {
        const root = realpathSync(dir);
        const resources = join(root, 'desktop', 'resources');
        writeRelease(join(resources, 'cli'), desktopVersion);
        const otherCli = join(root, 'cli-other-install');
        writeRelease(otherCli, otherCliVersion);
        const desktop = join(root, 'desktop', 'open-knowledge-cloud');
        writeFileSync(
          desktop,
          `#!/bin/sh\nexec ${shellSingleQuote(process.execPath)} --conditions=development --input-type=module -e ${shellSingleQuote(packagedMainStandIn(resources))} "$@"\n`,
        );
        chmodSync(desktop, 0o755);
        fixture = {
          root,
          resources,
          desktop,
          otherCliEntry: join(otherCli, 'dist', 'cli.mjs'),
        };
        await runSuite();
      });
    });

    function caseDir(prefix: string): string {
      return mkdtempSync(join(fixture.root, prefix));
    }

    function stampCli(entry: string, { onTestFinished }: Pick<TestContext, 'onTestFinished'>) {
      onTestFinished(() => vi.unstubAllEnvs());
      vi.stubEnv('OK_RELEASE_VERSION', undefined);
      vi.stubEnv('OK_LOCAL_DEV_PROFILE', undefined);
      exportReleaseVersion(process.env, entry);
    }

    test.for([
      {
        cli: 'a CLI of another install',
        entry: () => fixture.otherCliEntry,
        cliVersion: otherCliVersion,
      },
      {
        cli: "the desktop app's bundled CLI",
        entry: () => join(fixture.resources, 'cli', 'dist', 'cli.mjs'),
        cliVersion: desktopVersion,
      },
    ])(
      'when $cli opens a file on Linux from a folder holding a release.json',
      async ({ entry, cliVersion }, context) => {
        const work = caseDir('work-');
        writeRelease(work, foreignVersion);
        const file = join(work, 'notes', 'intro.md');
        mkdirSync(dirname(file));
        writeFileSync(file, '# Intro\n');
        const reportPath = join(caseDir('report-'), 'desktop.json');
        stampCli(entry(), context);
        expect(process.env.OK_RELEASE_VERSION).toBe(cliVersion);
        vi.stubEnv('OK_TEST_DESKTOP_REPORT', reportPath);

        const launched: ReturnType<typeof launchOwnedByTest>[] = [];
        const spawnInWork = ((command: string, args: readonly string[], options: SpawnOptions) => {
          const launch = launchOwnedByTest(
            command,
            args,
            { cwd: work, env: options.env ?? process.env },
            context,
          );
          launched.push(launch);
          return launch.child;
        }) as typeof spawn;
        const messages: string[] = [];
        const scheme = DESKTOP_PRODUCTS.cloud.protocolScheme;
        const code = await runSingleFileOpen(file, {
          prepare: (path) => ({
            mode: 'ephemeral',
            canonicalFilePath: path,
            contentDir: dirname(path),
            singleDocRelPath: basename(path),
            documentPath: 'intro.md',
            path: storedDocumentPath('intro.md'),
          }),
          judgeBrainFile: () => Promise.reject(new Error('the file is in no brain')),
          detectDesktopApp: () => ({
            bundlePath: fixture.desktop,
            protocolScheme: scheme,
            brainField: 'brain',
          }),
          openTarget: (target, options) =>
            openTarget(target, { ...options, platform: 'linux', spawn: spawnInWork }),
          runBrainOpen: () => Promise.reject(new Error('the file is in no brain')),
          runBrowserOpen: () => Promise.reject(new Error('a desktop app was found')),
          log: (message) => messages.push(message),
          error: (message) => messages.push(message),
        });
        expect(code, messages.join('\n')).toBe(0);
        expect(launched).toHaveLength(1);
        const [desktopLaunch] = launched as [ReturnType<typeof launchOwnedByTest>];
        const { result, stderr } = await desktopLaunch.finished();
        expect(result, stderr).toEqual({ code: 0, signal: null });

        const report = readReport(reportPath);
        expect(report.argv).toEqual([`${scheme}://open?file=${encodeURIComponent(file)}`]);
        expect(report.cwd).toBe(work);
        expect(report.inherited).toBeNull();
        expect(report.version).toBe(desktopVersion);
      },
    );

    test.for([
      { argument: 'a file', target: (project: string) => join(project, 'notes', 'intro.md') },
      { argument: 'a folder', target: (project: string) => join(project, 'notes', 'drafts') },
    ])(
      'when it starts with $argument inside a folder holding a release.json',
      async ({ target }, context) => {
        const project = caseDir('project-');
        writeRelease(project, foreignVersion);
        const argument = target(project);
        mkdirSync(join(project, 'notes', 'drafts'), { recursive: true });
        writeFileSync(join(project, 'notes', 'intro.md'), '# Intro\n');
        const elsewhere = caseDir('elsewhere-');
        const reportPath = join(caseDir('report-'), 'desktop.json');
        const desktopLaunch = launchOwnedByTest(
          fixture.desktop,
          [argument],
          {
            cwd: elsewhere,
            env: {
              HOME: elsewhere,
              PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter),
              OK_TEST_DESKTOP_REPORT: reportPath,
            },
          },
          context,
        );
        const { result, stderr } = await desktopLaunch.finished();
        expect(result, stderr).toEqual({ code: 0, signal: null });

        const report = readReport(reportPath);
        expect(report.argv).toEqual([argument]);
        expect(report.cwd).toBe(elsewhere);
        expect(report.inherited).toBeNull();
        expect(report.version).toBe(desktopVersion);
      },
    );
  },
);
