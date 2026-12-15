import { execFile } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, inject, test } from 'vitest';

const execute = promisify(execFile);

test('scenario HOME overrides preserve the account-home namespace', async ({ signal }) => {
  const accountHome = userInfo().homedir;
  const scenarioHome = join(inject('fixtureLaunchingHome'), 'scenario home');
  mkdirSync(scenarioHome);
  const { stdout } = await execute(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      "import { homedir, userInfo } from 'node:os'; const buffered = userInfo({ encoding: 'buffer' }).homedir; process.stdout.write(JSON.stringify({ home: homedir(), accountHome: userInfo().homedir, bufferHome: buffered.toString('utf8'), buffer: Buffer.isBuffer(buffered) }));",
    ],
    {
      env: { ...process.env, HOME: scenarioHome, USERPROFILE: scenarioHome },
      encoding: 'utf8',
      signal,
    },
  );
  const child: unknown = JSON.parse(stdout);
  expect(child).toEqual({ home: scenarioHome, accountHome, bufferHome: accountHome, buffer: true });
});
