import { createPublicApiClient, type PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { expect, test } from 'vitest';
import {
  bootFolderHostRig,
  call,
  documentIdOf,
  type FolderHostRig,
  writeAt,
} from './folder-host-rig.test-helper.ts';

const brainId = 'local';

test('HTTP, MCP and app-facing graph queries agree across a body edit, with a real ancestor hub advisory', async () => {
  let rig: FolderHostRig | undefined;
  const client = new Client({ name: 'codex', version: '0.0.0-test' });
  try {
    rig = await bootFolderHostRig({
      'notes/INDEX.md': '# Notes\n',
      'notes/beta.md': '# Beta\n',
      'notes/gamma.md': '# Gamma\n',
      'notes/source.md': '[[BETA.md|Beta]]\n',
    });
    const host = rig.host;
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${rig.url}/brain-mcp`), {
        requestInit: { headers: { 'openknowledge-connection-type': 'local_mcp' } },
      }),
    );
    const api: PublicApiClient = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: rig.url,
    });

    const verify = async (target: 'beta' | 'gamma') => {
      const canonical = `notes/${target}.md`;
      const previous = target === 'beta' ? 'notes/gamma.md' : 'notes/beta.md';
      const backlinks = await api.brains.links.backlinks.list({
        brainId,
        path: canonical,
      });
      expect(backlinks.items.map((entry) => entry.path)).toEqual(['notes/source.md']);
      const counts = await api.brains.links.backlinkCounts.get({
        brainId,
        paths: ['notes/beta.md', 'notes/gamma.md'],
      });
      expect(counts.counts).toEqual({ [canonical]: 1, [previous]: 0 });
      const forward = await api.brains.links.forward.list({
        brainId,
        path: 'notes/source.md',
      });
      expect(forward.items).toEqual([
        expect.objectContaining({ kind: 'document', path: canonical }),
      ]);
      const orphans = await api.brains.links.orphans.list({ brainId, mode: 'incoming' });
      expect(orphans.items.map((entry) => entry.path)).not.toContain(canonical);
      expect(orphans.items.map((entry) => entry.path)).toContain(previous);
      const hubs = await api.brains.links.hubs.list({ brainId });
      expect(hubs.items).toContainEqual(
        expect.objectContaining({ kind: 'document', path: canonical, count: 1 }),
      );
      const graph = await api.brains.links.graph.get({ brainId });
      const pathOfKey = new Map(
        graph.nodes.flatMap((node) => ('path' in node ? [[node.key, node.path]] : [])),
      );
      const graphLinks = graph.links.map((link) => [
        pathOfKey.get(link.from),
        pathOfKey.get(link.to),
      ]);
      expect(graphLinks).toContainEqual(['notes/source.md', canonical]);
      expect(graphLinks).not.toContainEqual(['notes/source.md', previous]);
      const mcpBacklinks = await client.callTool({
        name: 'links',
        arguments: { op: { kind: 'list_backlinks', path: canonical } },
      });
      expect(mcpBacklinks.isError ?? false).toBe(false);
      expect(mcpBacklinks.structuredContent).toMatchObject({
        items: [expect.objectContaining({ path: 'notes/source.md' })],
      });
      const mcpHubs = await client.callTool({
        name: 'links',
        arguments: { op: { kind: 'list_hubs' } },
      });
      expect(mcpHubs.isError ?? false).toBe(false);
      expect(mcpHubs.structuredContent).toMatchObject({
        items: expect.arrayContaining([
          expect.objectContaining({ kind: 'document', path: canonical, count: 1 }),
        ]),
      });
      const mcpForward = await client.callTool({
        name: 'links',
        arguments: { op: { kind: 'list_forward', path: 'notes/source.md' } },
      });
      expect(mcpForward.isError ?? false).toBe(false);
      expect(mcpForward.structuredContent).toMatchObject({
        items: [expect.objectContaining({ kind: 'document', path: canonical })],
      });
    };

    await verify('beta');
    const linkedWrite = await writeAt(host, 'notes/beta.md', {
      content: '\nUpdated.\n',
      mode: 'append',
    });
    expect(linkedWrite.status).toBe(200);
    expect(JSON.stringify(linkedWrite.body)).not.toContain('no backlinks yet');
    const unlinkedWrite = await writeAt(host, 'notes/gamma.md', {
      content: '\nUpdated.\n',
      mode: 'append',
    });
    expect(unlinkedWrite.status).toBe(200);
    expect(unlinkedWrite.body).toMatchObject({
      hints: [
        expect.objectContaining({
          kind: 'orphan',
          candidates: [expect.objectContaining({ path: 'notes/INDEX.md' })],
        }),
      ],
    });
    const edit = await call(
      host,
      'POST',
      `documents/${await documentIdOf(host, 'notes/source.md')}/content/find-replace`,
      {
        find: '[[BETA.md|Beta]]',
        replace: '[[gamma.mdx|Gamma]]',
      },
    );
    expect(edit.status).toBe(200);
    await verify('gamma');
  } finally {
    await client.close();
    await rig?.close();
  }
}, 60_000);
