import { COMMAND_IDENTITIES } from '@inkeep/openknowledge-core';
import { Editor } from '@tiptap/core';
import { NodeSelection } from '@tiptap/pm/state';
import { describe, expect, onTestFinished, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { pressEditorKey } from '../editor-rig.test-helper';
import { sharedExtensions } from './shared';

function acceleratorToTiptapShortcut(accelerator: string): string | null {
  const parts = accelerator.split('+');
  const key = parts[parts.length - 1];
  if (key === undefined || key.length !== 1) return null;
  const modifiers: string[] = [];
  for (const part of parts.slice(0, -1)) {
    if (part === 'CmdOrCtrl' || part === 'CommandOrControl') modifiers.push('Mod');
    else if (part === 'Cmd' || part === 'Command' || part === 'Super') modifiers.push('Cmd');
    else if (part === 'Ctrl' || part === 'Control') modifiers.push('Ctrl');
    else if (part === 'Alt' || part === 'Option') modifiers.push('Alt');
    else if (part === 'Shift') modifiers.push('Shift');
    else return null;
  }
  return [...modifiers, key.toLowerCase()].join('-');
}

function mountEditor(content: string) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  onTestFinished(() => container.remove());
  const editor = new Editor({ element: container, content, extensions: sharedExtensions });
  onTestFinished(() => editor.destroy());
  return editor;
}

describe('sharedExtensions module graph', () => {
  test('loads under the browser test substrate without initialization cycles', () => {
    expect(sharedExtensions.length).toBeGreaterThan(0);
  });

  const flushRaf = () =>
    new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );

  test('Escape on a top-level NodeSelection blurs the editor (WCAG 2.1.2 keyboard exit, paired with TabFocusTrap)', async () => {
    const editor = mountEditor('<p>alpha</p>');

    editor.view.dom.focus();
    expect(document.activeElement).toBe(editor.view.dom);

    editor.commands.setNodeSelection(0);
    expect(editor.state.selection.$from.depth).toBe(0);

    await userEvent.keyboard('{Escape}');
    await expect.poll(() => document.activeElement).not.toBe(editor.view.dom);
  });

  test('Escape on a TextSelection inside a paragraph escalates to NodeSelection (does NOT blur on first press)', async () => {
    const editor = mountEditor('<p>alpha</p>');

    editor.view.dom.focus();
    editor.commands.setTextSelection({ from: 1, to: 6 });
    expect(document.activeElement).toBe(editor.view.dom);

    await userEvent.keyboard('{Escape}');
    await flushRaf();

    expect(document.activeElement).toBe(editor.view.dom);
    expect(editor.state.selection).toBeInstanceOf(NodeSelection);
  });

  test('Tab inside a code block inserts 2 spaces (Prettier/Biome convention; the TabFocusTrap fall-through must NOT swallow it)', async () => {
    const editor = mountEditor('<pre><code></code></pre>');

    editor.view.dom.focus();
    expect(document.activeElement).toBe(editor.view.dom);
    editor.commands.setTextSelection(1);
    await userEvent.keyboard('{Tab}');
    expect(document.activeElement).toBe(editor.view.dom);
    expect(editor.getText().replace(/\n+$/, '')).toBe('  ');
  });

  test('Shift-Tab inside a code block removes up to 2 leading spaces (symmetric unindent)', async () => {
    const editor = mountEditor('<pre><code>    hello</code></pre>');

    editor.view.dom.focus();
    expect(document.activeElement).toBe(editor.view.dom);
    editor.commands.setTextSelection(7);
    await userEvent.keyboard('{Shift>}{Tab}{/Shift}');
    expect(document.activeElement).toBe(editor.view.dom);
    expect(editor.getText().replace(/\n+$/, '')).toBe('  hello');
    await userEvent.keyboard('{Shift>}{Tab}{/Shift}');
    expect(document.activeElement).toBe(editor.view.dom);
    expect(editor.getText().replace(/\n+$/, '')).toBe('hello');
  });

  test('advertised strikethrough shortcut toggles strike formatting', () => {
    const editor = mountEditor('<p>alpha</p>');

    editor.commands.setTextSelection({ from: 1, to: 6 });

    expect(editor.isActive('strike')).toBe(false);
    pressEditorKey(editor, 'Mod-Shift-x');
    expect(editor.isActive('strike')).toBe(true);
    expect(editor.getHTML()).toContain('<s>alpha</s>');
  });

  test('no menu accelerator is claimed by the editor keymap', () => {
    const accelerators = COMMAND_IDENTITIES.flatMap((identity) =>
      (identity.menu ?? []).flatMap((placement) =>
        placement.accelerator === undefined
          ? []
          : [{ id: identity.id, accelerator: placement.accelerator }],
      ),
    );
    expect(accelerators.length).toBeGreaterThan(0);

    const editor = mountEditor('<p>alpha</p>');

    const claimed: { id: string; accelerator: string; handled: boolean; docMoved: boolean }[] = [];
    const unmappable: string[] = [];
    for (const entry of accelerators) {
      const shortcut = acceleratorToTiptapShortcut(entry.accelerator);
      if (shortcut === null) {
        unmappable.push(entry.accelerator);
        continue;
      }
      editor.commands.setContent('<p>alpha</p>');
      editor.commands.setTextSelection({ from: 1, to: 1 });
      const { handled, docMoved } = pressEditorKey(editor, shortcut);
      if (handled || docMoved) claimed.push({ ...entry, handled, docMoved });
    }

    expect(claimed).toEqual([]);
    expect(unmappable.sort()).toEqual(['Alt+Left', 'Alt+Right', 'CmdOrCtrl+Delete']);
  });
});
