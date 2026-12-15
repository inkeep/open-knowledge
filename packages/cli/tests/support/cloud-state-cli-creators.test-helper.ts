import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';

const log = { info() {}, warn() {}, error() {}, debug() {} };
const timestamp = '2026-11-11T00:00:00.000Z';

function folderOf(home: string) {
  const folder = join(home, 'project');
  mkdirSync(folder, { mode: 0o700 });
  return folder;
}

export async function runCloudStateCliCreator(name: string, home: string) {
  process.env.LOG_LEVEL = 'silent';
  process.env.OPENKNOWLEDGE_LOG_LEVEL = 'silent';
  const root = join(home, '.openknowledge-cloud');
  assert.equal(existsSync(root), false);
  switch (name) {
    case 'default bug report bundle': {
      const producer = await import('../../src/commands/bug-report-bundle.ts');
      const outputPath = producer.defaultBugReportZipPath(new Date(timestamp));
      await producer.collectStandardBundle({
        redact: true,
        outputPath,
        userLogsDir: join(root, 'logs'),
        shipItLogFiles: [],
        bugReportLedgerFiles: [],
        desktop: null,
        language: null,
        logger: log,
      });
      assert.equal(existsSync(outputPath), true);
      break;
    }
    case 'process diagnostics': {
      const folder = folderOf(home);
      const { brainLockDir } = await import('../../../core/src/named-brain-lock-dir.ts');
      const locks = await import('../../../server/src/process-lock.ts');
      const { inspectLock } = await import('../../src/commands/lock-state.ts');
      const { runDiagnose } = await import('../../src/commands/diagnose.ts');
      process.env.OPENKNOWLEDGE_CHANNEL = 'stable';
      let lock: ReturnType<typeof locks.acquireProcessLock>;
      let lockDir: string;
      try {
        lockDir = brainLockDir(folder, 'folder');
        lock = locks.acquireProcessLock({
          lockName: 'server',
          lockDir,
          metadata: { port: 1, worktreeRoot: folder, host: 'cli' },
        });
      } finally {
        process.env.OPENKNOWLEDGE_CHANNEL = 'cloud';
      }
      try {
        assert.equal(existsSync(root), false);
        await runDiagnose(
          { pid: process.pid, noInspector: true },
          {
            discover: async () => [lockDir],
            inspect: (dir) => inspectLock(dir, 'server', { isAlive: () => true }),
            isAlive: () => true,
            resolveCommand: () => 'owned process',
            resolveUsage: () => null,
            collectLsofFn: () => null,
            sendSignal() {
              throw new Error('No signal is allowed');
            },
            log() {},
          },
        );
      } finally {
        lock.release();
      }
      break;
    }
    case 'bundle diagnostics': {
      const { runDiagnoseBundle } = await import('../../src/commands/diagnose.ts');
      const folder = folderOf(home);
      const result = await runDiagnoseBundle(
        { contentDir: folder, brainDir: folder, yes: true, redact: true },
        { log() {}, now: () => new Date(timestamp), collectDeps: { readDesktopEnv: () => null } },
      );
      assert.equal(result.declined, false);
      assert.equal(existsSync(result.outputPath as string), true);
      break;
    }
    case 'full report bundle output': {
      const producer = await import('../../src/report-bundle.ts');
      const { defaultBugReportZipPath } = await import('../../src/commands/bug-report-bundle.ts');
      const outputPath = defaultBugReportZipPath(new Date(timestamp));
      const result = await producer.collectReportBundle({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        level: 'full',
        projectDir: folderOf(home),
        redact: true,
        outputPath,
        userLogsDir: join(root, 'logs'),
        cachesDir: join(home, 'caches'),
        diagnosticReportsDir: join(home, 'diagnostic-reports'),
        bugReportsDir: join(root, 'bug-reports'),
        readDesktopEnv: () => null,
        readLanguage: () => ({
          preference: 'en',
          locale: 'en',
          source: 'explicit',
          systemLanguages: [],
        }),
        logger: log,
      });
      assert.equal(existsSync(result.zipPath), true);
      break;
    }
    case 'MCP file autostart lock directory': {
      const { resolveMcpHttpUrl } = await import('../../src/mcp/shared/server-url.ts');
      const { getLocalDir } = await import('../../../server/src/config/paths.ts');
      const folder = folderOf(home);
      let attempted = false;
      await assert.rejects(
        resolveMcpHttpUrl({
          projectDir: folder,
          lockDir: getLocalDir(folder),
          spawn: () => {
            attempted = true;
            throw Object.assign(new Error('No server executable'), { code: 'ENOENT' });
          },
        }),
        /spawn failed/,
      );
      assert.equal(attempted, true);
      break;
    }
    default:
      throw new Error(`Unknown Cloud state creator: ${name}`);
  }
}
