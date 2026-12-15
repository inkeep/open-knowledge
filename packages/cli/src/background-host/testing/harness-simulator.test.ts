import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { expect, onTestFinished, test, vi } from 'vitest';
import { type HarnessSession, startHarnessSession } from './harness-simulator.test-helper.ts';

test('a failed startup catalog keeps stderr and closes its stdio process before rejecting', async () => {
  const script = `
    const readline = require('node:readline');
    const input = readline.createInterface({ input: process.stdin });
    const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
    process.stderr.write('startup diagnostic\\n');
    input.on('line', line => {
      const request = JSON.parse(line);
      if (request.method === 'initialize') send(request.id, {
        protocolVersion: request.params.protocolVersion,
        capabilities: { tools: {} }, serverInfo: { name: 'failed-catalog', version: '1.0.0' }
      });
      if (request.method === 'tools/list') process.stdout.write(JSON.stringify({
        jsonrpc: '2.0', id: request.id, error: { code: -32603, message: 'catalog failed' }
      }) + '\\n');
    });
    input.on('close', () => {
      process.stderr.write('startup transport closed\\n');
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10000).unref();
  `;
  let stderr = '';
  await expect(
    startHarnessSession(
      { command: process.execPath, args: ['-e', script] },
      {
        cwd: process.cwd(),
        env: {},
        onStderr: (text) => {
          stderr += text;
        },
      },
    ),
  ).rejects.toThrow('catalog failed');
  expect(stderr).toContain('startup diagnostic');
  expect(stderr).toContain('startup transport closed');
});

test.each([
  { name: 'counts delay before catalog arrival', delayAfterArrival: false, paginated: false },
  { name: 'excludes SDK work after catalog arrival', delayAfterArrival: true, paginated: false },
  {
    name: 'counts delay before the final catalog page arrives',
    delayAfterArrival: false,
    paginated: true,
  },
])('the startup deadline $name', async ({ delayAfterArrival, paginated }) => {
  const script = `
    const input = require('node:readline').createInterface({ input: process.stdin });
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
    const inputSchema = { type: 'object' };
    let catalogId;
    input.on('line', line => {
      const request = JSON.parse(line);
      if (request.method === 'initialize') {
        send({ id: request.id, result: {
          protocolVersion: request.params.protocolVersion,
          capabilities: { tools: {} }, serverInfo: { name: 'catalog-timing', version: '1.0.0' }
        } });
      }
      if (request.method === 'tools/list') {
        if (${paginated} && request.params?.cursor !== 'next') {
          send({ id: request.id, result: { tools: [{ name: 'first-page', inputSchema }], nextCursor: 'next' } });
          return;
        }
        catalogId = request.id;
        send({ id: 'unrelated-list', result: { tools: [] } });
        send({ id: 'release-catalog', method: 'ping' });
      }
      if (request.id === 'release-catalog' && 'result' in request) {
        send({ id: catalogId, result: { tools: [{ name: 'exec', inputSchema, outputSchema: { type: 'object' } }] } });
      }
    });
  `;
  const startupGraceMs = 1_000;
  const delayMs = startupGraceMs + 1;
  let now = 0;
  let started: HarnessSession | undefined;
  const wallClock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  onTestFinished(() => wallClock.mockRestore());
  const monotonicClock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  onTestFinished(() => monotonicClock.mockRestore());
  const send = StdioClientTransport.prototype.send;
  const transport = vi.spyOn(StdioClientTransport.prototype, 'send').mockImplementation(function (
    this: StdioClientTransport,
    message,
  ) {
    if ('result' in message && message.id === 'release-catalog' && !delayAfterArrival)
      now += delayMs;
    return send.call(this, message);
  });
  onTestFinished(() => transport.mockRestore());
  const getValidator = AjvJsonSchemaValidator.prototype.getValidator;
  const validator = vi
    .spyOn(AjvJsonSchemaValidator.prototype, 'getValidator')
    .mockImplementation(function (this: AjvJsonSchemaValidator, schema) {
      if (delayAfterArrival) now += delayMs;
      return getValidator.call(this, schema);
    });
  onTestFinished(() => validator.mockRestore());
  try {
    started = await startHarnessSession(
      { command: process.execPath, args: ['-e', script] },
      { cwd: process.cwd(), env: {} },
    );
    expect(started.toolNames).toEqual(paginated ? ['first-page', 'exec'] : ['exec']);
    expect(now).toBe(delayMs);
    if (delayAfterArrival) expect(started.toolsListMs).toBeLessThanOrEqual(startupGraceMs);
    else expect(started.toolsListMs).toBeGreaterThan(startupGraceMs);
  } finally {
    await started?.close();
  }
});
