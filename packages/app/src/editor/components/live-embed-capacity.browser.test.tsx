import { sharedExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { act } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type * as Y from 'yjs';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { CollaborationSession } from '@/lib/collaboration-session';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';

const live = vi.hoisted(() => {
  class FakeProvider {
    static instances: FakeProvider[] = [];
    readonly name: string;
    readonly document: Y.Doc;
    readonly awareness = null;
    private readonly listeners = new Map<string, (() => void)[]>();

    constructor(configuration: { name: string; document: Y.Doc }) {
      this.name = configuration.name;
      this.document = configuration.document;
      FakeProvider.instances.push(this);
    }

    on(event: string, listener: () => void) {
      this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    }

    emitSynced() {
      for (const listener of this.listeners.get('synced') ?? []) listener();
    }

    destroy() {}
  }
  const session = { id: 'capacity-session' } as unknown as CollaborationSession;
  return { FakeProvider, session };
});

vi.mock('@/lib/collaboration-session-context', () => ({
  useCollaborationSession: () => live.session,
}));
vi.mock('@/lib/managed-collaboration-provider', () => ({
  createCollaborationProvider: (configuration: { name: string; document: Y.Doc }) =>
    new live.FakeProvider(configuration),
  manageCollaborationProvider: () => ({ suspended: false, dispose: () => {} }),
}));
vi.mock('@excalidraw/excalidraw', () => ({
  exportToSvg: async () => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('width', '640');
    svg.setAttribute('height', '480');
    return svg;
  },
  restoreElements: (elements: unknown) => elements ?? [],
  restoreAppState: () => ({}),
}));

const { acquireLiveDocProvider, disposeLiveDocPool, LIVE_DOC_POOL_MAX, releaseLiveDocProvider } =
  await import('./live-doc-pool.ts');
const { ExcalidrawEmbed } = await import('./ExcalidrawEmbed');
const { Mirror } = await import('./Mirror');
const { JsxComponentHostProvider } = await import('./jsx-host-context');
const { DocumentEditsContext } = await import('../document-access');

const BOARD_SCENE = JSON.stringify({ type: 'excalidraw', elements: [{ id: 'a' }], appState: {} });
const MIRROR_SOURCE = '<MirrorSource name="status">\n\nShipping on Friday.\n\n</MirrorSource>\n';

const POOL_LIMIT_SENTENCE = `Across your open documents, boards and mirrors can load from up to ${LIVE_DOC_POOL_MAX} different files.`;

function inDocument(editable: boolean, children: ReactNode) {
  const editor = new Editor({ extensions: sharedExtensions, editable, content: '<p>Notes</p>' });
  onTestFinished(() => editor.destroy());
  return (
    <JsxComponentHostProvider
      value={{
        editor,
        getPos: () => 0,
        addChild: null,
        updateTextProp: null,
        updateTextPropFrom: null,
        openProperties: null,
        trackChild: null,
      }}
    >
      {children}
    </JsxComponentHostProvider>
  );
}

function fillTheLiveReferencePool(): string[] {
  const others = Array.from({ length: LIVE_DOC_POOL_MAX }, (_, index) => `other/doc-${index}`);
  for (const documentPath of others) {
    const acquired = acquireLiveDocProvider(documentPath, live.session);
    if (!acquired.ok) throw new Error(`the pool refused ${documentPath} while filling it`);
  }
  return others;
}

async function providerFor(documentPath: (name: string) => boolean) {
  return await vi.waitUntil(() => live.FakeProvider.instances.find((p) => documentPath(p.name)));
}

function deliver(provider: InstanceType<typeof live.FakeProvider>, text: string) {
  act(() => {
    provider.document.getText('source').insert(0, text);
    provider.emitSynced();
  });
}

beforeEach(() => {
  live.FakeProvider.instances = [];
});

afterEach(() => {
  disposeLiveDocPool();
});

test('a board refused while too many boards and mirrors are showing loads once one closes and the reader tries again', async () => {
  const others = fillTheLiveReferencePool();
  renderWithI18n(
    inDocument(
      true,
      <TooltipProvider>
        <ExcalidrawEmbed src="/plans/flow.excalidraw" title="Flow board" />
      </TooltipProvider>,
    ),
  );
  const tryAgain = page.getByRole('button', { name: 'Try again' });
  await expect.element(tryAgain).toBeVisible();
  expect(live.FakeProvider.instances.some((p) => p.name.endsWith('flow.excalidraw'))).toBe(false);
  const alert = page.getByRole('alert');
  await expect
    .element(alert)
    .toMatchTextContent('Too many boards and mirrors are showing at once.');
  await expect.element(alert).toMatchTextContent(POOL_LIMIT_SENTENCE);
  await expect
    .element(alert)
    .toMatchTextContent(
      'Close other documents that show them, or remove some from this document, then try again.',
    );
  await expect.element(alert).not.toMatchTextContent('could not be reached');

  releaseLiveDocProvider(others[0] ?? '', live.session);
  await userEvent.click(tryAgain);
  deliver(await providerFor((name) => name.endsWith('flow.excalidraw')), BOARD_SCENE);

  await expect.element(page.getByRole('img', { name: 'Flow board' })).toBeVisible();
  await expect.element(tryAgain).not.toBeInTheDocument();
});

test('a mirror refused while too many boards and mirrors are showing loads once one closes and the reader tries again', async () => {
  const others = fillTheLiveReferencePool();
  renderWithI18n(inDocument(true, <Mirror src="plans/status" name="status" />));
  const tryAgain = page.getByRole('button', { name: 'Try again' });
  await expect.element(tryAgain).toBeVisible();
  await expect.element(page.getByText(POOL_LIMIT_SENTENCE, { exact: false })).toBeVisible();
  await expect
    .element(
      page.getByText(
        'Close other documents that show them, or remove some from this document, then try again.',
      ),
    )
    .toBeVisible();
  expect(live.FakeProvider.instances.some((p) => p.name === 'plans/status')).toBe(false);

  releaseLiveDocProvider(others[0] ?? '', live.session);
  await userEvent.click(tryAgain);
  deliver(await providerFor((name) => name === 'plans/status'), MIRROR_SOURCE);

  await expect.element(page.getByText('Shipping on Friday.')).toBeVisible();
  await expect.element(tryAgain).not.toBeInTheDocument();
});

test('a reader who cannot edit the document is told to close other documents, not to remove boards or mirrors from this one', async () => {
  fillTheLiveReferencePool();
  renderWithI18n(
    inDocument(
      false,
      <TooltipProvider>
        <ExcalidrawEmbed src="/plans/flow.excalidraw" title="Flow board" />
        <Mirror src="plans/status" name="status" />
      </TooltipProvider>,
    ),
  );

  await expect.element(page.getByRole('button', { name: 'Try again' }).nth(1)).toBeVisible();
  const advice = page.getByText('Close other documents that show them, then try again.');
  await expect.element(advice.nth(0)).toBeVisible();
  await expect.element(advice.nth(1)).toBeVisible();
  await expect
    .element(page.getByText('remove some from this document', { exact: false }))
    .not.toBeInTheDocument();
});

test('an inline mirror in a document that takes edits gets the removal advice, and a board outside any editor does not', async () => {
  fillTheLiveReferencePool();
  renderWithI18n(
    <TooltipProvider>
      <DocumentEditsContext value={true}>
        <Mirror src="plans/status" name="status" />
      </DocumentEditsContext>
      <ExcalidrawEmbed src="/plans/flow.excalidraw" title="Flow board" />
    </TooltipProvider>,
  );

  await expect.element(page.getByRole('button', { name: 'Try again' }).nth(1)).toBeVisible();
  await expect
    .element(
      page.getByText(
        'Close other documents that show them, or remove some from this document, then try again.',
      ),
    )
    .toBeVisible();
  await expect
    .element(page.getByText('Close other documents that show them, then try again.'))
    .toBeVisible();
});
