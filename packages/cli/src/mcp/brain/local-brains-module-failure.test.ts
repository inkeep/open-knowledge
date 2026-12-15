import { expect, test, vi } from 'vitest';

vi.mock('@inkeep/openknowledge-server/brain-mcp', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@inkeep/openknowledge-server/brain-mcp')>()),
  loadFederatedTools: async () => {
    throw Object.assign(new Error('Cannot find module /private/secret/source.mjs'), {
      code: 'ERR_MODULE_NOT_FOUND',
    });
  },
}));

import { createLocalBrains } from './local-brains.ts';

test('a federated-tools load failure is logged and nonretryable without starting a host', async () => {
  const logs: string[] = [];
  const startFolder = vi.fn(async () => 'http://127.0.0.1:12345');
  const brainId = 'f2345678-1234-4234-8234-123456789012';
  const local = createLocalBrains({
    discover: () => [
      {
        kind: 'imported',
        scope: 'this-device',
        alias: 'notes',
        projectId: brainId,
        directory: '/state/notes',
        databasePath: '/state/notes/project.sqlite',
        contentRoot: '/work/notes',
        projectRoot: '/work/notes',
        lockDir: '/work/notes/.openknowledge/local',
      },
    ],
    startFolder,
    keepalive: false,
    log: (message) => logs.push(message),
  });
  const [target] = await local.list();
  try {
    const result = await local.call(target, {
      tool: 'exec',
      readOnly: true,
      arguments: { command: 'pwd' },
      identity: { connectionId: 'pipe' },
      signal: new AbortController().signal,
    });
    const content = result.content[0];
    expect(content?.type).toBe('text');
    if (content?.type !== 'text') throw new Error('Missing tool error');
    expect(JSON.parse(content.text).error).toMatchObject({
      code: 'local-tooling-unavailable',
      message: expect.stringMatching(/Local MCP tooling failed to load.*Restart the agent session/),
      retryable: false,
    });
    expect(startFolder).not.toHaveBeenCalled();
    expect(logs.map((line) => JSON.parse(line))).toContainEqual({
      source: 'brain-mcp',
      brainId,
      event: 'load-failed',
      errorName: 'Error',
      errorCode: 'ERR_MODULE_NOT_FOUND',
      errorMessage: 'Local MCP tooling failed to load.',
    });
  } finally {
    await local.close();
  }
});
