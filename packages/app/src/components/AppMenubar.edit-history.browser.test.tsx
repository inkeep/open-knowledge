import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogTitle,
} from '@/components/ui/base-alert-dialog';
import {
  __resetContentTrashForTests,
  recordFileOp,
  registerFileOpPerformer,
  setContentTrashRetentionDays,
  type TreeMove,
} from '@/lib/content-trash';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { installEditHistoryMenuRoute, registerFileOpTreeHost } from '@/lib/file-op-shortcut';
import { emitLocalMenuAction } from '@/lib/local-menu-action-bus';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';

let moves: (readonly TreeMove[])[] = [];
let dispatch = vi.fn();
let unregister: () => void = () => {};
let unregisterTree: () => void = () => {};

function installBridge(): void {
  dispatch = vi.fn((request: { kind: string }) =>
    Promise.resolve(request.kind === 'query' ? null : undefined),
  );
  (window as unknown as { okDesktop?: unknown }).okDesktop = {
    platform: 'win32',
    windowKind: 'main',
    config: { ptyAvailable: false },
    menu: { dispatch },
  };
}

function nativeMenu(): NonNullable<OkDesktopBridge['menu']> {
  return { dispatch } as unknown as NonNullable<OkDesktopBridge['menu']>;
}

function focusOutsideTextFields(): HTMLElement {
  const row = document.createElement('div');
  row.tabIndex = 0;
  row.textContent = 'a sidebar row';
  document.body.append(row);
  row.focus();
  return row;
}

function focusTextField(): HTMLElement {
  const field = document.createElement('input');
  field.value = 'typed';
  document.body.append(field);
  field.focus();
  return field;
}

function treeShadowRoot(): ShadowRoot {
  const tree = document.createElement('div');
  document.body.append(tree);
  unregisterTree = registerFileOpTreeHost(tree);
  const shadowHost = document.createElement('div');
  tree.append(shadowHost);
  return shadowHost.attachShadow({ mode: 'open' });
}

function focusRenameFieldInTreeShadow(): HTMLInputElement {
  const field = document.createElement('input');
  field.value = 'b.md';
  treeShadowRoot().append(field);
  field.focus();
  return field;
}

function focusRowInTreeShadow(): HTMLElement {
  const row = document.createElement('div');
  row.tabIndex = 0;
  row.textContent = 'b.md';
  treeShadowRoot().append(row);
  row.focus();
  return row;
}

async function chooseFromDrawnEditMenu(label: 'Undo' | 'Redo') {
  const { AppMenubar } = await import('./AppMenubar');
  render(<AppMenubar />);
  await userEvent.click(screen.getByRole('menuitem', { name: 'Edit' }));
  await userEvent.click(await screen.findByRole('menuitem', { name: new RegExp(`^${label}`) }));
}

beforeEach(() => {
  __resetContentTrashForTests();
  setContentTrashRetentionDays(30);
  moves = [];
  unregister = registerFileOpPerformer({
    move: async (requested) => {
      moves.push(requested);
      return { moved: requested, failure: null };
    },
    trash: async () => ({ trashed: [], failure: null }),
  });
  recordFileOp({ kind: 'rename', label: 'b.md', moves: [{ from: 'a.md', to: 'b.md' }] });
  installBridge();
});

afterEach(() => {
  unregister();
  unregisterTree();
  unregisterTree = () => {};
  cleanup();
  document.body.replaceChildren();
  __resetContentTrashForTests();
  (window as unknown as { okDesktop?: unknown }).okDesktop = undefined;
});

describe('Edit → Undo in the drawn menubar', () => {
  test('undoes the last file operation when focus is outside a text field', async () => {
    focusOutsideTextFields();

    await chooseFromDrawnEditMenu('Undo');

    await waitFor(() => expect(moves).toEqual([[{ from: 'b.md', to: 'a.md' }]]));
    expect(dispatch).not.toHaveBeenCalledWith({ kind: 'role', role: 'undo' });
  });

  test("hands the step to the text field's own undo when focus is in a text field", async () => {
    focusTextField();

    await chooseFromDrawnEditMenu('Undo');

    await waitFor(() => expect(dispatch).toHaveBeenCalledWith({ kind: 'role', role: 'undo' }));
    expect(moves).toEqual([]);
  });

  test("hands the step to the rename field's own undo when the field sits inside the file tree's shadow root", async () => {
    focusRenameFieldInTreeShadow();

    await chooseFromDrawnEditMenu('Undo');

    await waitFor(() => expect(dispatch).toHaveBeenCalledWith({ kind: 'role', role: 'undo' }));
    expect(moves).toEqual([]);
  });
});

describe('Edit → Undo and Redo from the native menu', () => {
  test('undo then redo of the last file operation when focus is outside a text field', async () => {
    const stop = installEditHistoryMenuRoute(nativeMenu());
    focusOutsideTextFields();

    act(() => emitLocalMenuAction('undo'));
    await waitFor(() => expect(moves).toEqual([[{ from: 'b.md', to: 'a.md' }]]));
    act(() => emitLocalMenuAction('redo'));
    await waitFor(() =>
      expect(moves).toEqual([[{ from: 'b.md', to: 'a.md' }], [{ from: 'a.md', to: 'b.md' }]]),
    );
    expect(dispatch).not.toHaveBeenCalled();
    stop();
  });

  test("hands the step to the text field's own undo when focus is in a text field", async () => {
    const stop = installEditHistoryMenuRoute(nativeMenu());
    focusTextField();

    act(() => emitLocalMenuAction('undo'));

    await waitFor(() => expect(dispatch).toHaveBeenCalledWith({ kind: 'role', role: 'undo' }));
    expect(moves).toEqual([]);
    stop();
  });

  test("hands the step to the rename field's own undo when the field sits inside the file tree's shadow root", async () => {
    const stop = installEditHistoryMenuRoute(nativeMenu());
    focusRenameFieldInTreeShadow();

    act(() => emitLocalMenuAction('undo'));

    await waitFor(() => expect(dispatch).toHaveBeenCalledWith({ kind: 'role', role: 'undo' }));
    expect(moves).toEqual([]);
    stop();
  });

  test("hands the step to the open dialog's own undo instead of undoing a file operation", async () => {
    const stop = installEditHistoryMenuRoute(nativeMenu());
    render(
      <AlertDialog open>
        <AlertDialogContent>
          <AlertDialogTitle>Delete a.md</AlertDialogTitle>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
        </AlertDialogContent>
      </AlertDialog>,
    );
    const cancel = await screen.findByRole('button', { name: 'Cancel' });
    cancel.focus();
    await waitFor(() => expect(document.activeElement).toBe(cancel));

    act(() => emitLocalMenuAction('undo'));

    await waitFor(() => expect(dispatch).toHaveBeenCalledWith({ kind: 'role', role: 'undo' }));
    expect(moves).toEqual([]);
    stop();
  });

  test('undoes the last file operation when a row inside the file tree shadow root has focus beside a diagram editor', async () => {
    const stop = installEditHistoryMenuRoute(nativeMenu());
    const diagramEditor = document.createElement('div');
    diagramEditor.setAttribute('data-mermaid-doc-editor', '');
    document.body.append(diagramEditor);
    focusRowInTreeShadow();

    act(() => emitLocalMenuAction('undo'));

    await waitFor(() => expect(moves).toEqual([[{ from: 'b.md', to: 'a.md' }]]));
    expect(dispatch).not.toHaveBeenCalled();
    stop();
  });
});
