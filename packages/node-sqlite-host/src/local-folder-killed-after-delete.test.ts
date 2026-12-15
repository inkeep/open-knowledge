import { HocuspocusProvider } from '@hocuspocus/provider';
import { parseAuthRejectionWire } from '@inkeep/openknowledge-server';
import { connectFetchMcpClient } from '@inkeep/openknowledge-server/testing';
import { afterEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { fileActionsByPath } from '../../server/src/file-actions-by-path.test-helper.ts';
import { type FolderHostSandbox, makeFolderHostSandbox } from './folder-host-rig.test-helper.ts';
import { type ExitStatus, type HostProcess, startHostProcess } from './killed-host.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';

const sandboxes: FolderHostSandbox[] = [];
const hostProcesses: HostProcess[] = [];

afterEach(async () => {
  for (const hostProcess of hostProcesses.splice(0)) {
    hostProcess.child.kill('SIGKILL');
    await hostProcess.exit;
  }
  for (const sandbox of sandboxes.splice(0)) await sandbox.close();
});

async function sandbox(pages: readonly string[]): Promise<FolderHostSandbox> {
  const made = await makeFolderHostSandbox(
    Object.fromEntries([
      ['welcome.md', '# Welcome\n'],
      ...pages.map((page) => [page, `# ${page}\n`]),
    ]),
    'ok-killed-host-',
  );
  sandboxes.push(made);
  return made;
}

async function removeThenKill(
  hostProcess: HostProcess,
  url: string,
  remove: (url: string) => Promise<Answer>,
): Promise<{ readonly answer: Answer; readonly exit: ExitStatus }> {
  const answer = await remove(url).catch((error: unknown) => {
    throw new Error(`the removal got no answer: ${hostProcess.output()}`, { cause: error });
  });
  hostProcess.child.kill('SIGKILL');
  return { answer, exit: await hostProcess.exit };
}

function refusalOf(host: LocalFolderHost, name: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      provider.destroy();
      reject(new Error(`${name} was neither opened nor refused`));
    }, 10_000);
    const provider: HocuspocusProvider = new HocuspocusProvider({
      token: JSON.stringify({ clientConnectionType: 'browser' }),
      url: `${host.url.replace('http:', 'ws:')}/collab`,
      name,
      document: new Y.Doc(),
      onSynced: () => {
        clearTimeout(timer);
        provider.destroy();
        reject(new Error(`${name} opened as an empty page instead of being refused`));
      },
      onAuthenticationFailed: ({ reason }) => {
        clearTimeout(timer);
        provider.destroy();
        resolve(reason);
      },
    });
  });
}

interface Answer {
  readonly succeeded: boolean;
  readonly detail: string;
}

async function deleteThroughApi(
  url: string,
  target: { readonly kind: 'file' | 'folder'; readonly path: string },
): Promise<Answer> {
  const deleted = await fileActionsByPath(async (method, path, body) => {
    const response = await fetch(`${url}/v1/brains/local/${path}`, {
      method,
      headers: {
        'openknowledge-connection-type': 'cli',
        'content-type': 'application/json',
        origin: url,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: text.length === 0 ? undefined : JSON.parse(text) };
  }).delete(target);
  return { succeeded: deleted.status === 200, detail: JSON.stringify(deleted.body) };
}

async function execThroughMcp(url: string, command: string): Promise<Answer> {
  const client = await connectFetchMcpClient(`${url}/brain-mcp`, fetch);
  try {
    const result = await client.callTool({ name: 'exec', arguments: { command } });
    return { succeeded: result.isError !== true, detail: JSON.stringify(result) };
  } finally {
    await client.close();
  }
}

const DELETED = { kind: 'doc-deleted' };

const REMOVALS = [
  {
    removal: 'a page through the API',
    pages: ['gone.md'],
    remove: (url: string) => deleteThroughApi(url, { kind: 'file', path: 'gone.md' }),
    refusals: { 'gone.md': DELETED },
  },
  {
    removal: 'a folder of pages through the API',
    pages: ['old/first.md', 'old/second.md'],
    remove: (url: string) => deleteThroughApi(url, { kind: 'folder', path: 'old' }),
    refusals: { 'old/first.md': DELETED, 'old/second.md': DELETED },
  },
  {
    removal: 'a page through an agent command',
    pages: ['gone.md'],
    remove: (url: string) => execThroughMcp(url, 'rm gone.md'),
    refusals: { 'gone.md': DELETED },
  },
  {
    removal: 'a page moved by an agent command',
    pages: ['draft.md'],
    remove: (url: string) => execThroughMcp(url, 'mv draft.md final.md'),
    refusals: { 'draft.md': { kind: 'rename-redirect', payload: 'final.md' } },
  },
] as const;

test.each(REMOVALS)(
  'removing $removal and killing the host straight after the answer still refuses the old name on the next boot',
  async ({ pages, remove, refusals }) => {
    const folder = await sandbox(pages);
    const { hostProcess, url } = await startHostProcess(folder.root, hostProcesses);

    const { answer, exit } = await removeThenKill(hostProcess, url, remove);
    expect(answer.succeeded, answer.detail).toBe(true);
    expect(exit, hostProcess.output()).toEqual({ code: null, signal: 'SIGKILL' });

    const host = await folder.start();
    await host.opening;
    for (const [name, refusal] of Object.entries(refusals)) {
      expect(parseAuthRejectionWire(await refusalOf(host, name)), name).toEqual(refusal);
    }
  },
);
