import { EditorView as CodeMirrorView } from '@codemirror/view';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { type Editor, EditorContent, type JSONContent, useEditor } from '@tiptap/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { localDiagnosticRecording } from '@/lib/local-diagnostics/recorder';
import {
  leaveSignedInCloudPage,
  showSignedInCloudPage,
} from '@/lib/local-diagnostics/signed-in-cloud-page.test-helper';
import {
  chooseRecording,
  installBrowserRecorder,
} from '@/settings/root/browser-device-settings.test-helper';
import { renderWithPersonalSettings } from '@/test-utils/personal-settings.test-helper';
import { setEditorDocName } from './extensions/doc-context';
import { sharedExtensions } from './extensions/shared';

vi.mock('@/lib/brain-listing', () => ({
  listBrainEntries: async () => ({ entries: [], truncated: false }),
}));

const CANARY = 'ZEBRA-CANARY-7731';
const DOC_NAME = 'notes/zebra-plan';
const UNKNOWN_BLOCK = `Opening line.\n\n<SyntheticWidget title="${CANARY}">\n${CANARY} inside\n</SyntheticWidget>\n\nClosing line.\n`;
const BROKEN_BLOCK = `Opening line.\n\n<Callout type="info">\nbroken ${CANARY}\n</Wrong>\n\nClosing line.\n`;
const FIXED_SOURCE = `<Callout type="info">\n\nFixed ${CANARY}\n\n</Callout>`;
const BROKEN_UNKNOWN_BLOCK = `Opening line.\n\n<SyntheticWidget>\nbroken ${CANARY}\n</Wrong>\n\nClosing line.\n`;
const FIXED_UNKNOWN_SOURCE = `<SyntheticWidget>\n\nfixed ${CANARY}\n\n</SyntheticWidget>`;

interface MdxFallbackEntry {
  readonly kind: 'mdx-fallback';
  readonly doc?: string;
  readonly event: 'auto-convert' | 'upgrade' | 'edit-dropped';
  readonly [fact: string]: unknown;
}

let uninstall: () => void = () => {};

beforeEach(async () => {
  showSignedInCloudPage();
  await chooseRecording(true);
  uninstall = installBrowserRecorder();
});

afterEach(async () => {
  uninstall();
  await localDiagnosticRecording.clear();
  leaveSignedInCloudPage();
});

function parsed(markdown: string): JSONContent {
  return new MarkdownManager({
    extensions: sharedExtensions,
    unknownComponents: 'source',
  }).parseWithFallback(markdown);
}

function MdxEditor({
  content,
  onEditor,
}: {
  content: JSONContent;
  onEditor: (editor: Editor) => void;
}) {
  const editor = useEditor({ extensions: sharedExtensions, immediatelyRender: true, content });
  useEffect(() => {
    if (editor === null) return;
    setEditorDocName(editor, DOC_NAME);
    onEditor(editor);
  }, [editor, onEditor]);
  return <EditorContent editor={editor} />;
}

async function mountEditor(page: string | JSONContent): Promise<Editor> {
  let mounted: Editor | null = null;
  const view = renderWithPersonalSettings(
    <MdxEditor
      content={typeof page === 'string' ? parsed(page) : page}
      onEditor={(editor) => {
        mounted = editor;
      }}
    />,
  );
  onTestFinished(() => view.unmount());
  await expect.poll(() => mounted).not.toBeNull();
  if (mounted === null) throw new Error('The editor did not mount');
  return mounted;
}

async function exportedText(): Promise<string> {
  return (await localDiagnosticRecording.export()).text();
}

async function mdxFallbackEntries(): Promise<MdxFallbackEntry[]> {
  const { entries } = JSON.parse(await exportedText()) as {
    entries: readonly { kind: string }[];
  };
  return entries.filter((entry): entry is MdxFallbackEntry => entry.kind === 'mdx-fallback');
}

async function rawSourceBox(): Promise<HTMLElement> {
  await expect.poll(() => document.querySelector('.cm-content')).not.toBeNull();
  const content = document.querySelector<HTMLElement>('.cm-content');
  if (content === null) throw new Error('The raw source box did not mount');
  return content;
}

function rawFallbackPosition(editor: Editor): number {
  let found: number | null = null;
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === 'rawMdxFallback') found = pos;
    return found === null;
  });
  if (found === null) throw new Error('No raw MDX block in the document');
  return found;
}

async function clickInAndOut(editor: Editor): Promise<void> {
  const box = await rawSourceBox();
  const cmEditor = box.closest('.cm-editor');
  await userEvent.click(box);
  await expect.poll(() => cmEditor?.classList.contains('cm-focused')).toBe(true);
  editor.commands.focus('end');
  await expect.poll(() => cmEditor?.classList.contains('cm-focused')).toBe(false);
}

test('an unknown block stays raw source after a click in and out and records nothing', async () => {
  const editor = await mountEditor(UNKNOWN_BLOCK);
  const pos = rawFallbackPosition(editor);
  const rawBlock = editor.state.doc.nodeAt(pos);

  await clickInAndOut(editor);

  expect(editor.state.doc.nodeAt(pos)).toBe(rawBlock);
  expect(await mdxFallbackEntries()).toEqual([]);
});

test('a broken block fixed into a registered component upgrades on blur and records the upgrade', async () => {
  const editor = await mountEditor(BROKEN_BLOCK);
  const box = CodeMirrorView.findFromDOM(await rawSourceBox());
  if (box === null) throw new Error('The raw source box has no CodeMirror view');
  box.dispatch({ changes: { from: 0, to: box.state.doc.length, insert: FIXED_SOURCE } });

  await clickInAndOut(editor);

  await expect
    .poll(async () => (await mdxFallbackEntries()).map((entry) => entry.event))
    .toEqual(['upgrade']);
  const [upgrade] = await mdxFallbackEntries();
  expect(upgrade).toMatchObject({
    replacement: 'jsxComponent',
    bytesPreserved: true,
    editorFocused: true,
  });
  expect(editor.getText()).toContain(`Fixed ${CANARY}`);
  expect(await exportedText()).not.toContain(CANARY);
});

function tableWithBrokenBlockInCell(): JSONContent {
  const page = parsed('| a | b |\n| - | - |\n| c | d |\n');
  const cell = page.content?.[0]?.content?.[1]?.content?.[0];
  if (cell?.type !== 'tableCell') throw new Error('the seed table has no data cell');
  cell.content = [
    {
      type: 'rawMdxFallback',
      attrs: { reason: 'Unexpected closing tag' },
      content: [{ type: 'text', text: `<Callout type="info">\nbroken ${CANARY}\n</Wrong>` }],
    },
  ];
  return page;
}

test('a broken block in a table cell stays a source box when it is fixed into a registered component, and records nothing', async () => {
  const editor = await mountEditor(tableWithBrokenBlockInCell());
  const box = CodeMirrorView.findFromDOM(await rawSourceBox());
  if (box === null) throw new Error('The raw source box has no CodeMirror view');
  const pos = rawFallbackPosition(editor);
  box.dispatch({ changes: { from: 0, to: box.state.doc.length, insert: FIXED_SOURCE } });
  const dispatch = vi.spyOn(editor.view, 'dispatch');

  await clickInAndOut(editor);

  await expect
    .poll(() =>
      dispatch.mock.calls.some(([attempt]) =>
        attempt.steps.some((step) => JSON.stringify(step.toJSON()).includes('jsxComponent')),
      ),
    )
    .toBe(true);
  expect(editor.state.doc.nodeAt(pos)?.type.name).toBe('rawMdxFallback');
  expect(editor.state.doc.nodeAt(pos)?.textContent).toBe(FIXED_SOURCE);
  expect(await mdxFallbackEntries()).toEqual([]);
});

test('a broken block fixed into an unknown component keeps its raw source box and is relabelled as unknown', async () => {
  const editor = await mountEditor(BROKEN_UNKNOWN_BLOCK);
  const box = CodeMirrorView.findFromDOM(await rawSourceBox());
  if (box === null) throw new Error('The raw source box has no CodeMirror view');
  const pos = rawFallbackPosition(editor);
  expect(editor.state.doc.nodeAt(pos)?.attrs.reason).not.toBe(
    'Unregistered component: SyntheticWidget',
  );
  box.dispatch({ changes: { from: 0, to: box.state.doc.length, insert: FIXED_UNKNOWN_SOURCE } });

  await clickInAndOut(editor);

  await expect
    .poll(() => editor.state.doc.nodeAt(pos)?.attrs.reason)
    .toBe('Unregistered component: SyntheticWidget');
  expect(editor.state.doc.nodeAt(pos)?.type.name).toBe('rawMdxFallback');
  expect(box.dom.isConnected).toBe(true);
  expect(box.state.doc.toString()).toBe(FIXED_UNKNOWN_SOURCE);
  expect(await mdxFallbackEntries()).toEqual([]);
});

test('a keystroke the raw source box can no longer deliver records that it was dropped', async () => {
  const editor = await mountEditor(UNKNOWN_BLOCK);
  const box = CodeMirrorView.findFromDOM(await rawSourceBox());
  if (box === null) throw new Error('The raw source box has no CodeMirror view');
  const pos = rawFallbackPosition(editor);
  const replaced = editor.state.doc.nodeAt(pos);
  if (replaced === null) throw new Error('The raw MDX block vanished');

  editor.view.dispatch(
    editor.state.tr.replaceWith(
      pos,
      pos + replaced.nodeSize,
      editor.schema.nodes.paragraph.create(),
    ),
  );
  box.dispatch({ changes: { from: 0, insert: CANARY } });

  await expect
    .poll(async () => (await mdxFallbackEntries()).filter((e) => e.event === 'edit-dropped'))
    .toHaveLength(1);
  const dropped = (await mdxFallbackEntries()).find((entry) => entry.event === 'edit-dropped');
  expect(dropped).toMatchObject({ reason: 'unpositioned', chars: box.state.doc.length });
  expect(await exportedText()).not.toContain(CANARY);
});
