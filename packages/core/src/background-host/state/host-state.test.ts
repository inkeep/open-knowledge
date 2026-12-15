import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { z } from 'zod';
import { DESKTOP_PRODUCTS } from '../../constants/product.ts';
import { backgroundHostPaths } from '../paths.ts';
import { readTrusted, writePrivate } from './host-state.ts';

const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

test.skipIf(process.platform === 'win32')(
  'a run file that fails its schema is skipped with a warning naming the failing field',
  () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-host-state-'));
    homes.push(home);
    const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
    const file = join(paths.runDir, 'entry.json');
    writePrivate(paths, file, { pid: 'not-a-number', nested: { count: 1 } });
    const warned: string[] = [];
    const schema = z.object({ pid: z.number(), nested: z.object({ count: z.string() }) });
    expect(readTrusted(paths.home, file, schema, (line) => warned.push(line))).toBeNull();
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain(file);
    expect(warned[0]).toMatch(/\bpid: /);
    expect(warned[0]).toMatch(/\bnested\.count: /);
  },
);
