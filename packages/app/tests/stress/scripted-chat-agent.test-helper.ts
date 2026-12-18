import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { withTempDir } from '../temp-dir.test-helper';
import type { WorkerServer } from './_helpers';
import { withHiddenChatAgent } from './hidden-chat-transport.test-helper';

const RELEASE_GATE = 'released';

interface PermissionStep {
  readonly toolCall: Readonly<Record<string, unknown>>;
  readonly options: readonly Readonly<Record<string, unknown>>[];
}

interface TerminalStep {
  readonly command: string;
  readonly args: readonly string[];
  readonly toolCall: Readonly<Record<string, unknown>>;
}

export type ScriptedStep =
  | { readonly update: Readonly<Record<string, unknown>> }
  | { readonly terminal: TerminalStep }
  | { readonly gate: string }
  | { readonly permission: PermissionStep }
  | { readonly ask: PermissionStep }
  | { readonly untilCancelled: true }
  | { readonly fail: string; readonly code?: number; readonly untilGate?: string }
  | { readonly exit: number };

export type ScriptedTurns = Readonly<Record<string, readonly ScriptedStep[]>>;

export const says = (text: string): ScriptedStep => ({
  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
});

export const thinks = (text: string): ScriptedStep => ({
  update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } },
});

export interface ScriptedAuthMethod {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
}

export interface ScriptedAgentOptions {
  readonly authMethods?: readonly ScriptedAuthMethod[];
}

interface ScriptedChatAgent {
  readonly threadId: string;
  openGate(name: string): void;
}

function scriptedAgentProgram(
  gateDir: string,
  turns: ScriptedTurns,
  { authMethods }: ScriptedAgentOptions,
): string {
  const initialized = {
    protocolVersion: 1,
    agentCapabilities: {},
    ...(authMethods === undefined ? {} : { authMethods }),
  };
  return `import { existsSync, watch } from 'node:fs';
import { join } from 'node:path';
const gateDir = ${JSON.stringify(gateDir)};
const turns = ${JSON.stringify(turns)};
const initialized = ${JSON.stringify(initialized)};
const sessionId = 'scripted-chat-session';
const internalErrorCode = -32603;
const write = (frame) => process.stdout.write(JSON.stringify(frame) + '\\n');
const gateIsOpen = (name) =>
  existsSync(join(gateDir, name)) || existsSync(join(gateDir, ${JSON.stringify(RELEASE_GATE)}));
const gateOpened = (name) =>
  new Promise((resolve) => {
    const watcher = watch(gateDir, { persistent: false }, () => check());
    const check = () => {
      if (!gateIsOpen(name)) return;
      watcher.close();
      resolve();
    };
    check();
  });
const answers = new Map();
let requests = 0;
const request = (method, params) =>
  new Promise((resolve, reject) => {
    requests += 1;
    const id = 'scripted-' + requests;
    answers.set(id, (answer) => {
      if (answer.error === undefined) resolve(answer.result);
      else reject(new Error(method + ' was refused: ' + answer.error.message));
    });
    write({ jsonrpc: '2.0', id, method, params });
  });
const granted = async (permission) => {
  const { outcome } = await request('session/request_permission', { sessionId, ...permission });
  const offered = permission.options.some((option) => option.optionId === outcome.optionId);
  if (outcome.outcome !== 'selected' || !offered) {
    throw new Error('the permission request was not granted: ' + JSON.stringify(outcome));
  }
};
let cancelled = false;
let noteCancel = () => {};
const cancelSeen = () =>
  new Promise((resolve) => {
    if (cancelled) resolve();
    else noteCancel = resolve;
  });
const promptText = (params) =>
  (params.prompt ?? []).map((block) => (block.type === 'text' ? block.text : '')).join('\\n');
async function scriptedStopReason(frame) {
  cancelled = false;
  const text = promptText(frame.params);
  const name = Object.keys(turns)
    .filter((candidate) => text.includes(candidate))
    .sort((a, b) => b.length - a.length)[0];
  const steps =
    name === undefined
      ? [{ update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'No scripted turn matches this prompt' } } }]
      : turns[name];
  let stopReason = 'end_turn';
  for (const step of steps) {
    if (step.update !== undefined) {
      write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: step.update } });
    } else if (step.terminal !== undefined) {
      const { command, args, toolCall } = step.terminal;
      const { terminalId } = await request('terminal/create', { sessionId, command, args });
      const update = { ...toolCall, content: [{ type: 'terminal', terminalId }] };
      write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } });
    } else if (step.gate !== undefined) {
      await gateOpened(step.gate);
    } else if (step.permission !== undefined) {
      await granted(step.permission);
    } else if (step.ask !== undefined) {
      await request('session/request_permission', { sessionId, ...step.ask });
    } else if (step.untilCancelled === true) {
      await Promise.race([cancelSeen(), gateOpened(${JSON.stringify(RELEASE_GATE)})]);
      stopReason = 'cancelled';
    } else if (step.fail !== undefined) {
      if (step.untilGate === undefined || !gateIsOpen(step.untilGate)) {
        throw Object.assign(new Error(step.fail), { code: step.code });
      }
    } else if (step.exit !== undefined) {
      process.exit(step.exit);
    }
  }
  return stopReason;
}
const runTurn = (frame) =>
  scriptedStopReason(frame).then(
    (stopReason) => write({ jsonrpc: '2.0', id: frame.id, result: { stopReason } }),
    (error) =>
      write({ jsonrpc: '2.0', id: frame.id, error: { code: error.code ?? internalErrorCode, message: error.message } }),
  );
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let newline = buffer.indexOf('\\n');
  while (newline !== -1) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    newline = buffer.indexOf('\\n');
    if (!line.trim()) continue;
    const frame = JSON.parse(line);
    const reply = (result) => write({ jsonrpc: '2.0', id: frame.id, result });
    if (frame.method === undefined) {
      answers.get(frame.id)?.(frame);
      answers.delete(frame.id);
    } else if (frame.method === 'initialize') reply(initialized);
    else if (frame.method === 'session/new') reply({ sessionId });
    else if (frame.method === 'session/prompt') void runTurn(frame);
    else if (frame.method === 'session/cancel') {
      cancelled = true;
      noteCancel();
    } else if (frame.id !== undefined) reply({});
  }
});
`;
}

export async function withScriptedChatAgent(
  workerServer: WorkerServer,
  turns: ScriptedTurns,
  use: (agent: ScriptedChatAgent) => Promise<void>,
  options: ScriptedAgentOptions = {},
): Promise<void> {
  await withTempDir('ok-scripted-chat-', (gateDir) => {
    const openGate = (name: string): void => writeFileSync(join(gateDir, name), '');
    return withHiddenChatAgent(
      workerServer,
      async (fixture) => {
        try {
          await use({ threadId: fixture.threadId, openGate });
        } finally {
          openGate(RELEASE_GATE);
        }
      },
      'Scripted agent',
      scriptedAgentProgram(gateDir, turns, options),
    );
  });
}
