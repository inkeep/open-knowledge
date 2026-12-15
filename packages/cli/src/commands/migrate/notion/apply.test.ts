import {
  chmodSync,
  lstatSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterAll, expect, test, vi } from 'vitest';
import { createTempDirFactory } from '../../../../../../test-support/temp-dir.test-helper.ts';
import { makeTree } from './mktree.test-helper.ts';
import { applyPlan, buildPlan } from './plan.ts';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, writeFileSync: vi.fn(fs.writeFileSync), unlinkSync: vi.fn(fs.unlinkSync) };
});

const tempDir = createTempDirFactory(afterAll);

test('removes a partial file after a write runs out of space', async () => {
  const root = makeTree(tempDir('ok-write-'), { 'Tasks_all.csv': 'Name\nOne\n' });
  const plan = buildPlan(root);
  const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
  vi.mocked(writeFileSync).mockImplementationOnce((file) => {
    fs.writeFileSync(file, '#');
    throw new Error('disk full');
  });
  expect(() => applyPlan(plan)).toThrow('disk full');
  expect(readdirSync(root)).toEqual(['Tasks_all.csv']);
  applyPlan(buildPlan(root));
  expect(readdirSync(root).sort()).toEqual(['Tasks.md', 'Tasks_all.csv']);
});

test('reports failed undo steps alongside the original error and attempts the rest', () => {
  const root = makeTree(tempDir('ok-undo-'), {
    'First_all.csv': 'Name\nOne\n',
    'Second_all.csv': 'Name\nTwo\n',
  });
  const plan = buildPlan(root, { removeCsv: true });
  vi.mocked(unlinkSync)
    .mockImplementationOnce(() => {
      throw new Error('cannot delete CSV');
    })
    .mockImplementationOnce(() => {
      throw new Error('cannot undo page');
    });
  expect(() => applyPlan(plan)).toThrow(/cannot delete CSV[\s\S]*cannot undo page/);
  expect(readdirSync(root).filter((name) => name.endsWith('.md'))).toHaveLength(1);
  expect(readdirSync(root).filter((name) => name.endsWith('.csv'))).toHaveLength(2);
});

test.skipIf(process.platform === 'win32')(
  'restores a private source after a later deletion fails',
  async () => {
    const page = 'Page 11111111111111111111111111111111.md';
    const original = '# Page\n\n[Tasks](Tasks_all.csv)';
    const root = makeTree(tempDir('ok-restore-'), {
      [page]: original,
      'Tasks_all.csv': 'Name\nOne\n',
    });
    chmodSync(join(root, page), 0o600);
    const plan = buildPlan(root, { removeCsv: true, stripIds: true });
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
    vi.mocked(unlinkSync)
      .mockImplementationOnce(fs.unlinkSync)
      .mockImplementationOnce(() => {
        throw new Error('cannot delete CSV');
      });
    expect(() => applyPlan(plan)).toThrow('cannot delete CSV');
    expect(readFileSync(join(root, page), 'utf8')).toBe(original);
    expect(lstatSync(join(root, page)).mode & 0o777).toBe(0o600);
    expect(readdirSync(root).sort()).toEqual([page, 'Tasks_all.csv']);
  },
);
