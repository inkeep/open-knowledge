import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { cloudTokenSocketPath } from './cloud-token-socket.ts';
import { openKnowledgeUserHomeDir } from './constants/openknowledge-user-home.ts';

test('Cloud endpoint lives under the channel home', () => {
  expect(cloudTokenSocketPath('/tmp/actual-home', 'linux')).toBe(
    join(openKnowledgeUserHomeDir('/tmp/actual-home'), 'run', 'cloud-token.sock'),
  );
});

test('Windows endpoint identity hashes the channel home', () => {
  const home = 'C:\\Users\\fixture-owner';
  const digest = createHash('sha256')
    .update(openKnowledgeUserHomeDir(home))
    .digest('hex')
    .slice(0, 16);
  expect(cloudTokenSocketPath(home, 'win32')).toBe(
    `\\\\.\\pipe\\openknowledge-cloud-token-${digest}`,
  );
  expect(cloudTokenSocketPath('C:\\Users\\other-owner', 'win32')).not.toBe(
    cloudTokenSocketPath(home, 'win32'),
  );
});
