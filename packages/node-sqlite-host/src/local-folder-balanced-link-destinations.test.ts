import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { connectFetchMcpClient } from '@inkeep/openknowledge-server/testing';
import { expect, test } from 'vitest';
import { makeFolderHostSandbox, onDisk } from './folder-host-rig.test-helper.ts';

const CROSS_LINK = '[board](../../Studio%20(Blue)/batch/Board.md "Board notes")';
const CONTROL_LINK = '[encoded](../../Studio%20%28Blue%29/batch/Board.md)';
const SIBLING_LINK = '[guide]((Unit)%20Notes/Guide.md)';
const PHOTO_HREF = '../../Studio%20(Blue)/batch/Photo.png';
const PHOTO_LINK = `![photo](${PHOTO_HREF})`;
const NOTE = [CROSS_LINK, CONTROL_LINK, SIBLING_LINK, PHOTO_LINK, ''].join('\n\n');
const markdown = new MarkdownManager({ extensions: sharedExtensions });

function savedDestinations(source: string, docPath: string) {
  const base = new URL(docPath, 'file:///');
  const destinations = [];
  for (const block of markdown.parseToMdast(source).children) {
    if (block.type === 'mdxJsxFlowElement' && block.name === 'CommonMarkImage') {
      const attributes = block.attributes.filter(
        (attribute) => attribute.type === 'mdxJsxAttribute',
      );
      const src = attributes.find((attribute) => attribute.name === 'src')?.value;
      if (typeof src !== 'string') throw new Error('Expected a literal image destination');
      const title = attributes.find((attribute) => attribute.name === 'title')?.value;
      destinations.push(['image', decodeURI(new URL(src, base).href), title ?? null]);
    } else if (block.type === 'paragraph') {
      for (const node of block.children) {
        if (node.type === 'link' || node.type === 'image') {
          destinations.push([
            node.type,
            decodeURI(new URL(node.url, base).href),
            node.title ?? null,
          ]);
        } else {
          destinations.push(node.type);
        }
      }
    }
  }
  return destinations;
}

test('folder exec keeps balanced inline destinations resolved through a move', async ({
  onTestFinished,
  signal,
}) => {
  const sandbox = await makeFolderHostSandbox({
    'Team/batch/Notes.md': NOTE,
    'Team/batch/(Unit) Notes/Guide.md': '# Guide\n',
    'Studio (Blue)/batch/Board.md': '# Board\n',
    'Studio (Blue)/batch/Photo.png': 'photo fixture',
    'Unresolved.md': '[missing](Missing.md)\n',
  });
  onTestFinished(() => sandbox.close());
  const host = await sandbox.start({ enableTestRoutes: true });
  await host.opening;
  const { links } = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: host.url,
    validation: 'full',
  }).brains;

  async function observeLinks(path: string) {
    const settled = await fetch(`${host.url}/api/test-rescan-backlinks`, {
      headers: { 'openknowledge-connection-type': 'cli' },
      method: 'POST',
      signal,
    });
    expect(settled.status, await settled.text()).toBe(200);
    const forward = await links.forward.list({ brainId: 'local', path }, { signal });
    const { items: deadLinks } = await links.dead.list(
      { params: { brainId: 'local' }, query: {}, body: { sourcePaths: [path, 'Unresolved.md'] } },
      { signal },
    );
    return {
      documents: forward.items.flatMap((link) => (link.kind === 'document' ? [link.path] : [])),
      deadTargets: deadLinks.map(({ target }) => target).sort(),
      assets: forward.assets,
    };
  }

  const before = await observeLinks('Team/batch/Notes.md');
  const client = await connectFetchMcpClient(`${host.url}/brain-mcp`, fetch);
  onTestFinished(() => client.close());
  for (const command of [
    'mv Team/batch/Notes.md "Team/batch/(Unit) Notes" Team/ && rmdir Team/batch',
    'mv "Studio (Blue)/batch/Board.md" "Studio (Blue)/batch/Photo.png" "Studio (Blue)/" && rmdir "Studio (Blue)/batch"',
  ]) {
    const moved = await client.callTool({ name: 'exec', arguments: { command } }, undefined, {
      signal,
    });
    expect(moved.isError, JSON.stringify(moved)).not.toBe(true);
    expect(moved.structuredContent, command).toMatchObject({ exitCode: 0 });
  }

  expect(await host.settleProjection(10_000), 'folder projection after the moves').toBe(true);
  const saved = await readFile(join(sandbox.folder, 'Team/Notes.md'), 'utf8');
  expect(await onDisk(join(sandbox.folder, 'Team/batch/Notes.md'))).toBeNull();
  expect(await readFile(join(sandbox.folder, 'Studio (Blue)/Board.md'), 'utf8')).toBe('# Board\n');
  expect(await readFile(join(sandbox.folder, 'Team/(Unit) Notes/Guide.md'), 'utf8')).toBe(
    '# Guide\n',
  );
  expect(await readFile(join(sandbox.folder, 'Studio (Blue)/Photo.png'), 'utf8')).toBe(
    'photo fixture',
  );
  const after = await observeLinks('Team/Notes.md');

  expect
    .soft(before.documents, 'forward links before the moves')
    .toEqual(['Studio (Blue)/batch/Board.md', 'Team/batch/(Unit) Notes/Guide.md']);
  expect.soft(before.deadTargets, 'dead links before the moves').toEqual(['Missing.md']);
  expect
    .soft(after.documents, 'forward links after the moves')
    .toEqual(['Studio (Blue)/Board.md', 'Team/(Unit) Notes/Guide.md']);
  expect.soft(after.deadTargets, 'dead links after the moves').toEqual(['Missing.md']);
  expect
    .soft(
      before.assets?.map((asset) => {
        if (asset.kind === 'unknown') throw new Error('Expected a known asset');
        return {
          target: asset.target,
          kind: asset.kind,
          path: asset.kind === 'resolved' ? asset.path : undefined,
          authoredText: asset.references.map(({ role, line, column }) => [
            role,
            NOTE.split('\n')[line]?.slice(column),
          ]),
        };
      }),
      'indexed image destination and where it is authored',
    )
    .toEqual([
      {
        target: 'Studio (Blue)/batch/Photo.png',
        kind: 'resolved',
        path: 'Studio (Blue)/batch/Photo.png',
        authoredText: [['image', PHOTO_LINK]],
      },
    ]);
  expect.soft(saved, 'co-moved sibling link').toContain(SIBLING_LINK);
  expect.soft(savedDestinations(saved, 'Team/Notes.md'), saved).toEqual([
    ['link', 'file:///Studio (Blue)/Board.md', 'Board notes'],
    ['link', 'file:///Studio (Blue)/Board.md', null],
    ['link', 'file:///Team/(Unit) Notes/Guide.md', null],
    ['image', 'file:///Studio (Blue)/Photo.png', null],
  ]);
});
