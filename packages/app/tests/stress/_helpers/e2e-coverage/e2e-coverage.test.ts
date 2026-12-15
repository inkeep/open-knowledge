import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Browser, TestInfo } from '@playwright/test';
import { describe, expect, test, vi } from 'vitest';
import type { WorkerServer } from '../fixtures.ts';
import {
  browserCoverageFiles,
  COVERAGE_RECORD_SCHEMA,
  coverageRecordLine,
  recordingCoverage,
  specPath,
} from './e2e-coverage.ts';

const OK_ROOT = '/work/My Repo/public/openknowledge';
const APP_DIR = `${OK_ROOT}/packages/app`;
const ran = (url: string, count = 1) => ({
  url,
  functions: [
    { functionName: '', ranges: [{ startOffset: 0, endOffset: 100, count: 1 }] },
    { functionName: 'f', ranges: [{ startOffset: 10, endOffset: 20, count }] },
  ],
});

describe('browser coverage to recorded files', () => {
  test('scripts whose functions ran map to their source files, once each, sorted', () => {
    expect(
      browserCoverageFiles(
        [
          ran('http://127.0.0.1:4100/src/main.tsx?t=1'),
          ran('http://127.0.0.1:4100/src/main.tsx?t=2'),
          ran(
            'http://127.0.0.1:4100/@fs/work/My%20Repo/public/openknowledge/packages/core/src/index.ts',
          ),
          ran('http://127.0.0.1:4100/src/editor/Idle.tsx', 0),
          ran('http://127.0.0.1:4100/node_modules/.vite/deps/react.js'),
          ran('http://127.0.0.1:4100/@fs/tmp/ok-w0-vite/deps/yjs.js'),
        ],
        APP_DIR,
        OK_ROOT,
      ),
    ).toEqual(['packages/app/src/main.tsx', 'packages/core/src/index.ts']);
  });
});

describe('coverage records', () => {
  test('a spec is named by its path under the Open Knowledge root', () => {
    expect(specPath(`${APP_DIR}/tests/stress/docs-open.e2e.ts`, OK_ROOT)).toBe(
      'packages/app/tests/stress/docs-open.e2e.ts',
    );
  });

  test('a record is one JSON line', () => {
    const line = coverageRecordLine({
      schema: COVERAGE_RECORD_SCHEMA,
      spec: 'packages/app/tests/stress/docs-open.e2e.ts',
      title: 'opens > a doc',
      retry: 0,
      status: 'passed',
      browser: ['packages/app/src/main.tsx'],
      server: null,
    });
    expect(line.endsWith('\n')).toBe(true);
    expect(line.indexOf('\n')).toBe(line.length - 1);
    expect(JSON.parse(line)).toMatchObject({ schema: 'ok-e2e-coverage-record/1', server: null });
  });
});

describe('coverage recording errors', () => {
  test.each(['mkdir', 'append'])(
    'preserves the body outcome when %s cannot write',
    async (operation) => {
      const root = mkdtempSync(join(tmpdir(), 'e2e-coverage-write-'));
      const path = join(root, 'coverage');
      try {
        if (operation === 'mkdir') {
          writeFileSync(path, 'occupied by a file');
        } else {
          mkdirSync(join(path, `coverage-${process.pid}.jsonl`), { recursive: true });
        }
        vi.stubEnv('OK_E2E_COVERAGE_DIR', path);
        const inputs = {
          browser: { newContext: vi.fn() } as Browser,
          workerServer: { baseURL: 'unavailable' } as WorkerServer,
        };
        const testInfo = {
          file: fileURLToPath(import.meta.url),
          titlePath: ['chromium', 'recorder test'],
          retry: 0,
          status: 'passed',
        } as TestInfo;
        const passingBody = vi.fn(async () => {});
        await expect(recordingCoverage(inputs, passingBody, testInfo)).resolves.toBeUndefined();
        expect(passingBody).toHaveBeenCalledTimes(1);
        const bodyFailure = new Error('original body failure');
        await expect(
          recordingCoverage(
            inputs,
            async () => {
              throw bodyFailure;
            },
            testInfo,
          ),
        ).rejects.toBe(bodyFailure);
      } finally {
        vi.unstubAllEnvs();
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
