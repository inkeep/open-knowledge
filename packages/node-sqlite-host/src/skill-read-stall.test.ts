import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { expect, test, vi } from 'vitest';
import { scanGlobalInPlaceSkillsAsync } from '../../server/src/in-place-skills.ts';
import { makeFolderHostSandbox } from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';

const SLOW_READ_MS = 3_000;

const fixture = vi.hoisted(() => ({
  slowFile: undefined as string | undefined,
  slowReads: 0,
}));

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
    if (fixture.slowFile !== undefined && String(args[0]) === fixture.slowFile) {
      fixture.slowReads += 1;
      const until = performance.now() + SLOW_READ_MS;
      while (performance.now() < until) {}
    }
    return fs.readFileSync(...args);
  }) as typeof fs.readFileSync;
  return { ...fs, default: { ...fs, readFileSync }, readFileSync };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const fsp = await importOriginal<typeof import('node:fs/promises')>();
  const readFile = (async (...args: Parameters<typeof fsp.readFile>) => {
    if (fixture.slowFile !== undefined && String(args[0]) === fixture.slowFile) {
      fixture.slowReads += 1;
      await sleep(SLOW_READ_MS);
    }
    return fsp.readFile(...args);
  }) as typeof fsp.readFile;
  return { ...fsp, default: { ...fsp, readFile }, readFile };
});

test('a slow-to-read global skill bundle stalls neither the folder host start nor a skills request made while it is read', async () => {
  const sandbox = await makeFolderHostSandbox({ 'a.md': '# a\n' }, 'ok-skill-read-stall-');
  const skillDir = join(sandbox.home, '.codex', 'skills', 'heavy-skill');
  await mkdir(join(skillDir, 'assets'), { recursive: true });
  await writeFile(
    join(skillDir, 'SKILL.md'),
    '---\nname: heavy-skill\ndescription: A skill with a large bundle.\n---\n# Heavy\n',
  );
  const slowFile = join(skillDir, 'assets', 'model.bin');
  await writeFile(slowFile, Buffer.from([0, 1, 2, 3]));
  await mkdir(join(skillDir, 'node_modules', 'dep'), { recursive: true });
  await writeFile(join(skillDir, 'node_modules', 'dep', 'index.js'), 'export {};\n');
  fixture.slowFile = slowFile;
  fixture.slowReads = 0;

  let worstStallMs = 0;
  let lastTick = performance.now();
  const heartbeat = setInterval(() => {
    const now = performance.now();
    worstStallMs = Math.max(worstStallMs, now - lastTick);
    lastTick = now;
  }, 10);

  let host: LocalFolderHost | undefined;
  try {
    host = await sandbox.start();
    const skills = await fetch(`${host.url}/v1/brains/local/skills`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(skills.status).toBe(200);
    await scanGlobalInPlaceSkillsAsync(sandbox.home);
  } finally {
    clearInterval(heartbeat);
    fixture.slowFile = undefined;
    await sandbox.close();
  }

  expect(fixture.slowReads).toBe(1);
  expect(worstStallMs).toBeLessThan(SLOW_READ_MS / 2);
});
