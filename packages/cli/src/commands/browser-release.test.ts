import { execFile } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, onTestFinished, test } from 'vitest';

const LAUNCHER = fileURLToPath(new URL('./browser.ts', import.meta.url));

test.skipIf(process.platform === 'win32')(
  'a process that releases its sign-in launch exits while the browser opener is still running',
  { timeout: 60_000 },
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'ok-cloud-opener-'));
    const bin = join(root, 'bin');
    const opened = join(root, 'opened');
    const stop = join(root, 'stop');
    onTestFinished(() => {
      writeFileSync(stop, '');
      rmSync(root, { recursive: true, force: true });
    });
    mkdirSync(bin);
    const opener = `#!/bin/sh\nprintf '%s' "$1" > '${opened}'\nwhile [ ! -e '${stop}' ]; do sleep 0.1; done\n`;
    for (const name of ['open', 'xdg-open']) {
      writeFileSync(join(bin, name), opener);
      chmodSync(join(bin, name), 0o755);
    }
    const url = 'https://cloud.example/authorize?client_id=cli&state=abc';
    const script = `
      import { existsSync } from 'node:fs';
      import { launchCloudLoginUrl } from ${JSON.stringify(LAUNCHER)};
      const release = launchCloudLoginUrl(${JSON.stringify(url)}, () => {});
      const poll = setInterval(() => {
        if (!existsSync(${JSON.stringify(opened)})) return;
        clearInterval(poll);
        release();
      }, 20);
    `;

    await promisify(execFile)(
      process.execPath,
      ['--import', 'tsx', '--conditions=development', '--input-type=module', '-e', script],
      {
        env: { ...process.env, PATH: [bin, process.env.PATH].join(delimiter) },
        timeout: 45_000,
      },
    );

    expect(readFileSync(opened, 'utf8')).toBe(url);
  },
);
