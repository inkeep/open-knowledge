import { afterEach, expect, test } from 'vitest';
import { z } from 'zod';
import { connectInMemoryMcpClient } from '../../client.test-helper.ts';
import { failureMessage, registerBrainTool } from './result.ts';
import { toolErrorSchema } from './schemas.ts';

const opened: Array<{ close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length > 0) await opened.pop()?.close();
});

test('a throwing tool handler returns its declared error through MCP', async () => {
  const connection = await connectInMemoryMcpClient((server) => {
    registerBrainTool(
      server,
      'throwing-probe',
      {
        description: 'Exercise a tool failure.',
        inputSchema: z.object({}),
        outputSchema: z.object({ error: toolErrorSchema.optional() }),
        annotations: { title: 'Probe', readOnlyHint: true },
      },
      async () => {
        throw new Error('The operation failed.');
      },
      (error) => ({ error: { code: 'probe-failed', message: failureMessage(error) } }),
    );
  });
  opened.push(connection);
  const result = await connection.client.callTool({ name: 'throwing-probe', arguments: {} });
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toEqual({
    error: { code: 'probe-failed', message: 'The operation failed.' },
  });
  expect(result.content).toEqual([
    { type: 'text', text: JSON.stringify(result.structuredContent) },
  ]);
});
