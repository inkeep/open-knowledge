import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { LOCAL_DIR, OPENKNOWLEDGE_DIR } from '@inkeep/openknowledge-core';
import {
  THREAD_REOPEN_OP_TIMEOUT_MS,
  type ThreadServerFrame,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import {
  expect,
  NAMED_THREAD_SOCKET_URL,
  stubAgentCatalog,
  test,
  threadRosterDelivered,
} from './_helpers';

const AGENT_NAME = 'Stuck Reopen Agent';
const AGENT_WAIT = { timeout: 30_000 };

function agentProgram(hangFile: string): string {
  return `import { existsSync } from 'node:fs';
const hangFile = ${JSON.stringify(hangFile)};
const sessionId = 'stuck-reopen-session';
const write = (frame) => process.stdout.write(JSON.stringify(frame) + '\\n');
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let end;
  while ((end = buffer.indexOf('\\n')) !== -1) {
    const line = buffer.slice(0, end);
    buffer = buffer.slice(end + 1);
    if (!line.trim()) continue;
    const request = JSON.parse(line);
    if (request.id === undefined) continue;
    const reply = (result) => write({ jsonrpc: '2.0', id: request.id, result });
    if (request.method === 'initialize') {
      reply({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } });
    } else if (request.method === 'session/new') {
      reply({ sessionId });
    } else if (request.method === 'session/resume') {
      if (!existsSync(hangFile)) reply({});
    } else if (request.method === 'session/prompt') {
      const asked = request.params.prompt.filter((block) => block.type === 'text').at(-1);
      const text = 'Answered: ' + asked.text.trim().split('\\n').at(-1);
      const update = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } };
      write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } });
      reply({ stopReason: 'end_turn' });
    } else {
      reply({});
    }
  }
});
`;
}

async function sendOnThreadSocket(
  port: number,
  frame: Record<string, unknown>,
  done: (frame: ThreadServerFrame) => boolean,
): Promise<void> {
  const controller = new WebSocket(`ws://127.0.0.1:${port}/collab/thread`);
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no answer to ${frame.op}`)), 20_000);
      controller.addEventListener('open', () => controller.send(JSON.stringify(frame)));
      controller.addEventListener('message', ({ data }) => {
        const answer = JSON.parse(String(data)) as ThreadServerFrame;
        if (answer.op === 'error') {
          clearTimeout(timer);
          reject(new Error(`${frame.op} was refused: ${answer.message}`));
          return;
        }
        if (!done(answer)) return;
        clearTimeout(timer);
        resolve();
      });
      controller.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('the thread socket failed'));
      });
    });
  } finally {
    controller.close();
  }
}

async function closeThenDelete(port: number, threadId: string): Promise<void> {
  await expect
    .poll(
      async () => {
        let archived = false;
        await sendOnThreadSocket(port, { op: 'close', threadId }, (frame) => {
          if (frame.op !== 'threads') return false;
          archived = frame.threads.some(
            (info) => info.threadId === threadId && info.archived === true,
          );
          return true;
        });
        return archived;
      },
      { timeout: 20_000 },
    )
    .toBe(true);
  await sendOnThreadSocket(
    port,
    { op: 'delete', threadId },
    (frame) => frame.op === 'threads' && !frame.threads.some((info) => info.threadId === threadId),
  );
}

test('a saved chat whose agent never answers its reopen shows the resume error before the app gives up, and the next reopen works', async ({
  page,
  api,
  workerServer,
}) => {
  test.setTimeout(THREAD_REOPEN_OP_TIMEOUT_MS + 4 * AGENT_WAIT.timeout);
  const uid = randomUUID();
  const documentPath = `stuck-reopen-${uid}`;
  const agentId = `stuck-reopen-agent-${uid}`;
  await api.seedDocs([{ name: documentPath, markdown: '# Stuck reopen\n' }]);
  const localDir = join(workerServer.contentDir, OPENKNOWLEDGE_DIR, LOCAL_DIR);
  mkdirSync(localDir, { recursive: true });
  const hangFile = join(localDir, `${agentId}.hang`);
  const agentPath = join(localDir, `${agentId}.mjs`);
  const agentsPath = join(localDir, 'acp-agents.json');
  const agentsBefore = existsSync(agentsPath) ? readFileSync(agentsPath, 'utf8') : null;
  writeFileSync(agentPath, agentProgram(hangFile));
  writeFileSync(
    agentsPath,
    JSON.stringify([
      { id: agentId, name: AGENT_NAME, command: process.execPath, args: [agentPath] },
    ]),
  );
  try {
    await page.addInitScript((id) => {
      window.localStorage.setItem(
        'ok-acp-registered-agents-v1',
        JSON.stringify({
          agents: [{ source: 'custom', id, name: 'Stuck Reopen Agent' }],
          defaultKey: `custom:${id}`,
        }),
      );
    }, agentId);
    const frames: ThreadServerFrame[] = [];
    page.on('websocket', (socket) => {
      if (!NAMED_THREAD_SOCKET_URL.test(socket.url())) return;
      socket.on('framereceived', ({ payload }) => {
        frames.push(JSON.parse(String(payload)) as ThreadServerFrame);
      });
    });
    await stubAgentCatalog(page, [{ id: agentId, name: AGENT_NAME }]);
    const roster = threadRosterDelivered(page);
    await page.goto(`/#/${documentPath}.md`);
    await roster;
    await page.getByTestId('header-pane-button-agents').click();
    const panel = page.locator('[data-agents-panel-mount]');
    await expect
      .poll(() => frames.find((frame) => frame.op === 'created'), AGENT_WAIT)
      .toBeDefined();
    const created = frames.find((frame) => frame.op === 'created');
    if (created?.op !== 'created') throw new Error('the Agents pane opened no chat');
    const { threadId } = created.info;
    let bodyFailure: unknown = null;
    try {
      const composer = panel.getByTestId('agent-thread-composer');
      await composer.fill('First question');
      await composer.press('Enter');
      await expect(panel.getByText('Answered: First question', { exact: true })).toBeVisible(
        AGENT_WAIT,
      );
      await sendOnThreadSocket(
        workerServer.port,
        { op: 'close', threadId },
        (frame) =>
          frame.op === 'threads' &&
          frame.threads.some((info) => info.threadId === threadId && info.archived === true),
      );
      await expect(panel.getByRole('tab')).toHaveCount(0);
      await panel.getByRole('button', { name: 'Chat history' }).click();
      await page.getByTestId(`agent-thread-history-open-${threadId}`).click();

      writeFileSync(hangFile, 'hang');
      await composer.fill('Second question');
      const sentAt = performance.now();
      await composer.press('Enter');
      const resumeFailed = panel.getByTestId('agent-thread-resume-failed');
      await expect(resumeFailed).toBeVisible({ timeout: THREAD_REOPEN_OP_TIMEOUT_MS + 10_000 });
      const msUntilError = performance.now() - sentAt;
      await test.info().attach('stuck-reopen-timing', {
        body: JSON.stringify({ msUntilError }),
        contentType: 'application/json',
      });
      expect(msUntilError).toBeLessThan(THREAD_REOPEN_OP_TIMEOUT_MS);
      await expect(resumeFailed).toContainText(
        "Couldn't resume this chat: couldn't resume the previous session: the agent didn't answer before this attempt ran out of time",
      );

      rmSync(hangFile);
      await composer.fill('Third question');
      await composer.press('Enter');
      await expect(panel.getByText('Answered: Third question', { exact: true })).toBeVisible(
        AGENT_WAIT,
      );
      await expect(resumeFailed).toHaveCount(0);
    } catch (failure) {
      bodyFailure = failure;
      throw failure;
    } finally {
      rmSync(hangFile, { force: true });
      await closeThenDelete(workerServer.port, threadId).catch((cleanupFailure: unknown) => {
        if (bodyFailure === null) throw cleanupFailure;
      });
    }
  } finally {
    rmSync(agentPath, { force: true });
    if (agentsBefore === null) rmSync(agentsPath, { force: true });
    else writeFileSync(agentsPath, agentsBefore);
  }
});
