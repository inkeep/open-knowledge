import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { LOCAL_DIR, OPENKNOWLEDGE_DIR } from '@inkeep/openknowledge-core';
import type { Page } from '@playwright/test';
import {
  expect,
  setHeaderPane,
  stubAgentCatalog,
  test,
  waitForActiveProviderSynced,
} from './_helpers';
import { WORKER_SERVER_BUDGET_TOTAL_MS } from './_helpers/fixtures.ts';
import { launchOwnedWorkerServer } from './_helpers/reuse/owned-dev-server.ts';

const AGENT_ID = 'crash-fixture-agent';
const AGENT_NAME = 'Crash fixture';
const SERVER_LAUNCHES_MS = 2 * WORKER_SERVER_BUDGET_TOTAL_MS;
const AGENT_HANDSHAKE_MS = 90_000;
const SAVED_TOOL_CALL = '"toolCallId":"run-tests"';
const SAVED_TURN_END = '"kind":"turn_ended"';
const SAVED_TERMINAL_EXIT = '"kind":"terminal_exit"';

const AGENT_PROGRAM = `const sessionId = 'crash-fixture-session';
const write = (frame) => process.stdout.write(JSON.stringify(frame) + '\\n');
let promptId;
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
    if (frame.id === 'terminal' && frame.error !== undefined) {
      const message = 'terminal/create was refused: ' + frame.error.message;
      write({ jsonrpc: '2.0', id: promptId, error: { code: -32603, message } });
    } else if (frame.id === 'terminal') {
      const update = {
        sessionUpdate: 'tool_call',
        toolCallId: 'run-tests',
        title: 'Run tests',
        kind: 'execute',
        status: 'in_progress',
        content: [{ type: 'terminal', terminalId: frame.result.terminalId }],
      };
      write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } });
    } else if (frame.method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: {} });
    else if (frame.method === 'session/new') reply({ sessionId });
    else if (frame.method === 'session/prompt') {
      promptId = frame.id;
      const params = {
        sessionId,
        command: process.execPath,
        args: ['-e', 'setTimeout(() => {}, ${SERVER_LAUNCHES_MS})'],
      };
      write({ jsonrpc: '2.0', id: 'terminal', method: 'terminal/create', params });
    } else if (frame.id !== undefined && frame.method !== undefined) reply({});
  }
});
`;

function completeRecords(path: string): string[] {
  try {
    return readFileSync(path, 'utf8').split('\n').slice(0, -1);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
    throw error;
  }
}

function savedLogOfToolCall(root: string): string[] {
  return (
    readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => completeRecords(join(entry.parentPath, entry.name)))
      .find((records) => records.some((record) => record.includes(SAVED_TOOL_CALL))) ?? []
  );
}

function registerAgent(contentDir: string): void {
  const localDir = join(contentDir, OPENKNOWLEDGE_DIR, LOCAL_DIR);
  mkdirSync(localDir, { recursive: true });
  const agentPath = join(localDir, `${AGENT_ID}.mjs`);
  writeFileSync(agentPath, AGENT_PROGRAM);
  writeFileSync(
    join(localDir, 'acp-agents.json'),
    JSON.stringify([
      { id: AGENT_ID, name: AGENT_NAME, command: process.execPath, args: [agentPath] },
    ]),
  );
}

async function openAgentsPane(page: Page, baseURL: string): Promise<void> {
  await page.goto(`${baseURL}/#/test-doc.md`);
  await waitForActiveProviderSynced(page);
  await setHeaderPane(page, 'agents', true);
}

test('a tool call with a terminal reads as stopped in a chat reopened after the server died mid-turn', async ({
  page,
}) => {
  test.setTimeout(SERVER_LAUNCHES_MS + AGENT_HANDSHAKE_MS + test.info().timeout);
  await stubAgentCatalog(page, [{ id: AGENT_ID, name: AGENT_NAME }]);
  await page.addInitScript(
    ({ id, name }) => {
      window.localStorage.setItem(
        'ok-acp-registered-agents-v1',
        JSON.stringify({
          agents: [{ source: 'custom', id, name }],
          defaultKey: `custom:${id}`,
        }),
      );
    },
    { id: AGENT_ID, name: AGENT_NAME },
  );

  const first = await launchOwnedWorkerServer({
    label: 'chat-crash',
    workerServerEnv: {},
    serving: { kind: 'dev-server' },
  });
  try {
    registerAgent(first.contentDir);
    await openAgentsPane(page, first.baseURL);
    const panel = page.locator('[data-agents-panel-mount]');
    const composer = panel.getByTestId('agent-thread-composer');
    await composer.click();
    await page.keyboard.insertText('Run the tests');
    await panel.getByTestId('agent-thread-send').click();
    await expect(panel.getByTestId('agent-thread-tool-spinner')).toBeVisible({
      timeout: AGENT_HANDSHAKE_MS,
    });
    await expect.poll(() => savedLogOfToolCall(first.sandbox.root)).not.toEqual([]);

    await first.crash();

    const endOfTurn = savedLogOfToolCall(first.sandbox.root).filter(
      (record) => record.includes(SAVED_TURN_END) || record.includes(SAVED_TERMINAL_EXIT),
    );
    expect(endOfTurn).toEqual([]);

    const second = await launchOwnedWorkerServer({
      label: 'chat-crash-restart',
      workerServerEnv: {},
      serving: { kind: 'dev-server' },
      restartIn: first,
    });
    try {
      await openAgentsPane(page, second.baseURL);
      await panel.getByRole('button', { name: 'Chat history' }).click();
      await page
        .locator('[data-testid^="agent-thread-history-open-"]')
        .filter({ hasText: 'Run the tests' })
        .click();
      await panel.getByRole('button', { name: /^Run tests\b/ }).click();

      await expect(panel.getByTestId('agent-thread-tool-stopped')).toBeVisible();
      await expect(panel.getByTestId('agent-thread-tool-spinner')).toHaveCount(0);
      await expect(panel.getByTestId('agent-thread-terminal-stopped')).toBeVisible();
    } finally {
      await second.release();
    }
  } finally {
    await first.release();
  }
});
