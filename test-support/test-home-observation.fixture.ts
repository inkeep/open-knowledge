import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { relative } from 'node:path';
import { promisify } from 'node:util';
import { expect, inject, test } from 'vitest';

declare module 'vitest' {
  interface ProvidedContext {
    fixtureLaunchingHome: string;
  }
}

const execute = promisify(execFile);

function expectOwnedHome(home: string): void {
  expect.soft(home).not.toBe(inject('fixtureLaunchingHome'));
  const location = relative(realpathSync(tmpdir()), realpathSync(home));
  expect.soft(location).not.toBe('');
  expect.soft(location).not.toMatch(/^\.\.(?:[/\\]|$)/);
}

test('worker and native children use owned app homes', async ({ signal }) => {
  expectOwnedHome(homedir());
  expectOwnedHome(userInfo().homedir);
  const { stdout } = await execute(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      "import { homedir, userInfo } from 'node:os'; process.stdout.write(JSON.stringify({ home: homedir(), accountHome: userInfo().homedir }));",
    ],
    { env: { ...process.env }, encoding: 'utf8', signal },
  );
  const child: unknown = JSON.parse(stdout);
  expect.soft(child).toEqual({ home: homedir(), accountHome: userInfo().homedir });
});
