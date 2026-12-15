import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as yieldToEvents } from 'node:timers/promises';
import { expect, onTestFinished, test } from 'vitest';
import { createContentFilter } from './content-filter.ts';

const SWAP_MS = 2_000;

const SWAPPER = `
const fs = require('node:fs');
const [target, swapMs] = process.argv.slice(1);
const end = Date.now() + Number(swapMs);
let cycles = 0;
while (Date.now() < end) {
  try {
    fs.rmSync(target, { recursive: true, force: true });
    fs.writeFileSync(target, 'plain file\\n');
    fs.rmSync(target, { force: true });
    fs.mkdirSync(target);
    fs.writeFileSync(target + '/inside.md', '# Inside\\n');
    cycles++;
  } catch {}
}
process.stdout.write(String(cycles));
`;

test('a folder another program keeps swapping with a file is judged without an error, such as the EBADF Windows answers mid-swap, and the folder it settles as is admitted', async (ctx) => {
  ctx.skip(
    process.platform !== 'win32',
    "this pins the EBADF that Windows' realpath answers for a folder replaced with a file while it resolves; macOS and Linux answer ENOENT, which other content filter tests pin",
  );
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-path-in-flux-')));
  const folder = join(root, 'sub');
  mkdirSync(folder);
  writeFileSync(join(folder, 'inside.md'), '# Inside\n');
  const filter = createContentFilter({
    projectDir: root,
    contentDir: root,
    includeAssets: false,
    includeGitExcludes: false,
    liveIgnoreFiles: true,
    skipUnreadableIgnoreFiles: true,
    normalizeIgnorePaths: true,
  });

  const swapper = spawn(process.execPath, ['-e', SWAPPER, folder, String(SWAP_MS)], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let cycles = '';
  swapper.stdout.setEncoding('utf8');
  swapper.stdout.on('data', (chunk: string) => {
    cycles += chunk;
  });
  let closed = false;
  const exit = new Promise<number | null>((resolve) => {
    swapper.on('close', (code) => {
      closed = true;
      resolve(code);
    });
  });
  onTestFinished(async () => {
    if (!closed) swapper.kill();
    await exit;
    rmSync(root, { recursive: true, force: true });
  });

  const errors = new Set<string>();
  let judgements = 0;
  while (!closed) {
    for (let index = 0; index < 50; index++) {
      try {
        filter.isDirExcluded('sub');
        filter.isExcluded('sub/inside.md');
        judgements++;
      } catch (error) {
        errors.add(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
      }
    }
    await yieldToEvents();
  }

  const swapperExit = await exit;
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder);
  writeFileSync(join(folder, 'inside.md'), '# Inside\n');
  expect({
    swapper: swapperExit,
    swapped: Number(cycles) > 0,
    judged: judgements > 0,
    errors: [...errors],
    settledFolderExcluded: filter.isDirExcluded('sub'),
    settledPageExcluded: filter.isExcluded('sub/inside.md'),
  }).toEqual({
    swapper: 0,
    swapped: true,
    judged: true,
    errors: [],
    settledFolderExcluded: false,
    settledPageExcluded: false,
  });
});
