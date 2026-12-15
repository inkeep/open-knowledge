export const FAKE_ACP_AGENT = `
import { appendFileSync } from 'node:fs';
const write = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
const pending = new Map();
let nextId = 1000;
const request = (method, params) =>
  new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    write({ jsonrpc: '2.0', id, method, params });
  });
async function observe(sessionId, mcpServers) {
  const { terminalId } = await request('terminal/create', {
    sessionId,
    command: '/bin/sh',
    args: ['-c', process.env.FAKE_TERMINAL ?? 'openknowledge-cloud --version; echo "$OK_BRAIN_ID $OK_AGENT_NAME $OK_CONNECTION_ID"'],
  });
  await request('terminal/wait_for_exit', { sessionId, terminalId });
  const { output } = await request('terminal/output', { sessionId, terminalId });
  appendFileSync(process.env.FAKE_LOG, JSON.stringify({
    mcp: mcpServers.map((server) => server.name),
    agentPathHead: process.env.PATH.split(':')[0],
    agentProject: process.env.OK_BRAIN_ID,
    agentName: process.env.OK_AGENT_NAME,
    terminal: output,
  }) + '\\n');
}
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf('\\n')) !== -1) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    if (line.trim() === '') continue;
    const msg = JSON.parse(line);
    if (msg.method === undefined && pending.has(msg.id)) {
      pending.get(msg.id)(msg.result);
      pending.delete(msg.id);
    } else if (msg.method === 'initialize') {
      write({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    } else if (msg.method === 'session/new') {
      write({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's1' } });
      void observe('s1', msg.params.mcpServers ?? []);
    } else if (msg.id !== undefined) {
      write({ jsonrpc: '2.0', id: msg.id, result: {} });
    }
  }
});
`;
