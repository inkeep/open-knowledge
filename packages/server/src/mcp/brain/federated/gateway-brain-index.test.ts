import { afterEach, expect, test } from 'vitest';
import { connectFetchMcpClient } from '../../client.test-helper.ts';
import { createGatewayFetch } from './gateway.ts';
import type { FederatedServeOptions } from './types.ts';

const TOKEN = 'b'.repeat(43);
const opened: { close(): Promise<void> }[] = [];
afterEach(async () => {
  while (opened.length > 0) await opened.pop()?.close();
});

async function brainsDescription(brainIndex?: FederatedServeOptions['projectIndex']) {
  const gateway = createGatewayFetch({
    version: '9.9.9',
    tokenPath: '/home/me/.openknowledge-cloud/run/gateway.token',
    token: () => TOKEN,
    projectsFor: () => ({ list: async () => [], call: async () => ({ content: [] }) }),
    ...(brainIndex ? { projectIndex: brainIndex } : {}),
  });
  const client = await connectFetchMcpClient('http://127.0.0.1:1/mcp', (url, init) => {
    const headers = new Headers(init?.headers);
    headers.set('authorization', `Bearer ${TOKEN}`);
    headers.set('host', '127.0.0.1:1');
    return gateway(new Request(String(url), { ...(init as RequestInit), headers }));
  });
  opened.push(client);
  return (await client.listTools()).tools.find((tool) => tool.name === 'brains')?.description;
}

test('the local MCP gateway names the brains the background process holds', async () => {
  const plain = await brainsDescription();
  const named = await brainsDescription(async () => [
    { name: 'notes', qualifiedName: 'projects/notes' },
    { name: 'roadmap', qualifiedName: 'acme/roadmap' },
  ]);

  expect(plain).not.toContain('Your OpenKnowledge brains include');
  expect(named?.startsWith(plain ?? '')).toBe(true);
  expect(named).toContain('"notes", "roadmap"');
});
