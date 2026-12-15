import { afterEach, describe, expect, test } from 'vitest';
import { type RuntimeLogger, setRuntimeLoggerFactory } from '../../../runtime-logger.ts';
import { connectFetchMcpClient } from '../../client.test-helper.ts';
import { uploadToolError } from '../shared/upload-answers.ts';
import { agentAccessOutcome } from './agent-access-diagnostics.ts';
import { createFederatedMcpFetch } from './http.ts';
import type { FederatedBrains, FederatedServeOptions } from './types.ts';

const failure = (code: string, retryable = true) => ({
  content: [],
  isError: true,
  structuredContent: { error: { code, message: 'secret body text', retryable } },
});

describe('agentAccessOutcome', () => {
  test.each([
    ['cloud-sign-in-required', 'sign-in-required', 'cloud-sign-in-required'],
    ['client-outdated', 'update-required', 'client-outdated'],
    ['local-connection-blocked', 'denied', 'local-connection-blocked'],
    ['cloud-cli-auth-unavailable', 'unavailable', 'cloud-cli-auth-unavailable'],
    ['cloud-offline', 'unavailable', 'cloud-offline'],
    ['identity-unavailable', 'unavailable', 'identity-unavailable'],
    ['mcp-start-failed', 'unavailable', 'mcp-start-failed'],
    ['brain-open-failed', 'unavailable', 'brain-open-failed'],
    ['project-open-failed', 'other-error', 'project-open-failed'],
    ['ambiguous-project', 'other-error', 'ambiguous-project'],
    ['local-request-interrupted', 'uncertain-write', 'local-request-interrupted'],
    ['served', 'other-error', 'served'],
  ])('classifies %s as %s and records it as %s', (code, category, recorded) => {
    expect(agentAccessOutcome(failure(code))).toEqual({
      category,
      code: recorded,
      retryable: true,
    });
  });

  test('an upload refused while the brain is busy is classified as unavailable', () => {
    const error = uploadToolError({ kind: 'refused', type: 'urn:openknowledge:error:brain-busy' });
    expect(
      agentAccessOutcome({ content: [], isError: true, structuredContent: { error } }),
    ).toMatchObject({ category: 'unavailable', retryable: true });
  });

  test('a list with notices is partial discovery, and a plain result is ok', () => {
    expect(agentAccessOutcome({ content: [], structuredContent: { notices: ['x'] } })).toEqual({
      category: 'partial-discovery',
    });
    expect(agentAccessOutcome({ content: [], structuredContent: { projects: [] } })).toEqual({
      category: 'ok',
    });
  });

  test('an unexpected code is never copied into the record', () => {
    expect(agentAccessOutcome(failure('Bearer abc.def secret'))).toMatchObject({
      category: 'other-error',
      code: 'unrecognized',
    });
  });
});

const opened: { close(): Promise<void> }[] = [];
let restore: (() => void) | undefined;
afterEach(async () => {
  while (opened.length > 0) await opened.pop()?.close();
  restore?.();
});

test('each tool call on a route logs its category, without arguments or content, and a call by the earlier names is refused before it is served', async () => {
  const records: unknown[] = [];
  const quiet = () => undefined;
  const logger: RuntimeLogger = {
    error: quiet,
    warn: quiet,
    debug: quiet,
    info: (data) => records.push(data),
  };
  const previous = setRuntimeLoggerFactory(() => logger);
  restore = () => setRuntimeLoggerFactory(previous);
  const projects: FederatedBrains = {
    list: async () => [{ id: 'p', scope: 'acme', name: 'notes' }],
    call: async () => failure('cloud-sign-in-required'),
  };
  const serve = createFederatedMcpFetch('0.0.0');
  const options: FederatedServeOptions = { route: 'cloud-mcp' };
  const client = await connectFetchMcpClient('https://diag.invalid/mcp', async (url, init) => {
    const request = new Request(String(url), init as RequestInit);
    return serve(request, await request.clone().json(), projects, options);
  });
  opened.push(client);

  const refused = await client.callTool({
    name: 'exec',
    arguments: { project: 'acme/notes', command: 'cat private-plan.md' },
  });
  expect(refused.isError).toBe(true);
  await expect(client.callTool({ name: 'projects', arguments: {} })).rejects.toThrow(
    '`projects` is the earlier name of `brains`',
  );
  await client.callTool({
    name: 'exec',
    arguments: { brain: 'acme/notes', command: 'cat private-plan.md' },
  });
  await client.callTool({ name: 'brains', arguments: {} });

  const calls = records.filter(
    (record) => (record as { event?: string }).event === 'agent-access.call',
  );
  expect(calls).toEqual([
    {
      event: 'agent-access.call',
      route: 'cloud-mcp',
      tool: 'exec',
      category: 'other-error',
    },
    {
      event: 'agent-access.call',
      route: 'cloud-mcp',
      tool: 'exec',
      category: 'sign-in-required',
      code: 'cloud-sign-in-required',
      retryable: true,
    },
    {
      event: 'agent-access.call',
      route: 'cloud-mcp',
      tool: 'brains',
      category: 'ok',
    },
  ]);
  expect(JSON.stringify(records)).not.toMatch(/private-plan|secret body/);
});
