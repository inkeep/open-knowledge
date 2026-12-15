import { request } from 'node:http';
import { dirname } from 'node:path';
import type { SlidePreviewCommand } from '@inkeep/openknowledge-core/slides-preview';
import { expect, test, vi } from 'vitest';
import { deckWith, deviceBrain, OTHER_PNG, PNG } from './device-brain.test-helper.ts';
import { managedSlidevShell, sessionUrl } from './device-deck-slidev.test-helper.ts';

vi.mock('electron', () => ({ ipcMain: {} }));

const RIG_MS = 150_000;
const SETTLE_MS = 20_000;
const IMAGE_DECK = deckWith('# Welcome to the device deck\n\n![Logo](./images/logo.png)');
const FOLDER_DECK = deckWith('# A deck kept in a folder\n\n![Logo](../../images/logo.png)');

function throughGateway(deck: URL, path: string) {
  return new Promise<{ status: number; body: Buffer }>((resolveRead, reject) => {
    const req = request(
      { hostname: '127.0.0.1', port: deck.port, path, headers: { host: deck.host } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolveRead({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }),
        );
      },
    );
    req.setTimeout(20_000, () => req.destroy(new Error('Gateway request timed out')));
    req.on('error', reject);
    req.end();
  });
}

async function compiledSlide(deck: URL, slide: number): Promise<string> {
  const module = await throughGateway(deck, `/@slidev/slides/${slide}/md`);
  expect(module.status).toBe(200);
  const path = /export \* from "([^"]+)"/.exec(module.body.toString('utf8'))?.[1];
  if (!path) throw new Error('Missing compiled slide import');
  const compiled = await throughGateway(deck, path);
  expect(compiled.status).toBe(200);
  return compiled.body.toString('utf8');
}

test('a device brain turns on the managed Slidev and previews its deck through the gateway on the installed compiler, picking up edits', {
  timeout: RIG_MS,
}, async () => {
  const brain = await deviceBrain({ 'deck.md': IMAGE_DECK, 'images/logo.png': PNG });
  const shell = await managedSlidevShell(brain);
  const note = shell.open('note', null);
  const main = shell.open('main', shell.shows);

  expect(await note.installSlidev()).toEqual({ state: 'installing' });
  await expect
    .poll(() => shell.plugin.status(), { timeout: SETTLE_MS, interval: 250 })
    .toEqual({ state: 'ready' });
  expect(shell.refusals).toEqual([]);
  expect(shell.registryInstalls).toHaveLength(1);
  expect(shell.registryInstalls[0]).toContain('--registry=https://registry.npmjs.org/');

  const leaseId = 'a'.repeat(48);
  const deck = sessionUrl(
    await main.preview({
      operation: 'open',
      viewerId: leaseId,
      documentId: await brain.documentId('deck.md'),
    }),
  );
  expect(deck.hostname).toMatch(/\.preview\.localhost$/);
  expect(await main.preview({ operation: 'state', leaseId })).toMatchObject({
    ok: true,
    state: { status: 'ready' },
  });
  const installed = await shell.plugin.payloadRoot();
  expect(shell.compilers).toEqual([
    expect.objectContaining({ id: 'plugin', payloadRoot: installed }),
  ]);
  expect(dirname(installed)).toBe(shell.pluginRoot);

  const welcome = await compiledSlide(deck, 1);
  expect(welcome).toContain('Welcome to the device deck');
  const image = /"(\/[^"?]+\.png)\?import"/.exec(welcome)?.[1];
  if (!image) throw new Error('The compiled slide does not reference the brain image');
  expect((await throughGateway(deck, image)).body).toEqual(PNG);

  await brain.write('deck.md', IMAGE_DECK.replace('Welcome to the device deck', 'Revised deck'));
  await expect
    .poll(
      async () => {
        expect(await main.preview({ operation: 'state', leaseId })).toMatchObject({ ok: true });
        return compiledSlide(deck, 1);
      },
      { timeout: SETTLE_MS, interval: 250 },
    )
    .toContain('Revised deck');

  await brain.write('images/logo.png', OTHER_PNG);
  await expect
    .poll(
      async () => {
        expect(await main.preview({ operation: 'state', leaseId })).toMatchObject({ ok: true });
        return (await throughGateway(deck, image)).body;
      },
      { timeout: SETTLE_MS, interval: 250 },
    )
    .toEqual(OTHER_PNG);
  expect(shell.compilers).toHaveLength(1);
});

test.for(['device', 'cloud'] as const)(
  'a %s deck kept in a folder previews its image through the gateway on the installed compiler and picks up an edit',
  { timeout: RIG_MS },
  async (host) => {
    const brain = await deviceBrain({ 'talks/q3/deck.md': FOLDER_DECK, 'images/logo.png': PNG });
    const shell = await managedSlidevShell(brain);
    const note = shell.open('note', null);
    const main = shell.open('main', shell.shows);
    expect(await note.installSlidev()).toEqual({ state: 'installing' });
    await expect
      .poll(() => shell.plugin.status(), { timeout: SETTLE_MS, interval: 250 })
      .toEqual({ state: 'ready' });

    const preview = (command: SlidePreviewCommand) =>
      host === 'device'
        ? main.preview(command)
        : shell.cloudPreview(command, 'talks/q3/deck', FOLDER_DECK, [
            {
              path: '/assets/5f0c2a7e-9b1d-4c3e-8a6f-2d4b7e9c1a03.png',
              mediaType: 'image/png',
              references: ['../../images/logo.png'],
              base64: PNG.toString('base64'),
            },
          ]);
    const leaseId = 'd'.repeat(48);
    const documentId = await brain.documentId('talks/q3/deck.md');
    const deck = sessionUrl(await preview({ operation: 'open', viewerId: leaseId, documentId }));
    expect(await preview({ operation: 'state', leaseId })).toMatchObject({
      ok: true,
      state: { status: 'ready' },
    });

    const slide = await compiledSlide(deck, 1);
    expect(slide).toContain('A deck kept in a folder');
    const image = /"(\/[^"?]+\.png)\?import"/.exec(slide)?.[1];
    if (!image) throw new Error('The compiled slide does not reference the deck image');
    expect((await throughGateway(deck, image)).body).toEqual(PNG);

    const revised = FOLDER_DECK.replace('A deck kept in a folder', 'A revised deck in a folder');
    if (host === 'device') await brain.write('talks/q3/deck.md', revised);
    else shell.editCloudDeck(documentId, revised);
    await expect
      .poll(
        async () => {
          expect(await preview({ operation: 'state', leaseId })).toMatchObject({ ok: true });
          return compiledSlide(deck, 1);
        },
        { timeout: SETTLE_MS, interval: 250 },
      )
      .toContain('A revised deck in a folder');
  },
);

test('a device deck with a refused feature gets the diagnostic the Cloud path gives for the same text and starts no compiler', {
  timeout: RIG_MS,
}, async () => {
  const content = deckWith('# Deck\n\n<script setup>fetch("/secrets")</script>');
  const brain = await deviceBrain({ 'refused.md': content });
  const shell = await managedSlidevShell(brain);
  const main = shell.open('main', shell.shows);

  const documentId = await brain.documentId('refused.md');
  const fromDevice = await main.preview({
    operation: 'open',
    viewerId: 'b'.repeat(48),
    documentId,
  });
  const fromCloud = await shell.cloudPreview(
    { operation: 'open', viewerId: 'c'.repeat(48), documentId },
    'refused',
    content,
  );

  expect(fromCloud).toMatchObject({ ok: false, diagnostic: { code: 'syntax' } });
  expect(fromDevice).toEqual(fromCloud);
  expect(shell.compilers).toEqual([]);
});
