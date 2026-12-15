import {
  INSTANCE_SECRET_HEADER,
  LOCAL_SERVER_RETIRE_PATH,
} from '@inkeep/openknowledge-core/local-api';
import { readRetireSecret } from '@inkeep/openknowledge-server';
import { expect, test } from 'vitest';
import { makeFolderHostSandbox } from './folder-host-rig.test-helper.ts';

test('a booted folder host takes a retire request and still serves its other routes', async () => {
  const sandbox = await makeFolderHostSandbox({}, 'ok-retire-boot-');
  let requests = 0;
  try {
    const host = await sandbox.start({
      onRetireRequested: () => {
        requests++;
      },
    });
    const secret = await readRetireSecret(host.lockDir);
    expect(secret).not.toBeNull();

    expect(
      (await fetch(`${host.url}/healthz`, { headers: { 'openknowledge-connection-type': 'cli' } }))
        .status,
    ).toBe(200);
    const refused = await fetch(`${host.url}${LOCAL_SERVER_RETIRE_PATH}`, {
      method: 'POST',
      headers: { 'openknowledge-connection-type': 'cli', [INSTANCE_SECRET_HEADER]: 'wrong' },
    });
    expect(refused.status).toBe(403);
    expect(requests).toBe(0);
    const foreign = await fetch(`${host.url}${LOCAL_SERVER_RETIRE_PATH}`, {
      method: 'POST',
      headers: {
        'openknowledge-connection-type': 'cli',
        [INSTANCE_SECRET_HEADER]: secret ?? '',
        origin: 'https://evil.example',
      },
    });
    expect(foreign.status).toBe(403);
    expect(requests).toBe(0);
    const accepted = await fetch(`${host.url}${LOCAL_SERVER_RETIRE_PATH}`, {
      method: 'POST',
      headers: { 'openknowledge-connection-type': 'cli', [INSTANCE_SECRET_HEADER]: secret ?? '' },
    });
    expect(accepted.status).toBe(200);
    expect(requests).toBe(1);
  } finally {
    await sandbox.close();
  }
});
