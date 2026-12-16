import { MarkdownManager } from '@inkeep/openknowledge-core';
import { CLOUD_ASSET_LINK_WAIT_MS } from '@inkeep/openknowledge-core/desktop-bridge';
import { UploadCreateRequestSchema, type UploadFetch } from '@inkeep/openknowledge-core/uploads';
import { Editor, Extension, type JSONContent } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { setBrowserBrainEntryAccess } from '@/lib/brain-capabilities';
import { removeDaemonUpload } from '@/lib/daemon-upload-actions';
import {
  type DesktopCloudHost,
  installDesktopCloudHost,
} from '@/lib/desktop-cloud-host.test-helper';
import type { Notice } from '@/lib/toast';
import { setEditorDocName } from '../extensions/doc-context.ts';
import { sharedExtensions } from '../extensions/shared.ts';
import {
  completedUploadAnswer,
  createdUploadAnswer,
  createFields,
  localUploadIds,
  TEST_UPLOADS,
  testUploadClient,
  testUploadId,
  uploadRoute,
} from './cloud-lifecycle.test-helper.ts';
import {
  __resetCloudUploadQueueForTests,
  type CloudUploadQueue,
  createCloudUploadQueue,
} from './cloud-upload-queue.ts';
import { uploadDecorationPlugin } from './index.ts';

const failureNotices: string[] = [];

vi.mock('@/lib/toast', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/toast')>();
  return {
    ...actual,
    toast: {
      ...actual.toast,
      show: (notice: Notice) => {
        if (notice.tone === 'error') failureNotices.push(String(notice.title));
      },
    },
  };
});

const BRAIN_PATHNAME = '/projects/12345678-1234-4234-8234-123456789012';
const BYTES = new Uint8Array([0x00, 0xff, 0x19, 0x03, 0x06, 0x07, 0x08, 0x09]);
const DROPPED = 'parcel.dat';
const RULES = '<p>Northern coast</p><hr><hr><p>Southern coast</p>';
const PARAGRAPHS = '<p>Northern coast</p><p>Southern coast</p>';
const PREVIOUS = '<p><a href="parcel.dat">Previous</a></p>';

const uploadDecoration = Extension.create({
  name: 'imageUploadDecoration',
  addProseMirrorPlugins: () => [uploadDecorationPlugin],
});
const mdManager = new MarkdownManager({ extensions: sharedExtensions });
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

type DropSite = 'between two rules' | 'between two paragraphs' | 'inside a paragraph';

const SEED_FOR: Record<DropSite, string> = {
  'between two rules': RULES,
  'between two paragraphs': PARAGRAPHS,
  'inside a paragraph': PARAGRAPHS,
};

interface Page {
  readonly markdown: string;
  readonly doc: JSONContent;
}

interface LinkSpan {
  readonly from: number;
  readonly text: string;
  readonly href: string;
}

interface Point {
  readonly x: number;
  readonly y: number;
}

function pageOf(editor: Editor): Page {
  return { markdown: mdManager.serialize(editor.getJSON()), doc: editor.getJSON() };
}

function linksIn(editor: Editor): LinkSpan[] {
  const found: LinkSpan[] = [];
  editor.state.doc.descendants((node, pos) => {
    if (!node.isText) return true;
    const mark = node.marks.find((candidate) => candidate.type.name === 'link');
    if (mark) found.push({ from: pos, text: node.text ?? '', href: String(mark.attrs.href) });
    return true;
  });
  return found;
}

function mount(html: string): Editor {
  const host = document.createElement('div');
  host.style.width = '600px';
  document.body.appendChild(host);
  const editor = new Editor({
    element: host,
    extensions: [...sharedExtensions, uploadDecoration],
    content: html,
  });
  setEditorDocName(editor, 'docs/note.md');
  return editor;
}

const PEER = Symbol('peer');
const COLLABORATOR_EDIT = ' and the islands';

interface SharedPage {
  readonly editor: Editor;
  collaboratorAppends(text: string): void;
  collaboratorTypesAtEndOfLink(linkText: string, typed: string): void;
  collaboratorAddsParagraphAfter(blockText: string, text: string): void;
  collaboratorAddsParagraphAfterCard(text: string): void;
}

function textOf(block: unknown): string {
  if (!(block instanceof Y.XmlElement)) return '';
  const run = block.get(0);
  if (!(run instanceof Y.XmlText)) return '';
  return (run.toDelta() as { insert: string }[]).map((op) => op.insert).join('');
}

function paragraphHolding(blocks: Y.XmlFragment, text: string): number {
  for (let index = 0; index < blocks.length; index++) {
    if (textOf(blocks.get(index)).includes(text)) return index;
  }
  throw new Error(`no block holding ${text}`);
}

function mountShared(html: string): SharedPage {
  const ours = new Y.Doc();
  const theirs = new Y.Doc();
  ours.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin !== PEER) Y.applyUpdate(theirs, update, PEER);
  });
  theirs.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin !== PEER) Y.applyUpdate(ours, update, PEER);
  });
  const host = document.createElement('div');
  host.style.width = '600px';
  document.body.appendChild(host);
  const editor = new Editor({
    element: host,
    extensions: [
      ...sharedExtensions,
      Collaboration.configure({ document: ours }),
      uploadDecoration,
    ],
  });
  setEditorDocName(editor, 'docs/note.md');
  editor.commands.setContent(html);
  return {
    editor,
    collaboratorAppends: (text) => {
      const blocks = theirs.getXmlFragment('default');
      const last = blocks.get(blocks.length - 1);
      if (!(last instanceof Y.XmlElement)) throw new Error('expected a last block');
      const run = last.get(0);
      if (!(run instanceof Y.XmlText)) throw new Error('expected text in the last block');
      run.insert(run.length, text);
    },
    collaboratorTypesAtEndOfLink: (linkText, typed) => {
      const blocks = theirs.getXmlFragment('default');
      const block = blocks.get(paragraphHolding(blocks, linkText));
      if (!(block instanceof Y.XmlElement)) throw new Error('expected a paragraph');
      const run = block.get(0);
      if (!(run instanceof Y.XmlText)) throw new Error('expected text in the paragraph');
      let index = 0;
      for (const op of run.toDelta() as { insert: string; attributes?: object }[]) {
        index += op.insert.length;
        if (op.insert === linkText) {
          run.insert(index, typed, op.attributes);
          return;
        }
      }
      throw new Error(`no text run ${linkText}`);
    },
    collaboratorAddsParagraphAfter: (blockText, text) => {
      const blocks = theirs.getXmlFragment('default');
      const paragraph = new Y.XmlElement('paragraph');
      paragraph.insert(0, [new Y.XmlText(text)]);
      blocks.insert(paragraphHolding(blocks, blockText) + 1, [paragraph]);
    },
    collaboratorAddsParagraphAfterCard: (text) => {
      const blocks = theirs.getXmlFragment('default');
      const paragraph = new Y.XmlElement('paragraph');
      paragraph.insert(0, [new Y.XmlText(text)]);
      const card = blocks
        .toArray()
        .findIndex((block) => block instanceof Y.XmlElement && block.nodeName === 'jsxComponent');
      if (card === -1) throw new Error('expected a card in the page');
      blocks.insert(card + 1, [paragraph]);
    },
  };
}

function between(first: Element | undefined, second: Element | undefined): Point {
  if (!first || !second) throw new Error('expected two neighbouring blocks');
  const above = first.getBoundingClientRect();
  const below = second.getBoundingClientRect();
  return { x: above.left + 20, y: (above.bottom + below.top) / 2 };
}

function insideText(editor: Editor, text: string, offset: number): Point {
  const walker = document.createTreeWalker(editor.view.dom, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const content = node.textContent ?? '';
    const at = content.indexOf(text);
    if (at === -1) continue;
    const range = document.createRange();
    range.setStart(node, at + offset);
    range.setEnd(node, at + offset + 1);
    const box = range.getBoundingClientRect();
    return { x: box.left + 1, y: box.top + box.height / 2 };
  }
  throw new Error(`no text ${text} in the page`);
}

function pointFor(editor: Editor, site: DropSite): Point {
  const dom = editor.view.dom;
  if (site === 'between two rules') {
    const [first, second] = [...dom.querySelectorAll('hr')];
    return between(first, second);
  }
  if (site === 'between two paragraphs') {
    const paragraphs = [...dom.querySelectorAll('p')];
    return between(paragraphs.at(-2), paragraphs.at(-1));
  }
  return insideText(editor, 'Northern coast', 4);
}

function depthAt(editor: Editor, at: Point): number {
  const hit = editor.view.posAtCoords({ left: at.x, top: at.y });
  if (hit === null) throw new Error('the drop point is outside the editor');
  return editor.state.doc.resolve(hit.pos).depth;
}

function dropFile(editor: Editor, at: Point, name = DROPPED): void {
  const transfer = new DataTransfer();
  transfer.items.add(new File([BYTES], name, { type: 'application/octet-stream' }));
  editor.view.dom.dispatchEvent(
    new DragEvent('drop', {
      bubbles: true,
      cancelable: true,
      dataTransfer: transfer,
      clientX: at.x,
      clientY: at.y,
    }),
  );
}

async function dropAt(editor: Editor, site: DropSite, name = DROPPED): Promise<void> {
  const at = pointFor(editor, site);
  expect(depthAt(editor, at)).toBe(site === 'inside a paragraph' ? 1 : 0);
  const linksBefore = linksIn(editor).length;
  dropFile(editor, at, name);
  await vi.waitFor(() => expect(linksIn(editor)).toHaveLength(linksBefore + 1));
}

function problem(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify({ ...body, status }), {
    status,
    headers: { 'content-type': 'application/problem+json' },
  });
}

const secretRefusal = () =>
  problem(409, {
    type: 'urn:openknowledge:error:asset-name-refused',
    title: 'The file name cannot be used in the destination folder.',
    nameReason: 'secret_path',
  });

const uploadGone = () =>
  problem(404, { type: 'urn:openknowledge:error:upload-not-found', title: 'Upload not found' });

interface Cloud {
  readonly fetch: UploadFetch;
  readonly routes: string[];
  partAnswer: (uploadId: string) => Promise<Response | undefined>;
}

function cloudNaming(pathOfCreate: (count: number) => string): Cloud {
  let creates = 0;
  const byKey = new Map<string, unknown>();
  const paths = new Map<string, string>();
  const bytes = new Map<string, Uint8Array>();
  const cloud: Cloud = {
    routes: [],
    partAnswer: async () => undefined,
    fetch: async (input, init) => {
      const url = new URL(localUploadIds(String(input)), 'https://project.test');
      cloud.routes.push(localUploadIds(uploadRoute(input, init)));
      if (init.method === 'POST' && url.pathname === TEST_UPLOADS) {
        const { request: fields, control } = createFields(init);
        const request = UploadCreateRequestSchema.parse(fields);
        const key = typeof control.idempotencyKey === 'string' ? control.idempotencyKey : null;
        if (key !== null && byKey.has(key)) return Response.json(byKey.get(key), { status: 201 });
        creates++;
        const id = `u${creates}`;
        const path = pathOfCreate(creates);
        paths.set(id, path);
        const answer = createdUploadAnswer(testUploadId(id), {
          path,
          name: path.split('/').pop() ?? path,
          size: request.size,
        });
        if (key !== null) byKey.set(key, answer);
        return Response.json(answer, { status: 201 });
      }
      const part = new RegExp(`^${TEST_UPLOADS}/(u\\d+)/parts/1$`).exec(url.pathname);
      if (init.method === 'PUT' && part) {
        const id = part[1] ?? '';
        const scripted = await cloud.partAnswer(id);
        if (scripted !== undefined) return scripted;
        const body = new Uint8Array(init.body as Uint8Array);
        bytes.set(id, body);
        return Response.json({ partNumber: 1, size: body.byteLength });
      }
      const complete = new RegExp(`^${TEST_UPLOADS}/(u\\d+)/complete$`).exec(url.pathname);
      if (init.method === 'POST' && complete) {
        const id = complete[1] ?? '';
        const path = paths.get(id) ?? '';
        const body = bytes.get(id) ?? new Uint8Array();
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', body)).toHex();
        return Response.json(
          completedUploadAnswer(testUploadId(id), {
            path,
            name: path.split('/').pop() ?? path,
            size: body.byteLength,
            digest: { kind: 'sha256', value: digest },
          }),
        );
      }
      if (init.method === 'DELETE') return Response.json({ uploadId: 'u1', status: 'uploading' });
      return new Response('unexpected', { status: 500 });
    },
  };
  return cloud;
}

interface Network {
  readonly queue: CloudUploadQueue;
  reachable: boolean;
  goOnline(): void;
}

function installQueue(cloud: Cloud): Network {
  const listeners = new Set<() => void>();
  const network: Network = {
    reachable: true,
    goOnline: () => {
      network.reachable = true;
      for (const listener of listeners) listener();
    },
    queue: createCloudUploadQueue({
      client: testUploadClient((input, init) =>
        network.reachable
          ? cloud.fetch(input, init)
          : Promise.reject(new TypeError('Failed to fetch')),
      ),
      sleep: async () => undefined,
      connectivity: {
        isOnline: () => network.reachable,
        onOnline: (listener) => {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
      },
    }),
  };
  __resetCloudUploadQueueForTests(network.queue);
  return network;
}

function renamedOnResume(): { cloud: Cloud; network: Network } {
  const cloud = cloudNaming((count) => (count === 1 ? `docs/${DROPPED}` : 'docs/parcel-1.dat'));
  const network = installQueue(cloud);
  let lost = false;
  cloud.partAnswer = async (id) => {
    if (id !== 'u1') return undefined;
    if (lost) return uploadGone();
    lost = true;
    network.reachable = false;
    throw new TypeError('Failed to fetch');
  };
  return { cloud, network };
}

async function resumeUnderNewName(network: Network): Promise<void> {
  await vi.waitFor(() =>
    expect(network.queue.jobForPath(`docs/${DROPPED}`)?.phase.kind).toBe('waiting'),
  );
  network.goOnline();
}

interface HeldPart {
  readonly sent: Promise<void>;
  refuse(): void;
}

function partRefusedOnRelease(cloud: Cloud): HeldPart {
  const sent = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  cloud.partAnswer = async () => {
    sent.resolve();
    await answer.promise;
    return secretRefusal();
  };
  return { sent: sent.promise, refuse: () => answer.resolve() };
}

function dragSelection(editor: Editor, from: number, to: number, release: Point): void {
  editor.commands.setTextSelection({ from, to });
  const grab = insideText(editor, DROPPED, 3);
  const transfer = new DataTransfer();
  for (const [type, at] of [
    ['dragstart', grab],
    ['drop', release],
  ] as const) {
    editor.view.dom.dispatchEvent(
      new DragEvent(type, {
        bubbles: true,
        cancelable: true,
        dataTransfer: transfer,
        clientX: at.x,
        clientY: at.y,
      }),
    );
  }
  editor.view.dom.dispatchEvent(
    new DragEvent('dragend', { bubbles: true, dataTransfer: transfer }),
  );
}

function droppedLink(editor: Editor): LinkSpan {
  const dropped = linksIn(editor).find((link) => link.text === DROPPED);
  if (dropped === undefined) throw new Error('expected the dropped link in the page');
  return dropped;
}

async function untilFailureShown(): Promise<void> {
  await vi.waitFor(() => expect(failureNotices).toHaveLength(1));
}

beforeEach(() => {
  failureNotices.length = 0;
  window.history.replaceState(null, '', `${BRAIN_PATHNAME}#/docs/note.md`);
  setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
});

afterEach(() => {
  setBrowserBrainEntryAccess(null);
  __resetCloudUploadQueueForTests();
  window.history.replaceState(null, '', '/');
  document.body.innerHTML = '';
});

describe('a dropped file linked in the page while it uploads to the Cloud', () => {
  test.each(['between two rules', 'between two paragraphs', 'inside a paragraph'] as const)(
    'dropped %s, its link follows the new name the Cloud stores it under',
    async (site) => {
      const { cloud, network } = renamedOnResume();
      const editor = mount(SEED_FOR[site]);

      await dropAt(editor, site);
      await resumeUnderNewName(network);
      await vi.waitFor(() =>
        expect(network.queue.jobForPath('docs/parcel-1.dat')?.phase.kind).toBe('done'),
      );
      await tick();

      expect(cloud.routes).toContain(`POST ${TEST_UPLOADS}/u2/complete`);
      expect(linksIn(editor).map((link) => link.href)).toEqual(['parcel-1.dat']);
      expect(pageOf(editor).markdown).toContain('](parcel-1.dat)');
      expect(failureNotices).toEqual([]);
      editor.destroy();
    },
  );

  test.each([
    ['between two rules', 'no other link'],
    ['between two rules', 'an earlier link to the same file'],
    ['between two paragraphs', 'no other link'],
    ['between two paragraphs', 'an earlier link to the same file'],
    ['inside a paragraph', 'no other link'],
    ['inside a paragraph', 'an earlier link to the same file'],
  ] as const)(
    'dropped %s on a page with %s, a refused upload leaves the page exactly as it was before the drop',
    async (site, earlier) => {
      const cloud = cloudNaming(() => `docs/${DROPPED}`);
      installQueue(cloud);
      const part = partRefusedOnRelease(cloud);
      const editor = mount(`${earlier === 'no other link' ? '' : PREVIOUS}${SEED_FOR[site]}`);
      const before = pageOf(editor);

      await dropAt(editor, site);
      await part.sent;
      part.refuse();
      await untilFailureShown();

      expect(pageOf(editor)).toEqual(before);
      editor.destroy();
    },
  );

  test('a refused upload whose new link the user already deleted keeps an earlier link to the same file', async () => {
    const cloud = cloudNaming(() => `docs/${DROPPED}`);
    installQueue(cloud);
    const part = partRefusedOnRelease(cloud);
    const editor = mount(`${PREVIOUS}${PARAGRAPHS}`);

    await dropAt(editor, 'inside a paragraph');
    await part.sent;
    const dropped = droppedLink(editor);
    editor.commands.deleteRange({ from: dropped.from, to: dropped.from + dropped.text.length });
    const edited = pageOf(editor);
    expect(edited.markdown).toContain('[Previous](parcel.dat)');
    part.refuse();
    await untilFailureShown();

    expect(pageOf(editor)).toEqual(edited);
    editor.destroy();
  });

  test('a refused upload whose new link the user dragged into another paragraph leaves the page as it was, keeping an earlier link to the same file', async () => {
    const cloud = cloudNaming(() => `docs/${DROPPED}`);
    installQueue(cloud);
    const part = partRefusedOnRelease(cloud);
    const editor = mount(`${PREVIOUS}${PARAGRAPHS}`);
    const before = pageOf(editor);

    await dropAt(editor, 'inside a paragraph');
    await part.sent;
    const dropped = droppedLink(editor);
    dragSelection(
      editor,
      dropped.from,
      dropped.from + DROPPED.length,
      insideText(editor, 'Southern coast', 4),
    );
    expect(pageOf(editor).markdown).toContain(`Sout[${DROPPED}](${DROPPED})hern coast`);
    expect(pageOf(editor).markdown).toContain('Northern coast');
    part.refuse();
    await untilFailureShown();

    expect(pageOf(editor)).toEqual(before);
    editor.destroy();
  });

  test('a refused upload whose new link the user dragged into another paragraph with the words around it removes only the link, keeping the moved words', async () => {
    const cloud = cloudNaming(() => `docs/${DROPPED}`);
    installQueue(cloud);
    const part = partRefusedOnRelease(cloud);
    const editor = mount(`${PREVIOUS}${PARAGRAPHS}`);

    await dropAt(editor, 'inside a paragraph');
    await part.sent;
    const dropped = droppedLink(editor);
    dragSelection(
      editor,
      dropped.from,
      dropped.from + DROPPED.length + 2,
      insideText(editor, 'Southern coast', 4),
    );
    expect(pageOf(editor).markdown).toContain(`Sout[${DROPPED}](${DROPPED})Nohern coast`);
    part.refuse();
    await untilFailureShown();

    expect(pageOf(editor)).toEqual(
      pageFrom(`${PREVIOUS}<p>rthern coast</p><p>SoutNohern coast</p>`),
    );
    editor.destroy();
  });

  test('a refused upload whose new link the user dragged with an identical earlier link removes only its own link', async () => {
    const cloud = cloudNaming(() => `docs/${DROPPED}`);
    installQueue(cloud);
    const part = partRefusedOnRelease(cloud);
    const editor = mount(
      `<p><a href="${DROPPED}">${DROPPED}</a> Northern coast</p><p>Southern coast</p>`,
    );

    await dropAt(editor, 'inside a paragraph');
    await part.sent;
    const [earlier, dropped] = linksIn(editor);
    if (earlier === undefined || dropped === undefined) throw new Error('expected two links');
    dragSelection(
      editor,
      earlier.from,
      dropped.from + DROPPED.length,
      insideText(editor, 'Southern coast', 4),
    );
    expect(pageOf(editor).markdown).toContain(
      `Sout[${DROPPED}](${DROPPED}) Nort[${DROPPED}](${DROPPED})hern coast`,
    );
    part.refuse();
    await untilFailureShown();

    expect(pageOf(editor)).toEqual(
      pageFrom(`<p>hern coast</p><p>Sout<a href="${DROPPED}">${DROPPED}</a> Northern coast</p>`),
    );
    editor.destroy();
  });

  test('a refused upload of a file whose name holds an emoji leaves the page as it was before the drop', async () => {
    const name = '📄parcel.dat';
    const cloud = cloudNaming(() => `docs/${name}`);
    installQueue(cloud);
    const part = partRefusedOnRelease(cloud);
    const editor = mount(`${PREVIOUS}${RULES}`);
    const before = pageOf(editor);

    await dropAt(editor, 'between two rules', name);
    expect(linksIn(editor).map((link) => link.text)).toEqual(['Previous', name]);
    await part.sent;
    part.refuse();
    await untilFailureShown();

    expect(pageOf(editor)).toEqual(before);
    editor.destroy();
  });

  test('a refused upload dropped inside the text of an earlier link to the same file leaves that link and its neighbours as they were', async () => {
    const cloud = cloudNaming(() => `docs/${DROPPED}`);
    installQueue(cloud);
    const part = partRefusedOnRelease(cloud);
    const editor = mount(`${PREVIOUS}${PARAGRAPHS}`);
    const before = pageOf(editor);
    const at = insideText(editor, 'Previous', 4);
    expect(depthAt(editor, at)).toBe(1);

    dropFile(editor, at);
    await vi.waitFor(() => expect(editor.state.doc.textContent).toContain(`Prev${DROPPED}ious`));
    await part.sent;
    part.refuse();
    await untilFailureShown();

    expect(pageOf(editor)).toEqual(before);
    editor.destroy();
  });

  test('a drop between two rules stored under a new name and then refused leaves an earlier link to that new name in place', async () => {
    const { cloud, network } = renamedOnResume();
    const resumed = cloud.partAnswer;
    cloud.partAnswer = async (id) => (id === 'u2' ? secretRefusal() : resumed(id));
    const editor = mount(`<p><a href="parcel-1.dat">Earlier</a></p>${RULES}`);
    const before = pageOf(editor);

    await dropAt(editor, 'between two rules');
    await resumeUnderNewName(network);
    await untilFailureShown();

    expect(cloud.routes).toContain(`PUT ${TEST_UPLOADS}/u2/parts/1`);
    expect(pageOf(editor)).toEqual(before);
    editor.destroy();
  });

  test('cancelling a drop between two rules leaves the page as it was, keeping an earlier link to the same file', async () => {
    const cloud = cloudNaming(() => `docs/${DROPPED}`);
    const { queue } = installQueue(cloud);
    const part = partRefusedOnRelease(cloud);
    const editor = mount(`${PREVIOUS}${RULES}`);
    const before = pageOf(editor);

    await dropAt(editor, 'between two rules');
    await part.sent;
    const job = queue.jobForPath(`docs/${DROPPED}`);
    if (job === undefined) throw new Error('expected an uploading job');
    queue.cancel(job.id);

    expect(pageOf(editor)).toEqual(before);
    part.refuse();
    await vi.waitFor(() => expect(queue.hasPending()).toBe(false));
    editor.destroy();
  });
});

async function typeInDroppedLink(editor: Editor, offset: number, keys: string): Promise<void> {
  const dropped = droppedLink(editor);
  editor.view.focus();
  editor.commands.setTextSelection(dropped.from + offset);
  await vi.waitFor(() => expect(document.activeElement).toBe(editor.view.dom));
  expect(editor.state.selection.from).toBe(dropped.from + offset);
  await userEvent.keyboard(keys);
}

function pageFrom(html: string): Page {
  const editor = mount(html);
  const page = pageOf(editor);
  editor.destroy();
  return page;
}

describe('a dropped file whose link text someone edits while it uploads to the Cloud', () => {
  test('dropped between two rules, a refused upload keeps the edited text as plain text in its own paragraph', async () => {
    const cloud = cloudNaming(() => `docs/${DROPPED}`);
    installQueue(cloud);
    const part = partRefusedOnRelease(cloud);
    const editor = mount(`${PREVIOUS}${RULES}`);

    await dropAt(editor, 'between two rules');
    await part.sent;
    await typeInDroppedLink(editor, 1, 'NEW');
    expect(linksIn(editor).map((link) => link.text)).toEqual(['Previous', 'pNEWarcel.dat']);
    part.refuse();
    await untilFailureShown();

    expect(pageOf(editor)).toEqual(
      pageFrom(`${PREVIOUS}<p>Northern coast</p><hr><p>pNEWarcel.dat</p><hr><p>Southern coast</p>`),
    );
    editor.destroy();
  });

  test('dropped inside a paragraph, a refused upload keeps the edited text as plain text where the link was', async () => {
    const cloud = cloudNaming(() => `docs/${DROPPED}`);
    installQueue(cloud);
    const part = partRefusedOnRelease(cloud);
    const editor = mount(`${PREVIOUS}${PARAGRAPHS}`);
    const before = pageOf(editor);

    await dropAt(editor, 'inside a paragraph');
    await part.sent;
    await typeInDroppedLink(editor, 1, 'NEW');
    part.refuse();
    await untilFailureShown();

    expect(linksIn(editor).map((link) => link.text)).toEqual(['Previous']);
    const after = pageOf(editor).markdown;
    expect(after).toContain('pNEWarcel.dat');
    expect(after.replace('pNEWarcel.dat', '')).toBe(before.markdown);
    editor.destroy();
  });

  test('a refused upload whose link text the user only shortened leaves the page as it was before the drop', async () => {
    const cloud = cloudNaming(() => `docs/${DROPPED}`);
    installQueue(cloud);
    const part = partRefusedOnRelease(cloud);
    const editor = mount(`${PREVIOUS}${RULES}`);
    const before = pageOf(editor);

    await dropAt(editor, 'between two rules');
    await part.sent;
    await typeInDroppedLink(editor, DROPPED.length, '{Backspace}{Backspace}{Backspace}{Backspace}');
    expect(linksIn(editor).map((link) => link.text)).toEqual(['Previous', 'parcel']);
    part.refuse();
    await untilFailureShown();

    expect(pageOf(editor)).toEqual(before);
    editor.destroy();
  });

  test('dropped between two rules, a refused upload keeps text typed at the start of its link as plain text in its own paragraph', async () => {
    const cloud = cloudNaming(() => `docs/${DROPPED}`);
    installQueue(cloud);
    const part = partRefusedOnRelease(cloud);
    const editor = mount(`${PREVIOUS}${RULES}`);

    await dropAt(editor, 'between two rules');
    await part.sent;
    await typeInDroppedLink(editor, 0, 'my ');
    expect(linksIn(editor).map((link) => link.text)).toEqual(['Previous', 'my parcel.dat']);
    part.refuse();
    await untilFailureShown();

    expect(pageOf(editor)).toEqual(
      pageFrom(`${PREVIOUS}<p>Northern coast</p><hr><p>my parcel.dat</p><hr><p>Southern coast</p>`),
    );
    editor.destroy();
  });

  test('a refused upload keeps text typed at the end of its link as plain text, with the link text before it', async () => {
    const cloud = cloudNaming(() => `docs/${DROPPED}`);
    installQueue(cloud);
    const part = partRefusedOnRelease(cloud);
    const editor = mount(`${PREVIOUS}${PARAGRAPHS}`);
    const before = pageOf(editor);

    await dropAt(editor, 'inside a paragraph');
    await part.sent;
    await typeInDroppedLink(editor, DROPPED.length, ' v2');
    expect(linksIn(editor).map((link) => link.text)).toEqual(['Previous', 'parcel.dat v2']);
    part.refuse();
    await untilFailureShown();

    expect(linksIn(editor).map((link) => link.text)).toEqual(['Previous']);
    const after = pageOf(editor).markdown;
    expect(after).toContain('parcel.dat v2');
    expect(after.replace('parcel.dat v2', '')).toBe(before.markdown);
    editor.destroy();
  });

  test('text typed at the end of the link follows the new name the Cloud stores it under, with the rest of the link', async () => {
    const { network } = renamedOnResume();
    const editor = mount(PARAGRAPHS);

    await dropAt(editor, 'inside a paragraph');
    await vi.waitFor(() =>
      expect(network.queue.jobForPath(`docs/${DROPPED}`)?.phase.kind).toBe('waiting'),
    );
    await typeInDroppedLink(editor, DROPPED.length, ' v2');
    network.goOnline();
    await vi.waitFor(() =>
      expect(network.queue.jobForPath('docs/parcel-1.dat')?.phase.kind).toBe('done'),
    );
    await tick();

    expect(linksIn(editor)).toEqual([
      expect.objectContaining({ text: 'parcel.dat v2', href: 'parcel-1.dat' }),
    ]);
    editor.destroy();
  });
});

describe('a dropped file a Desktop cloud window hands to the folder daemon', () => {
  let host: DesktopCloudHost;

  beforeEach(() => {
    vi.stubGlobal('fetch', async () => new Response('unexpected', { status: 500 }));
  });

  afterEach(() => {
    host.uninstall();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  test('Remove on a drop between two rules leaves the page as it was, keeping an earlier link to the same file', async () => {
    host = installDesktopCloudHost({ bound: true });
    host.answer(() => {
      setTimeout(() =>
        host.emit({
          kind: 'created',
          root: 'folder',
          relPath: `docs/${DROPPED}`,
          reservedPath: `docs/${DROPPED}`,
          uploadId: 'u1',
          deduped: false,
        }),
      );
      return { ok: true, path: `docs/${DROPPED}`, deduped: false };
    });
    const editor = mount(`${PREVIOUS}${RULES}`);
    const before = pageOf(editor);

    await dropAt(editor, 'between two rules');
    host.emit({
      kind: 'status',
      root: 'folder',
      relPath: `docs/${DROPPED}`,
      status: { kind: 'held', reason: 'name-refused' },
    });
    await removeDaemonUpload(`docs/${DROPPED}`);

    expect(host.removes).toEqual([`docs/${DROPPED}`]);
    expect(pageOf(editor)).toEqual(before);
    editor.destroy();
  });

  test('a drop between two rules linked at its local path follows the different name the daemon’s create reserves', async () => {
    host = installDesktopCloudHost({ bound: true });
    host.answer({ ok: true, path: `docs/${DROPPED}`, deduped: false });
    const editor = mount(RULES);
    const at = pointFor(editor, 'between two rules');
    expect(depthAt(editor, at)).toBe(0);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    dropFile(editor, at);
    await vi.waitFor(() => expect(host.statusListenerCount()).toBe(1));
    await vi.advanceTimersByTimeAsync(CLOUD_ASSET_LINK_WAIT_MS);
    await vi.waitFor(() => expect(linksIn(editor)).toHaveLength(1));
    expect(linksIn(editor).map((link) => link.href)).toEqual([DROPPED]);
    host.emit({
      kind: 'created',
      root: 'folder',
      relPath: `docs/${DROPPED}`,
      reservedPath: 'docs/parcel-1.dat',
      uploadId: 'u1',
      deduped: false,
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(linksIn(editor).map((link) => link.href)).toEqual(['parcel-1.dat']);
    editor.destroy();
  });
});

describe('a dropped file linked in a shared page while a collaborator edits it', () => {
  test('dropped inside a paragraph, its link follows the new name the Cloud stores it under', async () => {
    const { cloud, network } = renamedOnResume();
    const { editor, collaboratorAppends } = mountShared(PARAGRAPHS);

    await dropAt(editor, 'inside a paragraph');
    collaboratorAppends(COLLABORATOR_EDIT);
    expect(editor.state.doc.textContent).toContain(`Southern coast${COLLABORATOR_EDIT}`);
    await resumeUnderNewName(network);
    await vi.waitFor(() =>
      expect(network.queue.jobForPath('docs/parcel-1.dat')?.phase.kind).toBe('done'),
    );
    await tick();

    expect(cloud.routes).toContain(`POST ${TEST_UPLOADS}/u2/complete`);
    expect(linksIn(editor).map((link) => link.href)).toEqual(['parcel-1.dat']);
    editor.destroy();
  });

  test.each([
    ['inside a paragraph', PARAGRAPHS],
    ['between two rules', `${PREVIOUS}${RULES}`],
  ] as const)(
    'dropped %s, a refused upload removes only its own link and keeps the collaborator’s edit',
    async (site, seed) => {
      const cloud = cloudNaming(() => `docs/${DROPPED}`);
      installQueue(cloud);
      const part = partRefusedOnRelease(cloud);
      const { editor, collaboratorAppends } = mountShared(seed);
      const before = pageOf(editor).markdown;

      await dropAt(editor, site);
      await part.sent;
      collaboratorAppends(COLLABORATOR_EDIT);
      expect(editor.state.doc.textContent).toContain(`Southern coast${COLLABORATOR_EDIT}`);
      part.refuse();
      await untilFailureShown();

      expect(pageOf(editor).markdown).toBe(
        before.replace('Southern coast', `Southern coast${COLLABORATOR_EDIT}`),
      );
      editor.destroy();
    },
  );

  test('a refused upload whose link the user typed at the end of just before a collaborator’s edit keeps the typed text as plain text', async () => {
    const cloud = cloudNaming(() => `docs/${DROPPED}`);
    installQueue(cloud);
    const part = partRefusedOnRelease(cloud);
    const { editor, collaboratorAppends } = mountShared(PARAGRAPHS);
    const before = pageOf(editor).markdown;

    await dropAt(editor, 'inside a paragraph');
    await part.sent;
    await typeInDroppedLink(editor, DROPPED.length, ' v2');
    collaboratorAppends(COLLABORATOR_EDIT);
    expect(editor.state.doc.textContent).toContain(`Southern coast${COLLABORATOR_EDIT}`);
    part.refuse();
    await untilFailureShown();

    expect(linksIn(editor)).toEqual([]);
    const after = pageOf(editor).markdown;
    expect(after).toContain('parcel.dat v2');
    expect(after.replace('parcel.dat v2', '')).toBe(
      before.replace('Southern coast', `Southern coast${COLLABORATOR_EDIT}`),
    );
    editor.destroy();
  });

  test('a refused upload whose link the user dragged into another paragraph just before a collaborator’s edit removes only that link', async () => {
    const cloud = cloudNaming(() => `docs/${DROPPED}`);
    installQueue(cloud);
    const part = partRefusedOnRelease(cloud);
    const { editor, collaboratorAppends } = mountShared(PARAGRAPHS);
    const before = pageOf(editor).markdown;

    await dropAt(editor, 'inside a paragraph');
    await part.sent;
    const dropped = droppedLink(editor);
    dragSelection(
      editor,
      dropped.from,
      dropped.from + DROPPED.length,
      insideText(editor, 'Southern coast', 4),
    );
    expect(pageOf(editor).markdown).toContain(`Sout[${DROPPED}](${DROPPED})hern coast`);
    collaboratorAppends(COLLABORATOR_EDIT);
    expect(editor.state.doc.textContent).toContain(`hern coast${COLLABORATOR_EDIT}`);
    part.refuse();
    await untilFailureShown();

    expect(pageOf(editor).markdown).toBe(
      before.replace('Southern coast', `Southern coast${COLLABORATOR_EDIT}`),
    );
    editor.destroy();
  });

  test('a refused upload keeps text a collaborator typed at the end of its link as plain text', async () => {
    const cloud = cloudNaming(() => `docs/${DROPPED}`);
    installQueue(cloud);
    const part = partRefusedOnRelease(cloud);
    const { editor, collaboratorTypesAtEndOfLink } = mountShared(PARAGRAPHS);
    const before = pageOf(editor).markdown;

    await dropAt(editor, 'inside a paragraph');
    await part.sent;
    collaboratorTypesAtEndOfLink(DROPPED, ' v2');
    expect(linksIn(editor).map((link) => link.text)).toEqual(['parcel.dat v2']);
    part.refuse();
    await untilFailureShown();

    expect(linksIn(editor)).toEqual([]);
    const after = pageOf(editor).markdown;
    expect(after).toContain('parcel.dat v2');
    expect(after.replace('parcel.dat v2', '')).toBe(before);
    editor.destroy();
  });

  test('dropped between two rules, a refused image upload keeps a paragraph a collaborator added right after its card', async () => {
    const cloud = cloudNaming(() => 'docs/photo.png');
    installQueue(cloud);
    const part = partRefusedOnRelease(cloud);
    const { editor, collaboratorAddsParagraphAfterCard } = mountShared(RULES);

    dropFile(editor, pointFor(editor, 'between two rules'), 'photo.png');
    await vi.waitFor(() =>
      expect(editor.getJSON().content).toContainEqual(
        expect.objectContaining({ type: 'jsxComponent' }),
      ),
    );
    await part.sent;
    collaboratorAddsParagraphAfterCard('From the islands');
    expect(editor.state.doc.textContent).toContain('From the islands');
    part.refuse();
    await untilFailureShown();

    expect(pageOf(editor).markdown).toBe(
      pageFrom('<p>Northern coast</p><hr><p>From the islands</p><hr><p>Southern coast</p>')
        .markdown,
    );
    editor.destroy();
  });

  test('dropped between two rules, a refused upload leaves no empty paragraph when a collaborator adds one right after its own', async () => {
    const cloud = cloudNaming(() => `docs/${DROPPED}`);
    installQueue(cloud);
    const part = partRefusedOnRelease(cloud);
    const { editor, collaboratorAddsParagraphAfter } = mountShared(`${PREVIOUS}${RULES}`);

    await dropAt(editor, 'between two rules');
    await part.sent;
    collaboratorAddsParagraphAfter(DROPPED, 'From the islands');
    expect(editor.state.doc.textContent).toContain(`${DROPPED}From the islands`);
    part.refuse();
    await untilFailureShown();

    expect(pageOf(editor).markdown).toBe(
      pageFrom(
        `${PREVIOUS}<p>Northern coast</p><hr><p>From the islands</p><hr><p>Southern coast</p>`,
      ).markdown,
    );
    editor.destroy();
  });
});
