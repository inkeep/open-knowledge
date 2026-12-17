import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import type { ElectronApplication, Locator, Page, Request } from '@playwright/test';
import { z } from 'zod';
import { expect } from './smoke-test';

export const ATTACHMENT_AGENT_ID = 'attachment-echo';
export const ATTACHMENT_AGENT_NAME = 'Attachment Echo';
export const SCREENSHOT_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGP4z8DAAMIM/4EAAB/uBfsL2WiLAAAAAElFTkSuQmCC',
  'base64',
);

const ReceiptSchema = z.object({
  method: z.string(),
  params: z.looseObject({
    sessionId: z.string().optional(),
    additionalDirectories: z.array(z.string()).optional(),
    prompt: z.array(z.looseObject({ type: z.string(), text: z.string().optional() })).optional(),
  }),
});

export function seedAttachmentAgent(
  localDir: string,
  fixtureDir: string,
  answer = 'attachment-received',
): string {
  mkdirSync(localDir, { recursive: true });
  writeFileSync(join(localDir, LOCAL_HOST_SANDBOX_MARKER), '');
  mkdirSync(fixtureDir, { recursive: true });
  const receiptPath = join(fixtureDir, 'agent-receipts.jsonl');
  const script = join(fixtureDir, 'attachment-echo.mjs');
  writeFileSync(receiptPath, '');
  writeFileSync(
    script,
    `import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const write = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
const receiptPath = ${JSON.stringify(receiptPath)};
let sessionId = 'attachment-session';
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  const reply = (result) => write({ jsonrpc: '2.0', id: message.id, result });
  if (message.method === 'initialize') {
    reply({ protocolVersion: 1, agentCapabilities: {
      promptCapabilities: { image: true, embeddedContext: true },
      loadSession: true,
      sessionCapabilities: { resume: {}, additionalDirectories: {} }
    } });
  } else if (['session/new', 'session/resume', 'session/load'].includes(message.method)) {
    appendFileSync(receiptPath, JSON.stringify({ method: message.method, params: message.params }) + '\\n');
    sessionId = message.params.sessionId ?? sessionId;
    reply({ sessionId });
  } else if (message.method === 'session/prompt') {
    appendFileSync(receiptPath, JSON.stringify({ method: message.method, params: message.params }) + '\\n');
    write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ${JSON.stringify(answer)} }
    } } });
    reply({ stopReason: 'end_turn' });
  } else if (message.id !== undefined) reply({});
}
`,
  );
  writeFileSync(
    join(localDir, 'acp-agents.json'),
    JSON.stringify([
      {
        id: ATTACHMENT_AGENT_ID,
        name: ATTACHMENT_AGENT_NAME,
        command: process.execPath,
        args: [script],
      },
    ]),
  );
  return receiptPath;
}

const AGENT_LIST_READ = /\/(?:api\/acp|agents)\/catalog$/;
const AGENT_LIST_READ_BOUND_MS = 40_000;

export interface WithdrawnAgents {
  readonly listReadsOpen: () => number;
  readonly lastListReadWasEmpty: (inScope: (pathname: string) => boolean) => boolean;
  readonly restore: () => void;
}

interface AgentListRead {
  readonly pathname: string;
  readonly empty: boolean;
}

export function withdrawAgents(page: Page, agentsFile: string): WithdrawnAgents {
  const listed = readFileSync(agentsFile, 'utf8');
  const open = new Set<Request>();
  const reads = new Map<Request, AgentListRead>();
  const answered: AgentListRead[] = [];
  let restored = false;
  const opened = (request: Request) => {
    if (!AGENT_LIST_READ.test(new URL(request.url()).pathname)) return;
    if (!restored) open.add(request);
    reads.set(request, { pathname: new URL(page.url()).pathname, empty: !restored });
  };
  const finished = async (request: Request) => {
    const read = reads.get(request);
    open.delete(request);
    reads.delete(request);
    if (read !== undefined && (await request.response())?.ok() === true) answered.push(read);
  };
  const failed = (request: Request) => {
    open.delete(request);
    reads.delete(request);
  };
  page.on('request', opened);
  page.on('requestfinished', finished);
  page.on('requestfailed', failed);
  writeFileSync(agentsFile, '[]');
  return {
    listReadsOpen: () => open.size,
    lastListReadWasEmpty: (inScope) =>
      answered.findLast((read) => inScope(read.pathname))?.empty === true,
    restore: () => {
      restored = true;
      writeFileSync(agentsFile, listed);
    },
  };
}

async function attachmentAgentRegistered(page: Page): Promise<boolean> {
  return page.evaluate(
    (id) => (localStorage.getItem('ok-acp-registered-agents-v1') ?? '').includes(id),
    ATTACHMENT_AGENT_ID,
  );
}

export async function keepAttachmentAgentAfterReturn(
  page: Page,
  emptyListReapplied: boolean,
): Promise<void> {
  if (emptyListReapplied) await registerAttachmentAgent(page);
  await expect
    .poll(() => attachmentAgentRegistered(page), {
      message: emptyListReapplied
        ? 'the agent is registered again after the page reapplied a list read while the agents file was empty'
        : 'the agent stays registered where no list read while the agents file was empty is kept',
    })
    .toBe(true);
}

export async function putAgentsBack(page: Page, withdrawn: WithdrawnAgents): Promise<void> {
  await expect
    .poll(() => withdrawn.listReadsOpen(), {
      timeout: AGENT_LIST_READ_BOUND_MS,
      message: 'an agent list read made while the agents file was empty never finished',
    })
    .toBe(0);
  withdrawn.restore();
  await expect
    .poll(
      async () => {
        await registerAttachmentAgent(page);
        await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 1_000)));
        return attachmentAgentRegistered(page);
      },
      { timeout: 15_000 },
    )
    .toBe(true);
}

export async function registerAttachmentAgent(page: Page): Promise<void> {
  await page.evaluate(
    (agent) => {
      const key = 'ok-acp-registered-agents-v1';
      localStorage.setItem(
        key,
        JSON.stringify({ agents: [agent], defaultKey: `${agent.source}:${agent.id}` }),
      );
      window.dispatchEvent(new StorageEvent('storage', { key }));
    },
    { source: 'custom', id: ATTACHMENT_AGENT_ID, name: ATTACHMENT_AGENT_NAME },
  );
}

export function attachmentReceipts(receiptPath: string) {
  return readFileSync(receiptPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => ReceiptSchema.parse(JSON.parse(line)));
}

export function sessionAttachmentDirectory(receiptPath: string): string {
  const directories = attachmentReceipts(receiptPath).find((row) => row.method === 'session/new')
    ?.params.additionalDirectories;
  const [directory] = directories ?? [];
  if (directories?.length !== 1 || directory === undefined)
    throw new Error(`The agent session has ${directories?.length ?? 0} attachment directories`);
  return directory;
}

type ReceiptPrompt = z.infer<typeof ReceiptSchema>['params']['prompt'];

const SESSION_METHODS = new Set(['session/new', 'session/resume', 'session/load']);

export function firstPromptAndItsSession(receiptPath: string): {
  readonly prompt: ReceiptPrompt;
  readonly directory: string;
} {
  const receipts = attachmentReceipts(receiptPath);
  const at = receipts.findIndex((row) => row.method === 'session/prompt');
  const session = receipts
    .slice(0, Math.max(at, 0))
    .findLast((row) => SESSION_METHODS.has(row.method));
  const directories = session?.params.additionalDirectories ?? [];
  const [directory] = directories;
  if (at < 0 || directories.length !== 1 || directory === undefined)
    throw new Error(
      `The prompt's session has ${directories.length} attachment directories. Receipts: ${receipts
        .map((row) => `${row.method} ${JSON.stringify(row.params.additionalDirectories ?? [])}`)
        .join('; ')}`,
    );
  return { prompt: receipts[at]?.params.prompt, directory };
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

export function stagedCopyIn(directory: string, text: string | undefined): string {
  const copies = readdirSync(directory, { recursive: true, encoding: 'utf8' })
    .filter((name) => /^[0-9a-f]{64}[\\/][^\\/]+$/.test(name))
    .map((name) => join(directory, name))
    .filter((path) => text?.includes(path) === true);
  const [copy] = copies;
  if (copies.length !== 1 || copy === undefined)
    throw new Error(
      `The prompt names ${copies.length} staged copies in ${directory}. Prompt: ${text?.slice(0, 2000)}`,
    );
  return copy;
}

export function promptNamesPath(prompt: ReceiptPrompt, path: string): boolean {
  const delivered = JSON.stringify(prompt ?? []);
  return (
    delivered.includes(JSON.stringify(path).slice(1, -1)) ||
    delivered.includes(pathToFileURL(path).href)
  );
}

export function stagedCopyOf(directory: string, prompt: ReceiptPrompt, source: string): string {
  const staged = stagedCopyIn(directory, prompt?.[0]?.text);
  const sourceBytes = readFileSync(source);
  const expectedName = join(sha256(sourceBytes), basename(source));
  const stagedName = join(basename(dirname(staged)), basename(staged));
  if (stagedName !== expectedName)
    throw new Error(`The staged copy is named ${stagedName}, not ${expectedName}`);
  if (sha256(readFileSync(staged)) !== sha256(sourceBytes))
    throw new Error(`The staged copy ${staged} does not hold the bytes of ${source}`);
  if (!promptNamesPath(prompt, staged))
    throw new Error(`The prompt does not name the staged copy ${staged}`);
  if (promptNamesPath(prompt, source))
    throw new Error(`The prompt still names the original path ${source}`);
  return staged;
}

export async function dropPathFile(page: Page, composer: Locator, path: string): Promise<void> {
  await page.evaluate(() => {
    const input = document.createElement('input');
    input.type = 'file';
    input.dataset.attachmentSmokeFile = '';
    input.hidden = true;
    document.body.append(input);
  });
  const input = page.locator('input[data-attachment-smoke-file]');
  try {
    await input.setInputFiles(path);
    const transfer = await input.evaluateHandle((element: HTMLInputElement) => {
      const file = element.files?.[0];
      if (!file) throw new Error('The native file input contains no file');
      const transfer = new DataTransfer();
      transfer.items.add(file);
      return transfer;
    });
    try {
      await composer.dispatchEvent('drop', { dataTransfer: transfer });
    } finally {
      await transfer.dispose();
    }
  } finally {
    await input.evaluate((element) => element.remove());
  }
}

export async function preservingClipboard<T>(
  app: ElectronApplication,
  run: () => Promise<T>,
): Promise<T> {
  const saved = await app.evaluateHandle(async ({ clipboard }) =>
    Promise.all(
      (await clipboard.read()).map(async (item) =>
        Object.fromEntries(
          await Promise.all(
            item.types.map(async (type) => [type, await item.getType(type)] as const),
          ),
        ),
      ),
    ),
  );
  try {
    return await run();
  } finally {
    try {
      await app.evaluate(async ({ clipboard, ClipboardItem }, entries) => {
        const items = entries.filter((entry) => Object.keys(entry).length > 0);
        if (items.length === 0) clipboard.clear();
        else await clipboard.write(items.map((entry) => new ClipboardItem(entry)));
      }, saved);
    } finally {
      await saved.dispose();
    }
  }
}

export async function pasteScreenshot(
  app: ElectronApplication,
  page: Page,
  composer: Locator,
): Promise<{ name: string; bytes: number[]; path: string | null }> {
  return preservingClipboard(app, () => pasteScreenshotOnce(app, page, composer));
}

async function pasteScreenshotOnce(
  app: ElectronApplication,
  page: Page,
  composer: Locator,
): Promise<{ name: string; bytes: number[]; path: string | null }> {
  const source = await page.evaluateHandle(() => {
    const file = new Promise<{ name: string; bytes: number[]; path: string | null }>(
      (resolve, reject) => {
        document.addEventListener(
          'paste',
          (event) => {
            const file = event.clipboardData?.files[0];
            if (!file) {
              reject(new Error('Native screenshot paste supplied no File'));
              return;
            }
            void file.arrayBuffer().then(
              (buffer) =>
                resolve({
                  name: file.name,
                  bytes: Array.from(new Uint8Array(buffer)),
                  path: window.okDesktop?.getPathForFile?.(file) ?? null,
                }),
              reject,
            );
          },
          { capture: true, once: true },
        );
      },
    );
    return { file };
  });
  try {
    await composer.focus();
    await app.evaluate(async ({ clipboard, ClipboardItem }, base64) => {
      await clipboard.write([
        new ClipboardItem({
          'image/png': new Blob([Uint8Array.from(Buffer.from(base64, 'base64'))], {
            type: 'image/png',
          }),
        }),
      ]);
    }, SCREENSHOT_BYTES.toString('base64'));
    const window = await app.browserWindow(page);
    try {
      await window.evaluate((browserWindow) => browserWindow.webContents.paste());
    } finally {
      await window.dispose();
    }
    return await source.evaluate(async (source) => source.file);
  } finally {
    await source.dispose();
  }
}

export async function pasteNativeFile(
  app: ElectronApplication,
  page: Page,
  composer: Locator,
  path: string,
): Promise<void> {
  const url = pathToFileURL(path).href;
  await composer.focus();
  await app.evaluate(async ({ clipboard, ClipboardItem }, fileUrl) => {
    await clipboard.write([new ClipboardItem({ 'text/uri-list': fileUrl })]);
  }, url);
  const window = await app.browserWindow(page);
  try {
    await window.evaluate((browserWindow) => browserWindow.webContents.paste());
  } finally {
    await window.dispose();
  }
}
