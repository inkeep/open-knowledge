import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { connectFetchMcpClient } from '@inkeep/openknowledge-server/testing';
import { afterEach, expect, test } from 'vitest';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';
import { writeDocumentAt } from './write-document.test-helper.ts';

const roots: string[] = [];
const hosts: LocalFolderHost[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function bootFolder(prepare?: (folder: string) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-folder-write-links-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), 'content:\n  dir: .\n');
  await prepare?.(folder);
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    skillsHome: join(root, 'home'),
  });
  hosts.push(host);
  return host;
}

type Advisory = {
  readonly path: string;
  readonly warnings?: readonly { readonly code: string }[];
  readonly brokenLinks: readonly { readonly href: string }[];
};

function advisoryFor(structured: unknown, path: string): Advisory | undefined {
  const { advisories } = structured as { advisories: readonly Advisory[] };
  return advisories.find((advisory) => advisory.path === path);
}

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

type WriteAnswer = {
  readonly brokenLinks: readonly { readonly href: string; readonly reason: string }[];
  readonly warnings?: readonly { readonly code: string }[];
};

const INVALID_FENCE =
  '```mermaid\nsequenceDiagram\n    A->>B: payload + nonce; cookie cleared\n```\n';

async function writeDocument(host: LocalFolderHost, documentPath: string, content: string) {
  const response = await writeDocumentAt(`${host.url}/v1/brains/local`, `${documentPath}.md`, {
    content,
    mode: 'replace',
    idempotencyKey: randomUUID(),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as WriteAnswer;
}

function warningCodes(answer: WriteAnswer): string[] {
  return (answer.warnings ?? []).map((warning) => warning.code);
}

test.each(['on', 'off'])(
  'with broken link marks %s, a write lists a missing image in brokenLinks and returns only its other warnings',
  async (links) => {
    const host = await bootFolder(async (folder) => {
      await writeFile(join(folder, 'here.png'), PNG);
      await writeFile(
        join(folder, '.openknowledge', 'config.yml'),
        `content:\n  dir: .\nvalidation:\n  links: ${links}\n`,
      );
    });
    const answer = await writeDocument(
      host,
      'pics',
      `# Pics\n\n![logo](./logo.png)\n\n![here](./here.png)\n\n${INVALID_FENCE}`,
    );
    expect(answer.brokenLinks.map((link) => [link.href, link.reason])).toEqual([
      ['./logo.png', 'no_such_asset'],
    ]);
    expect(warningCodes(answer)).toEqual(['mermaid_parse_error']);
  },
);

test('a write that gives a component a prop it does not take returns component_prop_invalid, but a code document gets no such warning', async () => {
  const host = await bootFolder(async (folder) => {
    await writeFile(join(folder, 'index.html'), '<!doctype html>\n');
  });
  const answer = await writeDocument(
    host,
    'plan',
    '# Plan\n\n<Callout kind="tip">\nShip it.\n</Callout>\n',
  );
  expect(answer.warnings).toEqual([
    {
      code: 'component_prop_invalid',
      detail: expect.stringContaining('<Callout> on line 3 has no prop kind.\nCallout props:'),
    },
  ]);
  const code = await writeDocumentAt(`${host.url}/v1/brains/local`, 'index.html', {
    content: '<!doctype html>\n<img src="logo.png" class="hero" />\n',
    mode: 'replace',
    idempotencyKey: randomUUID(),
  });
  expect(code.status).toBe(200);
  expect(warningCodes((await code.json()) as WriteAnswer)).toEqual([]);
});

test('a write links to an indexed code document as an existing file', async () => {
  const host = await bootFolder(async (folder) => {
    await mkdir(join(folder, 'src'));
    await writeFile(join(folder, 'src', 'probe.py'), 'def probe(): ...\n');
  });
  const answer = await writeDocument(
    host,
    'wiki/m',
    '# Module\n\n[probe](../src/probe.py) and [gone](../src/gone.py)\n',
  );
  expect(answer.brokenLinks.map((link) => link.href)).toEqual(['../src/gone.py']);
  expect(warningCodes(answer)).toEqual([]);
});

test('an exec write lists a missing image in its advisory with no link warning, and a reserved log page suppresses its broken links', async () => {
  const host = await bootFolder();
  const client = await connectFetchMcpClient(`${host.url}/brain-mcp`, fetch);
  try {
    const written = await client.callTool({
      name: 'exec',
      arguments: {
        command:
          "printf '# Pics\\n\\n![logo](./logo.png)\\n' > pics.md && printf '# Log\\n\\n![logo](./logo.png)\\n' > log.md",
      },
    });
    expect(written.isError, JSON.stringify(written)).not.toBe(true);
    const pics = advisoryFor(written.structuredContent, '/brain/pics.md');
    expect(pics?.brokenLinks.map((link) => link.href)).toEqual(['./logo.png']);
    expect(pics).not.toHaveProperty('warnings');
    const log = advisoryFor(written.structuredContent, '/brain/log.md');
    expect(log?.brokenLinks).toEqual([]);
    expect(log).not.toHaveProperty('warnings');
  } finally {
    await client.close();
  }
  const log = (await writeDocument(
    host,
    'log',
    '# Log\n\n![logo](./logo.png)\n',
  )) as WriteAnswer & { readonly brokenLinkSuppression?: { readonly count: number } };
  expect(log.brokenLinks).toEqual([]);
  expect(log.brokenLinkSuppression?.count).toBe(1);
  expect(warningCodes(log)).toEqual([]);
});
