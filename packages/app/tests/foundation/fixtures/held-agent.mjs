import { createInterface } from 'node:readline';

const send = (frame) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`);
let promptId;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (method === 'session/new') send({ id, result: { sessionId: 'held' } });
  else if (method === 'session/prompt') {
    promptId = id;
    if (params.prompt.some((part) => part.text?.includes('ask permission'))) {
      send({
        id: 'permission',
        method: 'session/request_permission',
        params: {
          sessionId: 'held',
          toolCall: { toolCallId: 'edit', title: 'Apply edit', kind: 'edit' },
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        },
      });
    }
  } else if (id === 'permission') send({ id: promptId, result: { stopReason: 'end_turn' } });
  else if (method === 'session/cancel') send({ id: promptId, result: { stopReason: 'cancelled' } });
  else if (id !== undefined) send({ id, result: {} });
}
