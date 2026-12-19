import type { HocuspocusProvider } from '@hocuspocus/provider';
import { act } from '@testing-library/react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { markReadOnlyDocumentProvider } from '@/editor/read-only-document';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { MERMAID_DIAGRAM_EDIT_ORIGIN, MermaidDocEditor } from './MermaidDocEditor';

vi.mock('@/lib/mermaid-renderer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/mermaid-renderer')>();
  const loadMermaid = async () => ({
    initialize: () => {},
    parse: () => Promise.resolve({}),
    render: async (_id: string, code: string) => ({
      svg: `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="120"><text x="8" y="40">${code.replaceAll('&', '&amp;').replaceAll('<', '&lt;')}</text></svg>`,
    }),
  });
  return { ...actual, loadMermaid, loadMermaidInstance: loadMermaid };
});

const SOURCE = 'flowchart TD\n  A[Alpha] --> B[Beta]\n';

function replaceIn(ytext: Y.Text, from: string, to: string): void {
  const at = ytext.toString().indexOf(from);
  if (at < 0) throw new Error(`${from} is not in the diagram source`);
  ytext.delete(at, from.length);
  ytext.insert(at, to);
}

async function diagramDocument({ readOnly }: { readOnly: boolean }) {
  const document = new Y.Doc();
  const ytext = document.getText('source');
  ytext.insert(0, SOURCE);
  const awareness = new Awareness(document);
  const provider = {
    document,
    awareness,
    on() {},
    off() {},
  } as unknown as HocuspocusProvider;
  if (readOnly) markReadOnlyDocumentProvider(provider);
  const teammate = new Y.Doc();
  Y.applyUpdate(teammate, Y.encodeStateAsUpdate(document));
  const mounted = renderWithI18n(
    <MermaidDocEditor documentPath="diagram.mmd" provider={provider} isSourceMode={false} />,
  );
  onTestFinished(() => {
    mounted.unmount();
    awareness.destroy();
    teammate.destroy();
    document.destroy();
  });
  let canvas: HTMLElement | null = null;
  await expect
    .poll(() => {
      canvas = mounted.container.querySelector<HTMLElement>('.ok-mermaid-svg');
      return canvas?.tabIndex;
    })
    .toBe(0);
  if (canvas === null) throw new Error('the diagram canvas did not mount');
  const shown: HTMLElement = canvas;

  return {
    document,
    ytext,
    canvas: shown,
    ownEdit(from: string, to: string) {
      act(() => document.transact(() => replaceIn(ytext, from, to), MERMAID_DIAGRAM_EDIT_ORIGIN));
    },
    async teammateEdit(from: string, to: string) {
      const before = Y.encodeStateVector(teammate);
      teammate.transact(() => replaceIn(teammate.getText('source'), from, to));
      act(() => Y.applyUpdate(document, Y.encodeStateAsUpdate(teammate, before), provider));
      await expect.poll(() => shown.textContent).toContain(to);
    },
  };
}

test('undo and redo on the focused diagram take back only your own change and keep a teammate’s', async () => {
  const diagram = await diagramDocument({ readOnly: false });
  diagram.ownEdit('Alpha', 'Amber');
  await expect.poll(() => diagram.canvas.textContent).toContain('Amber');
  await diagram.teammateEdit('Beta]', 'BetaPeer]');

  diagram.canvas.focus();
  await userEvent.keyboard('{Control>}z{/Control}');
  expect(diagram.ytext.toString()).toBe('flowchart TD\n  A[Alpha] --> B[BetaPeer]\n');

  await userEvent.keyboard('{Control>}{Shift>}z{/Shift}{/Control}');
  expect(diagram.ytext.toString()).toBe('flowchart TD\n  A[Amber] --> B[BetaPeer]\n');
});

test('someone who can only view the document changes nothing by pressing undo or redo on the diagram', async () => {
  const diagram = await diagramDocument({ readOnly: true });
  expect(diagram.canvas.classList.contains('mw-readonly')).toBe(true);
  await diagram.teammateEdit('Beta]', 'BetaPeer]');
  let localTransactions = 0;
  diagram.document.on('afterTransaction', (transaction: Y.Transaction) => {
    if (transaction.local) localTransactions += 1;
  });

  diagram.canvas.focus();
  await userEvent.keyboard('{Control>}z{/Control}');
  await userEvent.keyboard('{Control>}{Shift>}z{/Shift}{/Control}');

  expect(diagram.ytext.toString()).toBe('flowchart TD\n  A[Alpha] --> B[BetaPeer]\n');
  expect(localTransactions).toBe(0);
});
