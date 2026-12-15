import { parseCloudServer, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { resolveStorageNamespace } from '@/lib/brain-capabilities';
import { switchBrainScope } from '@/lib/brain-scope';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { brainStorageScope } from '@/lib/storage-scope';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { readRecoveredEdits, removeRecoveredEdit, saveRecoveredEdit } from './recovered-edits';
import { showRecoveredEdit } from './recovered-edits-notice';
import {
  type RecoveryDocumentCreation,
  registerRecoveryBrain,
  setRecoveryDocumentCreation,
} from './recovered-edits-save';

const CLOUD_SERVER =
  parseCloudServer('https://cloud.example.com') ?? expect.unreachable('the server parses');
const ATLAS = parseDeviceBrainId(crypto.randomUUID()) ?? expect.unreachable('the id parses');
const BINDER = parseDeviceBrainId(crypto.randomUUID()) ?? expect.unreachable('the id parses');

afterEach(() => {
  toast.clearAll();
  cleanup();
  switchBrainScope({ brainPath: null });
});

function desktopWindow(
  createReply: () => Response | Promise<Response> = () =>
    Response.json({ document: { path: 'plan (recovered).md' } }, { status: 201 }),
) {
  installDesktopBridgeStandIn({ windowKind: 'main' });
  const endpoint = createLocalEndpointStandIn();
  const created: { url: string; body: unknown }[] = [];
  installClients(
    createDesktopClients({
      cloudServer: CLOUD_SERVER,
      ...endpoint.inputs,
      async fetch(url, init) {
        const target = new URL(url);
        if (
          (target.port === '4310' || target.port === '4311') &&
          init.method === 'POST' &&
          target.pathname.endsWith('/documents')
        ) {
          const body: unknown = await new Request(url, init).json();
          created.push({ url, body });
          return createReply();
        }
        return endpoint.inputs.fetch(url, init);
      },
      backgroundHost: { status: async () => null, onStatus: () => () => undefined },
    }),
  );
  return created;
}

function showBrain(brainId: typeof ATLAS, name: string, creation: RecoveryDocumentCreation) {
  switchBrainScope({ brainPath: null });
  enterListedBrain({
    brain: { host: 'device', brainId },
    server: `http://127.0.0.1:${brainId === ATLAS ? 4310 : 4311}`,
    name,
    folder: `/Users/someone/${name}`,
  });
  const scope = { namespace: resolveStorageNamespace(), storageScope: brainStorageScope() };
  const unregister = registerRecoveryBrain(scope);
  setRecoveryDocumentCreation(scope, creation);
  return { scope, leave: unregister };
}

async function noticeOnAtlas(
  creation: RecoveryDocumentCreation,
  createReply?: () => Response | Promise<Response>,
) {
  const created = desktopWindow(createReply);
  const atlas = showBrain(ATLAS, 'Atlas', creation);
  const edit = await saveRecoveredEdit(atlas.scope, {
    docName: 'plan',
    branch: 'main',
    markdown: '# Typed on Atlas\n',
    reason: 'document-deleted',
    editorKind: 'markdown',
  });
  onTestFinished(async () => {
    for (const stored of await readRecoveredEdits(atlas.scope))
      await removeRecoveredEdit(atlas.scope, stored.id);
  });
  renderWithI18n(<BaseToaster />);
  showRecoveredEdit(atlas.scope, edit);
  await screen.findByRole('heading', {
    name: 'Unsent edits to plan were saved on this device because the document was deleted elsewhere.',
  });
  return { ...atlas, created };
}

const SAVES = { initialContent: true, editorOpenByteLimit: null } as const;

test('Download leads after a save refusal recommends it and the stored copy can still be saved', async () => {
  const originalUrl = location.href;
  const originalViewport = { width: innerWidth, height: innerHeight };
  onTestFinished(async () => {
    history.replaceState(null, '', originalUrl);
    await page.viewport(originalViewport.width, originalViewport.height);
  });
  await page.viewport(320, 800);
  let refused = false;
  const atlas = await noticeOnAtlas(SAVES, () => {
    if (refused)
      return Response.json({ document: { path: 'plan (recovered).md' } }, { status: 201 });
    refused = true;
    return Response.json(
      { defined: true, code: 'PAYLOAD_TOO_LARGE', message: 'Request exceeds the limit' },
      { status: 413 },
    );
  });
  onTestFinished(atlas.leave);
  const card = page.getByRole('dialog', { name: /^Unsent edits to plan/ });
  const buttons = card.getByRole('button');
  expect(buttons.elements().at(-1)?.textContent).toBe('Save as new document');
  const save = card.getByRole('button', { name: 'Save as new document' });
  await save.click();
  const refusal = page.getByRole('dialog', { name: /Download the recovery copy instead/ });
  await expect.element(refusal).toBeVisible();
  expect(buttons.elements().at(-1)?.textContent).toBe('Download recovery copy');
  expect((await readRecoveredEdits(atlas.scope)).map((copy) => copy.markdown)).toEqual([
    '# Typed on Atlas\n',
  ]);
  expect(save.element()).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  await expect.element(card).not.toBeInTheDocument();
  expect(await readRecoveredEdits(atlas.scope)).toEqual([]);
  expect(atlas.created).toHaveLength(2);
});

test('a copy being saved can be kept without reporting a failed discard', async () => {
  const request = Promise.withResolvers<Response>();
  const received = Promise.withResolvers<void>();
  const atlas = await noticeOnAtlas(SAVES, () => {
    received.resolve();
    return request.promise;
  });
  const refusal = () =>
    Response.json({ defined: true, code: 'FORBIDDEN', message: 'Refused' }, { status: 403 });
  onTestFinished(() => {
    request.resolve(refusal());
    atlas.leave();
  });
  const [original] = await readRecoveredEdits(atlas.scope);
  expect(original?.markdown).toBe('# Typed on Atlas\n');
  const card = page.getByRole('dialog', { name: /^Unsent edits to plan/ });
  await card.getByRole('button', { name: 'Save as new document' }).click();
  await received.promise;
  await card.getByRole('button', { name: 'Discard recovery copy' }).click();
  const question = page.getByRole('alertdialog');
  const keep = question.getByRole('button', { name: 'Keep copy' });
  await expect.element(keep).toHaveFocus();
  expect(
    question.getByRole('button', { name: 'Discard copy', exact: true }).element(),
  ).toBeDisabled();
  expect(question.element()).toHaveAccessibleDescription(/Saving/);
  await userEvent.keyboard('{Enter}');
  await expect.element(question).not.toBeInTheDocument();
  expect(await readRecoveredEdits(atlas.scope)).toEqual([
    {
      ...original,
      saveAttempt: {
        path: 'plan (recovered).md',
        idempotencyKey: expect.any(String),
        firstSentAt: expect.any(Number),
      },
    },
  ]);
  request.resolve(refusal());
  await expect
    .element(page.getByRole('dialog', { name: /Download the recovery copy instead/ }))
    .toBeVisible();
  await card.getByRole('button', { name: 'Discard recovery copy' }).click();
  await question.getByRole('button', { name: 'Discard copy', exact: true }).click();
  await expect.element(card).not.toBeInTheDocument();
  expect(await readRecoveredEdits(atlas.scope)).toEqual([]);
});

test('while another brain is shown, a recovered edit names its brain and offers no Save, and Save comes back when its brain is shown again', async () => {
  const originalUrl = location.href;
  onTestFinished(() => {
    history.replaceState(null, '', originalUrl);
  });
  const atlas = await noticeOnAtlas(SAVES);
  expect(screen.getByRole('button', { name: 'Save as new document' })).toBeTruthy();

  atlas.leave();
  showBrain(BINDER, 'Binder', SAVES);

  await expect
    .element(page.getByRole('dialog').getByRole('paragraph'))
    .toHaveTextContent('This copy is from Atlas. Open Atlas to save it as a new document.');
  expect(screen.queryByRole('button', { name: 'Save as new document' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Download recovery copy' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Discard recovery copy' })).toBeTruthy();

  const returned = showBrain(ATLAS, 'Atlas', SAVES);
  onTestFinished(returned.leave);

  expect(await screen.findByRole('button', { name: 'Save as new document' })).toBeTruthy();
  await expect.element(page.getByRole('dialog').getByRole('paragraph')).not.toBeInTheDocument();
  const card = page.getByRole('dialog', { name: /^Unsent edits to plan/ });
  await card.getByRole('button', { name: 'Save as new document' }).click();
  await expect.element(card).not.toBeInTheDocument();
  expect(await readRecoveredEdits(atlas.scope)).toEqual([]);
  expect(atlas.created).toEqual([
    {
      url: `http://127.0.0.1:4310/v1/brains/${ATLAS}/documents`,
      body: {
        path: 'plan (recovered).md',
        idempotencyKey: expect.any(String),
        content: '# Typed on Atlas\n',
      },
    },
  ]);
  await expect
    .element(page.getByRole('button', { name: 'Save as new document' }))
    .not.toBeInTheDocument();
});

test('while another brain is shown, a recovered edit its brain would not save only names that brain', async () => {
  const atlas = await noticeOnAtlas({ initialContent: false, editorOpenByteLimit: null });
  expect(screen.queryByRole('button', { name: 'Save as new document' })).toBeNull();

  atlas.leave();
  showBrain(BINDER, 'Binder', SAVES);

  await expect
    .element(page.getByRole('dialog').getByRole('paragraph'))
    .toHaveTextContent('This copy is from Atlas.');
  expect(screen.queryByRole('button', { name: 'Save as new document' })).toBeNull();
});
