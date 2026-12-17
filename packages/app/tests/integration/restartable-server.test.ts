import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { readBrainServer } from '../brain-server.test-helper.ts';
import { createRestartableServer } from './restartable-server.test-helper.ts';
import { agentWriteMdRequest } from './test-harness.ts';

test('the server process exits when its owning IPC channel closes without losing a persisted doc', async () => {
  const server = await createRestartableServer();
  try {
    const write = await agentWriteMdRequest(server.port, {
      documentPath: 'test-doc.md',
      markdown: 'Owned paragraph\n',
      position: 'replace',
      agentId: 'owner',
    });
    expect(write.status).toBe(200);
    expect(readFileSync(join(server.contentDir, 'test-doc.md'), 'utf8')).toBe('Owned paragraph\n');
    server.disconnectOwner();
    expect(await server.exited).toEqual({ code: 1, signal: null });
    expect(readFileSync(join(server.contentDir, 'test-doc.md'), 'utf8')).toBe('Owned paragraph\n');
  } finally {
    await expect(server.shutdown()).rejects.toThrow(/shutdown failed/);
  }
}, 30_000);

test('process crash releases ownership only after exit and replacement uses a fresh epoch', async () => {
  let server = await createRestartableServer();
  const initial = server;
  try {
    await expect(createRestartableServer({ contentDir: initial.contentDir })).rejects.toThrow(
      /already running|content ownership is already held|already held by another daemon/,
    );
    const info = await readBrainServer(`http://127.0.0.1:${initial.port}`);
    expect(info.serverInstanceId).toBe(initial.serverInstanceId);
    server = await initial.killAndRestartOnSamePort({ downtimeMs: 0 });
    expect(await initial.exited).toEqual({ code: null, signal: 'SIGKILL' });
    expect(server.pid).not.toBe(initial.pid);
    expect(server.serverInstanceId).not.toBe(initial.serverInstanceId);
    const write = await agentWriteMdRequest(server.port, {
      documentPath: 'test-doc.md',
      markdown: 'Replacement owner\n',
      position: 'replace',
      agentId: 'replacement-owner',
    });
    expect(write.status).toBe(200);
    expect(readFileSync(join(server.contentDir, 'test-doc.md'), 'utf8')).toBe(
      'Replacement owner\n',
    );
  } finally {
    await server.shutdown();
    await initial.shutdown();
  }
}, 30_000);
