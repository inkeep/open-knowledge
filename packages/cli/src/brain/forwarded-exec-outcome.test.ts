import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startNodeBrain as startNodeProject } from '@inkeep/openknowledge-node-sqlite-host';
import { directoryResolver, getLogger } from '@inkeep/openknowledge-server';
import {
  type FederatedBrains,
  forwardToolCall,
} from '@inkeep/openknowledge-server/brain-forwarding';
import { loadFederatedMcpFetch } from '@inkeep/openknowledge-server/brain-mcp';
import {
  jsonRpcIdOf,
  mcpAccessStopped,
  mcpTransportError,
} from '@inkeep/openknowledge-server/brain-mcp-transport-error';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { expect, onTestFinished, test } from 'vitest';
import { createBrainMcpDispatch } from '../../../server/src/http/mcp-route.ts';
import { listenOnLoopback } from '../../../server/src/loopback-rig-test-helpers.ts';
import { createBrainCommand } from './generator/index.ts';

type Fault =
  | 'HTTP 502'
  | 'socket close'
  | 'identity unavailable'
  | 'not sent'
  | 'access denied'
  | 'access withdrawn';

const original = 'first version\n';
const replacement = 'second version\n';
const write = 'cat > page.md';
const path = '/brain/page.md';

async function fixture(signal: AbortSignal) {
  const directory = await mkdtemp(join(tmpdir(), 'forwarded-exec-'));
  const brain = { id: randomUUID(), scope: 'team', name: 'notes' };
  const token = randomUUID();
  const identity = directoryResolver((credential) => (credential === token ? 'writer' : null));
  let fault: Fault | undefined;
  let downstream: unknown;
  let transport: number | 'rejected' | undefined;
  const starting = startNodeProject({
    brainId: brain.id,
    brain,
    databasePath: join(directory, 'brain.sqlite'),
    diagnosticsRecord: false,
    principalResolver: {
      name: identity.name,
      resolve: async (evidence) =>
        fault === 'identity unavailable'
          ? { outcome: 'unavailable', reason: 'directory unavailable' }
          : identity.resolve(evidence),
    },
  });
  let stopListening = async () => {};
  onTestFinished(async () => {
    const started = await starting.catch(() => undefined);
    try {
      await stopListening();
    } finally {
      await started?.close();
    }
    await rm(directory, { recursive: true, force: true });
  });
  const host = await starting;
  signal.throwIfAborted();
  const server = createServer((req, res) => {
    createBrainMcpDispatch(async (request) => {
      const failure = fault;
      if (failure === 'access denied')
        return mcpTransportError(403, 'brain-access-denied', 'Brain access denied');
      const id = failure === 'access withdrawn' ? jsonRpcIdOf(await request.clone().json()) : null;
      const answer = await host.fetch(request);
      if (!failure) return answer;
      downstream = await answer.clone().json();
      if (failure === 'identity unavailable') return answer;
      if (failure === 'access withdrawn')
        return mcpAccessStopped({ outcome: 'lost', loss: 'access' }, id);
      if (failure === 'socket close') res.destroy();
      return new Response(null, { status: 502 });
    }, getLogger('forwarded-exec-test'))(req, res);
  });
  const listening = listenOnLoopback(server);
  stopListening = () =>
    listening.then(
      () => server[Symbol.asyncDispose](),
      () => undefined,
    );
  const { baseUrl } = await listening;

  const unexpected = () => {
    throw new Error('Unexpected missing endpoint or rejected fixture token');
  };
  const brains: FederatedBrains = {
    list: async () => [brain],
    call: (_brain, call) =>
      forwardToolCall(
        async (request) => {
          try {
            const reply = await fetch(request);
            transport = reply.status;
            return reply;
          } catch (error) {
            transport = 'rejected';
            throw error;
          }
        },
        fault === 'not sent' ? 'http://127.0.0.1:1/mcp' : `${baseUrl}/mcp`,
        { 'openknowledge-connection-type': 'local_mcp', authorization: `Bearer ${token}` },
        call,
        unexpected,
        unexpected,
        { boundedErrors: true, keepClassifiedMessages: true },
      ),
  };
  const federated = await loadFederatedMcpFetch('1.0.0');
  const exec = async (
    command: string,
    args: Record<string, unknown>,
    failure?: Fault,
    brain = 'team/notes',
  ) => {
    fault = failure;
    downstream = undefined;
    transport = undefined;
    const out: string[] = [];
    const err: string[] = [];
    let envelope: unknown;
    const cli = createBrainCommand({
      name: 'open-knowledge-cloud',
      version: '1.0.0',
      cwd: directory,
      signal,
      env: {},
      io: { out: (value) => out.push(value), err: (value) => err.push(value) },
      dispatch: (call) =>
        forwardToolCall(
          async (request) => {
            const reply = await federated(request, await request.clone().json(), brains, {
              cloudHosted: true,
              skillsHints: false,
              identity: {
                agentName: 'writer',
                connectionId: 'test-session',
                connectionType: 'cli',
              },
            });
            envelope = await reply.clone().json();
            return reply;
          },
          'http://127.0.0.1/mcp',
          { 'openknowledge-connection-type': 'local_mcp' },
          call,
          unexpected,
        ),
    });
    const code = await cli.run([
      'exec',
      '--brain',
      brain,
      '--json',
      '--args',
      JSON.stringify(args),
      command,
    ]);
    expect(out.length, err.join('')).toBeGreaterThan(0);
    const body = JSON.parse(out.join(''));
    expect(envelope).toHaveProperty('result.structuredContent', body);
    return { code, body, downstream, transport };
  };
  const read = async (expected: string) => {
    const result = await exec('cat page.md', { advise: true });
    expect(result).toMatchObject({
      code: 0,
      body: { stdout: expected, enrichedPaths: [{ path, version: expect.any(String) }] },
    });
    return String(result.body.enrichedPaths[0].version);
  };
  const seed = await exec(write, { stdin: original });
  expect(seed).toMatchObject({ code: 0, body: { exitCode: 0, wrote: [{ path, op: 'create' }] } });
  const version = await read(original);
  return { exec, read, version };
}

test.for(['HTTP 502', 'socket close'] as const)(
  'forwarded exec reports an unknown write outcome after %s following commit',
  async (fault, { signal }) => {
    const { exec, read, version } = await fixture(signal);
    const result = await exec(write, { stdin: replacement, base: { 'page.md': version } }, fault);
    expect(result.transport).toBe(fault === 'socket close' ? 'rejected' : 502);
    expect(result.downstream).toMatchObject({
      result: {
        structuredContent: {
          exitCode: 0,
          wrote: [{ path, op: 'update', bytes: Buffer.byteLength(replacement) }],
        },
      },
    });
    expect(await read(replacement)).not.toBe(version);
    expect(result).toMatchObject({
      code: 69,
      body: { error: { code: 'brain-unavailable', retryable: false } },
    });
    expect(result.body.error).toHaveProperty('data.appliedNothing', false);
  },
);

test('forwarded exec reports non-application when the brain refuses before execution', async ({
  signal,
}) => {
  const { exec, read, version } = await fixture(signal);
  const result = await exec(
    write,
    { stdin: replacement, base: { 'page.md': version } },
    'identity unavailable',
  );
  expect(result.downstream).toMatchObject({ error: { data: { appliedNothing: true } } });
  expect(await read(original)).toBe(version);
  expect(result.body.error).toMatchObject({
    code: 'identity-unavailable',
    message: expect.any(String),
    retryable: true,
  });
  expect(result.downstream).toHaveProperty('error.message', result.body.error.message);
  expect(result.body.error).toHaveProperty('data.appliedNothing', true);
});

test('forwarded exec reports non-application when fetch cannot send the call', async ({
  signal,
}) => {
  const { exec, read, version } = await fixture(signal);
  const result = await exec(
    write,
    { stdin: replacement, base: { 'page.md': version } },
    'not sent',
  );
  expect(result.transport).toBe('rejected');
  expect(await read(original)).toBe(version);
  expect(result.body.error).toMatchObject({ code: 'brain-unavailable', retryable: true });
  expect(result.body.error).toHaveProperty('data.appliedNothing', true);
});

test('forwarded exec preserves a completed overwrite refusal and its original version', async ({
  signal,
}) => {
  const { exec, read, version } = await fixture(signal);
  const result = await exec(write, {
    stdin: replacement,
    base: { 'page.md': `${randomUUID()}.1` },
  });
  expect(result).toMatchObject({
    code: 65,
    body: {
      exitCode: 1,
      wrote: [],
      unchanged: [],
      error: { code: 'overwrite-unread', retryable: false },
    },
  });
  expect(await read(original)).toBe(version);
});

test('forwarded exec distinguishes the same nonretryable denial before execution and after commit', async ({
  signal,
}) => {
  const { exec, read, version } = await fixture(signal);
  const args = { stdin: replacement, base: { 'page.md': version } };
  const before = await exec(write, args, 'access denied');
  expect(await read(original)).toBe(version);
  const after = await exec(write, args, 'access withdrawn');
  expect(after.downstream).toMatchObject({
    result: { structuredContent: { exitCode: 0, wrote: [{ path, op: 'update' }] } },
  });
  expect(await read(replacement)).not.toBe(version);
  for (const reply of [before, after]) {
    expect(reply.transport).toBe(403);
    expect(reply.body.error).toMatchObject({ code: 'brain-access-denied', retryable: false });
  }
  expect([before.body.error, after.body.error]).toMatchObject([
    { data: { appliedNothing: true } },
    { data: { appliedNothing: false } },
  ]);
});

test('the advertised exec output schema accepts forwarded errors with and without a disposition', async ({
  signal,
}) => {
  const { exec, read, version } = await fixture(signal);
  const out: string[] = [];
  const err: string[] = [];
  const cli = createBrainCommand({
    name: 'open-knowledge-cloud',
    version: '1.0.0',
    cwd: '.',
    signal,
    env: {},
    io: { out: (value) => out.push(value), err: (value) => err.push(value) },
    dispatch: async () => {
      throw new Error('Printing the output schema should not dispatch a command');
    },
  });
  expect(await cli.run(['exec', '--output-schema']), err.join('')).toBe(0);
  const validate = new AjvJsonSchemaValidator().getValidator(JSON.parse(out.join('')));
  const success = await exec('cat page.md', {});
  expect(success.body.stdout).toBe(original);
  expect(validate(success.body).valid).toBe(true);
  const { stdout: _stdout, ...incomplete } = success.body;
  expect(validate(incomplete).valid).toBe(false);

  const lost = await exec(write, { stdin: replacement, base: { 'page.md': version } }, 'HTTP 502');
  expect(lost.body.error.code).toBe('brain-unavailable');
  expect(await read(replacement)).not.toBe(version);
  const result = validate(lost.body);
  expect(result.valid, result.errorMessage).toBe(true);

  const unselected = await exec(write, { stdin: replacement }, undefined, 'team/missing');
  expect(unselected.body).not.toHaveProperty('exitCode');
  expect(unselected.body.error).toMatchObject({ code: 'unknown-brain' });
  expect(unselected.body.error).not.toHaveProperty('data');
  const refusal = validate(unselected.body);
  expect(refusal.valid, refusal.errorMessage).toBe(true);
  expect(
    validate({
      ...unselected.body,
      error: { ...unselected.body.error, data: { appliedNothing: 'yes' } },
    }).valid,
  ).toBe(false);
});
