import { sharedExtensions as coreExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { type Editor, EditorContent, useEditor } from '@tiptap/react';
import { useState } from 'react';
import { describe, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { renderWithPersonalSettings } from '@/test-utils/personal-settings.test-helper';
import { sharedExtensions } from '../extensions/shared';
import { createEditorClipboard } from './editor-clipboard';

const markdown = new MarkdownManager({ extensions: coreExtensions });

function ClipboardEditor({
  source,
  onReady,
}: {
  source: string;
  onReady: (editor: Editor) => void;
}) {
  const [clipboard] = useState(() => createEditorClipboard({}));
  const editor = useEditor({
    extensions: sharedExtensions,
    immediatelyRender: true,
    content: markdown.parse(source),
    editorProps: clipboard.editorProps,
    onCreate: ({ editor }) => {
      clipboard.attach(editor.view);
      onReady(editor);
    },
  });
  return <EditorContent editor={editor} />;
}

function textPosition(editor: Editor, text: string): number {
  let position: number | undefined;
  editor.state.doc.descendants((node, pos) => {
    if (position !== undefined || !node.isText) return;
    const offset = node.textContent.indexOf(text);
    if (offset !== -1) position = pos + offset;
  });
  if (position === undefined) throw new Error(`Missing selection text: ${JSON.stringify(text)}`);
  return position;
}

type Selection = 'whole node' | { from: string; to?: string; text: string };

async function mountClipboardEditor(source: string) {
  let mounted: Editor | undefined;
  const render = renderWithPersonalSettings(
    <ClipboardEditor
      source={source}
      onReady={(editor) => {
        mounted = editor;
      }}
    />,
  );
  onTestFinished(() => render.unmount());
  await expect.poll(() => mounted?.view.dom.isConnected).toBe(true);
  const editor = mounted;
  if (!editor) throw new Error('The clipboard editor did not mount');
  return editor;
}

function selectForClipboard(editor: Editor, selection: Selection) {
  editor.view.focus();
  if (selection === 'whole node') {
    expect(editor.commands.setNodeSelection(0)).toBe(true);
  } else {
    const from = textPosition(editor, selection.from);
    const to =
      selection.to === undefined
        ? from + selection.from.length
        : textPosition(editor, selection.to) + selection.to.length;
    expect(editor.commands.setTextSelection({ from, to })).toBe(true);
    expect(editor.state.doc.textBetween(from, to, '\n\n')).toBe(selection.text);
  }
  expect(editor.state.selection.empty).toBe(false);
  expect(editor.view.hasFocus()).toBe(true);
}

function visibleClipboardText(html: string) {
  const fragment = document.createElement('template');
  fragment.innerHTML = html;
  return fragment.content.textContent ?? '';
}

function dispatchClipboardEvent(
  editor: Editor,
  kind: 'copy' | 'cut' | 'paste',
  clipboardData: DataTransfer,
) {
  const event = new ClipboardEvent(kind, { clipboardData, bubbles: true, cancelable: true });
  editor.view.dom.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
}

function performClipboardAction(editor: Editor, kind: 'copy' | 'cut') {
  const clipboardData = new DataTransfer();
  dispatchClipboardEvent(editor, kind, clipboardData);
  expect([...clipboardData.types].sort()).toEqual(['text/html', 'text/plain']);

  const plain = clipboardData.getData('text/plain');
  const html = clipboardData.getData('text/html');
  return { plain, html, htmlText: visibleClipboardText(html) };
}

async function copy(source: string, selection: Selection) {
  const editor = await mountClipboardEditor(source);
  selectForClipboard(editor, selection);
  return performClipboardAction(editor, 'copy');
}

function pasteClipboard(
  editor: Editor,
  { plain, html }: { plain: string; html: string },
  targetText: string,
  mode: 'selection' | 'caret' = 'selection',
) {
  if (mode === 'caret') {
    const position = textPosition(editor, targetText);
    editor.view.focus();
    expect(editor.commands.setTextSelection(position)).toBe(true);
    expect(editor.state.selection.from).toBe(position);
    expect(editor.state.selection.empty).toBe(true);
    expect(editor.view.hasFocus()).toBe(true);
  } else {
    selectForClipboard(editor, { from: targetText, text: targetText });
  }
  const clipboardData = new DataTransfer();
  clipboardData.setData('text/plain', plain);
  if (html) clipboardData.setData('text/html', html);
  dispatchClipboardEvent(editor, 'paste', clipboardData);
}

describe('inline math clipboard fidelity', () => {
  const formula = 'm^2+19';
  const formulaSource = `$${formula}$`;
  const precedingText = 'Calibrate ';
  const source = `${precedingText}${formulaSource} before dawn.\n`;

  function inlineFormulas(editor: Editor): unknown[] {
    const formulas: unknown[] = [];
    editor.state.doc.descendants((node) => {
      if (node.type.name === 'mathInline') formulas.push(node.attrs.formula);
    });
    return formulas;
  }

  async function openFormulaParagraph() {
    const editor = await mountClipboardEditor(source);
    await expect.element(page.elementLocator(editor.view.dom).getByRole('math')).toHaveLength(1);
    expect(inlineFormulas(editor)).toEqual([formula]);
    return editor;
  }

  function pasteOverCopiedSelection(editor: Editor, expectedCopiedSource: string) {
    expect(editor.view.hasFocus()).toBe(true);
    expect(editor.state.selection.empty).toBe(false);
    const clipboardData = new DataTransfer();
    dispatchClipboardEvent(editor, 'copy', clipboardData);
    expect(clipboardData.getData('text/plain').trimEnd()).toBe(expectedCopiedSource.trimEnd());
    expect(clipboardData.types).toContain('text/html');
    dispatchClipboardEvent(editor, 'paste', clipboardData);
    expect(editor.state.selection.empty).toBe(true);
    return clipboardData.getData('text/html');
  }

  test('preserves a single-dollar formula when pasting a whole paragraph over itself', async () => {
    const editor = await openFormulaParagraph();
    editor.view.focus();
    expect(editor.commands.selectAll()).toBe(true);
    expect(editor.state.selection.from).toBe(0);
    expect(editor.state.selection.to).toBe(editor.state.doc.content.size);

    pasteOverCopiedSelection(editor, source);

    expect.soft(markdown.serialize(editor.getJSON())).toBe(source);
    expect(inlineFormulas(editor)).toEqual([formula]);
  });

  test('preserves a single-dollar formula when pasting just the selected formula', async () => {
    const editor = await openFormulaParagraph();
    const from = textPosition(editor, precedingText) + precedingText.length;
    expect(editor.state.doc.nodeAt(from)?.type.name).toBe('mathInline');
    editor.view.focus();
    expect(editor.commands.setTextSelection({ from, to: from + 1 })).toBe(true);

    pasteOverCopiedSelection(editor, formulaSource);

    expect.soft(markdown.serialize(editor.getJSON())).toBe(source);
    expect(inlineFormulas(editor)).toEqual([formula]);
  });

  const leadingParagraph = 'Record the reading.';
  const longerSource = `${leadingParagraph}\n\n${source}`;

  async function openFormulaInLongerDocument() {
    const editor = await mountClipboardEditor(longerSource);
    await expect.element(page.elementLocator(editor.view.dom).getByRole('math')).toHaveLength(1);
    expect(inlineFormulas(editor)).toEqual([formula]);
    expect(editor.state.doc.childCount).toBe(2);
    expect(markdown.serialize(editor.getJSON())).toBe(longerSource);
    return editor;
  }

  test('preserves a single-dollar formula when pasting its paragraph, selected by its text, over itself', async () => {
    const editor = await openFormulaInLongerDocument();
    const $start = editor.state.doc.resolve(textPosition(editor, precedingText));
    expect($start.parent.type.name).toBe('paragraph');
    expect($start.parentOffset).toBe(0);
    const from = $start.start();
    const to = $start.end();
    expect(from).toBeGreaterThan(1);
    expect(to).toBe(editor.state.doc.content.size - 1);
    editor.view.focus();
    expect(editor.commands.setTextSelection({ from, to })).toBe(true);
    expect(editor.state.selection.from).toBe(from);
    expect(editor.state.selection.to).toBe(to);

    pasteOverCopiedSelection(editor, source);

    expect.soft(markdown.serialize(editor.getJSON())).toBe(longerSource);
    expect(inlineFormulas(editor)).toEqual([formula]);
  });

  test('preserves a single-dollar formula when pasting a selection dragged across it over itself', async () => {
    const editor = await openFormulaInLongerDocument();
    const dragStart = 'brate';
    const dragEnd = ' before da';
    const from = textPosition(editor, dragStart);
    const to = textPosition(editor, dragEnd) + dragEnd.length;
    const $from = editor.state.doc.resolve(from);
    expect(from).toBeGreaterThan($from.start());
    expect(to).toBeLessThan($from.end());
    editor.view.focus();
    expect(editor.commands.setTextSelection({ from, to })).toBe(true);

    pasteOverCopiedSelection(editor, `${dragStart} ${formulaSource}${dragEnd}`);

    expect.soft(markdown.serialize(editor.getJSON())).toBe(longerSource);
    expect(inlineFormulas(editor)).toEqual([formula]);
  });

  function inlineFormulaSources(editor: Editor): string[] {
    const sources: string[] = [];
    editor.state.doc.descendants((node) => {
      if (node.type.name !== 'mathInline') return;
      const delimiter = String(node.attrs.sourceDelimiter);
      sources.push(`${delimiter}${node.attrs.formula}${delimiter}`);
    });
    return sources;
  }

  function emphasizedTexts(editor: Editor): string[] {
    const texts: string[] = [];
    editor.state.doc.descendants((node) => {
      if (node.isText && node.marks.some((mark) => mark.type.name === 'emphasis')) {
        texts.push(node.text ?? '');
      }
    });
    return texts;
  }

  function clipboardHtmlFragment(html: string) {
    const template = document.createElement('template');
    template.innerHTML = html;
    return template.content;
  }

  async function openParagraphAfterLeadingParagraph(paragraph: string, formulaSources: string[]) {
    const editor = await mountClipboardEditor(`${leadingParagraph}\n\n${paragraph}\n`);
    await expect
      .element(page.elementLocator(editor.view.dom).getByRole('math'))
      .toHaveLength(formulaSources.length);
    expect(inlineFormulaSources(editor)).toEqual(formulaSources);
    expect(editor.state.doc.childCount).toBe(2);
    return editor;
  }

  function dragAcross(editor: Editor, start: string, end: string) {
    const from = textPosition(editor, start);
    const to = textPosition(editor, end) + end.length;
    const $from = editor.state.doc.resolve(from);
    const $to = editor.state.doc.resolve(to);
    expect($from.sameParent($to)).toBe(true);
    expect(from).toBeGreaterThan($from.start());
    expect(to).toBeLessThan($to.end());
    editor.view.focus();
    expect(editor.commands.setTextSelection({ from, to })).toBe(true);
    expect(editor.state.selection.from).toBe(from);
    expect(editor.state.selection.to).toBe(to);
  }

  test('keeps text after a dragged formula from turning into an email link', async () => {
    const paragraph = 'Send to $x$@example.com today';
    const editor = await openParagraphAfterLeadingParagraph(paragraph, ['$x$']);
    const original = markdown.serialize(editor.getJSON());
    expect(original).toBe(`${leadingParagraph}\n\n${paragraph}\n`);
    dragAcross(editor, 'nd to', '@example.com tod');

    const html = pasteOverCopiedSelection(editor, 'nd to $x$@example.com tod');

    const copied = clipboardHtmlFragment(html);
    expect.soft(copied.querySelectorAll('a')).toHaveLength(0);
    expect.soft(html).not.toContain('mailto:');
    expect.soft(html).not.toContain('okformula');
    expect.soft(markdown.serialize(editor.getJSON())).toBe(original);
    expect(inlineFormulaSources(editor)).toEqual(['$x$']);
  });

  test('keeps underscore emphasis that ends right before a dragged formula', async () => {
    const editor = await openParagraphAfterLeadingParagraph('Check _Estimate_$x+1$ now.', [
      '$x+1$',
    ]);
    expect(emphasizedTexts(editor)).toEqual(['Estimate']);
    dragAcross(editor, 'eck', ' no');

    const html = pasteOverCopiedSelection(editor, 'eck _Estimate_$x+1$ no');

    const copied = clipboardHtmlFragment(html);
    expect
      .soft(Array.from(copied.querySelectorAll('em'), (em) => em.textContent))
      .toEqual(['Estimate']);
    expect.soft(html).not.toContain('okformula');
    expect.soft(emphasizedTexts(editor)).toEqual(['Estimate']);
    expect(inlineFormulaSources(editor)).toEqual(['$x+1$']);
  });

  test('keeps underscore emphasis that starts right after a dragged formula', async () => {
    const editor = await openParagraphAfterLeadingParagraph('Then $x$_unit_ here.', ['$x$']);
    expect(emphasizedTexts(editor)).toEqual(['unit']);
    dragAcross(editor, 'hen', ' he');

    const html = pasteOverCopiedSelection(editor, 'hen $x$_unit_ he');

    const copied = clipboardHtmlFragment(html);
    expect
      .soft(Array.from(copied.querySelectorAll('em'), (em) => em.textContent))
      .toEqual(['unit']);
    expect.soft(html).not.toContain('okformula');
    expect.soft(emphasizedTexts(editor)).toEqual(['unit']);
    expect(inlineFormulaSources(editor)).toEqual(['$x$']);
  });

  test('keeps two dragged formulas in order beside literal text spelled like one of them', async () => {
    const editor = await openParagraphAfterLeadingParagraph(
      'Use $a+1$ and $b+2$, not sample costs.',
      ['$a+1$', '$b+2$'],
    );
    pasteClipboard(editor, { plain: '$a+1$', html: '' }, 'sample');
    expect(inlineFormulaSources(editor)).toEqual(['$a+1$', '$b+2$']);
    expect(editor.state.doc.lastChild?.lastChild?.text).toBe(', not $a+1$ costs.');
    const before = markdown.serialize(editor.getJSON());
    const copiedStart = before.indexOf('se $a+1$');
    const copiedEnd = before.indexOf(' costs.') + ' cos'.length;
    expect(copiedStart).toBeGreaterThan(-1);
    expect(copiedEnd).toBeGreaterThan(copiedStart);
    dragAcross(editor, 'se ', ' cos');

    const html = pasteOverCopiedSelection(editor, before.slice(copiedStart, copiedEnd));

    expect.soft(html).not.toContain('okformula');
    expect.soft(editor.state.doc.lastChild?.lastChild?.text).toBe(', not $a+1$ costs.');
    expect.soft(markdown.serialize(editor.getJSON())).toBe(before);
    expect(inlineFormulaSources(editor)).toEqual(['$a+1$', '$b+2$']);
  });

  test('opens a single-dollar formula as math without changing its source', async () => {
    const editor = await openFormulaParagraph();
    expect(markdown.serialize(editor.getJSON())).toBe(source);
  });

  test('offers readable formula source to rich-text readers for both selections', async () => {
    const editor = await mountClipboardEditor('Balance $k+41$ today.');
    await expect.element(page.elementLocator(editor.view.dom).getByRole('math')).toHaveLength(1);
    editor.view.focus();
    expect(editor.commands.selectAll()).toBe(true);
    const paragraph = performClipboardAction(editor, 'copy');
    expect(paragraph.htmlText.trim()).toBe('Balance $$k+41$$ today.');

    const from = textPosition(editor, 'Balance ') + 'Balance '.length;
    expect(editor.state.doc.nodeAt(from)?.type.name).toBe('mathInline');
    expect(editor.commands.setTextSelection({ from, to: from + 1 })).toBe(true);
    const atom = performClipboardAction(editor, 'copy');
    expect(atom.htmlText.trim()).toBe('$k+41$');
  });

  test('keeps a matching literal beside its formula when copying a paragraph', async () => {
    const editor = await mountClipboardEditor('Measure $r+37$ beside sample.');
    await expect.element(page.elementLocator(editor.view.dom).getByRole('math')).toHaveLength(1);
    pasteClipboard(editor, { plain: '$r+37$', html: '' }, 'sample');
    expect(inlineFormulas(editor)).toEqual(['r+37']);
    expect(editor.state.doc.firstChild?.lastChild?.text).toBe(' beside $r+37$.');
    const before = markdown.serialize(editor.getJSON());
    editor.view.focus();
    expect(editor.commands.selectAll()).toBe(true);

    pasteOverCopiedSelection(editor, before);

    expect.soft(editor.state.doc.firstChild?.lastChild?.text).toBe(' beside $r+37$.');
    expect.soft(markdown.serialize(editor.getJSON())).toBe(before);
    expect(inlineFormulas(editor)).toEqual(['r+37']);
  });
});

const firstParagraph = 'First alpha then omega.';
const secondParagraph = 'Second delta tail.';
const body = `${firstParagraph}\n\n${secondParagraph}`;
const shortSelection = { from: 'alpha', text: 'alpha' };
const gfmCallout = `> [!NOTE]\n> ${firstParagraph}\n>\n> ${secondParagraph}\n`;

describe.each([
  { kind: 'GFM', source: gfmCallout },
  {
    kind: 'MDX',
    source: `<Callout type="info" title="Fixture callout">\n\n${body}\n\n</Callout>\n`,
  },
])('$kind callout copy', ({ source, kind }) => {
  test('copies only the selected word', async () => {
    const { plain, html, htmlText } = await copy(source, shortSelection);
    expect.soft(plain.replace(/\n$/, '')).toBe('alpha');
    expect.soft(htmlText.trim()).toBe('alpha');
    expect.soft(html).not.toContain('omega');
    expect.soft(html).not.toContain('Fixture callout');
    expect.soft(html).not.toContain(secondParagraph);
  });

  test('copies only the selected body', async () => {
    const { plain, htmlText } = await copy(source, {
      from: firstParagraph,
      to: secondParagraph,
      text: body,
    });
    expect.soft(plain.replace(/\n$/, '')).toBe(body);
    expect.soft(htmlText).toContain(firstParagraph);
    expect.soft(htmlText).toContain(secondParagraph);
    expect.soft(htmlText).not.toMatch(/\[!NOTE\]|Fixture callout/);
  });

  test('copies the whole component when selected', async () => {
    const { plain, htmlText } = await copy(source, 'whole node');
    expect(plain).toBe(source);
    if (kind === 'MDX') expect(htmlText).toContain('Fixture callout');
    expect(htmlText).toContain(firstParagraph);
    expect(htmlText).toContain(secondParagraph);
  });
});

test('copies only selected blockquote text', async () => {
  const { plain, htmlText } = await copy(`> ${firstParagraph}\n`, shortSelection);
  expect(plain.replace(/\n$/, '')).toBe('alpha');
  expect(htmlText.trim()).toBe('alpha');
});

async function openAccordion(editor: Editor) {
  const accordion = editor.view.dom.querySelector('details');
  const summary = accordion?.querySelector('summary');
  if (!accordion || !summary) throw new Error('Missing Accordion disclosure');
  await userEvent.click(summary, {
    position: {
      x: Number.parseFloat(getComputedStyle(summary).paddingLeft) / 2,
      y: summary.getBoundingClientRect().height / 2,
    },
  });
  await expect.poll(() => accordion.open).toBe(true);
}

test('copies only the selected word inside an Accordion callout', async () => {
  const editor = await mountClipboardEditor(
    '<Accordion title="Outer">\n\nOpening\n\n<Callout type="tip">\n\nInside\n\n</Callout>\n\n</Accordion>\n',
  );
  await openAccordion(editor);
  selectForClipboard(editor, { from: 'nsi', text: 'nsi' });
  const { plain, html, htmlText } = performClipboardAction(editor, 'copy');
  expect.soft(plain.replace(/\n$/, '')).toBe('nsi');
  expect.soft(htmlText.trim()).toBe('nsi');
  expect.soft(html).not.toMatch(/Opening|Inside|Outer/);
});

test('copies only the selected word inside a Callout accordion', async () => {
  const editor = await mountClipboardEditor(
    '<Callout type="note">\n\nIntro text\n\n<Accordion title="Details">\n\nMore info\n\n</Accordion>\n\n</Callout>\n',
  );
  await openAccordion(editor);
  selectForClipboard(editor, { from: 'ore', text: 'ore' });
  const { plain, html, htmlText } = performClipboardAction(editor, 'copy');
  expect.soft(plain.replace(/\n$/, '')).toBe('ore');
  expect.soft(htmlText.trim()).toBe('ore');
  expect.soft(html).not.toMatch(/Intro text|Details|More info/);
  const receiver = await mountClipboardEditor('Paste destination.');
  pasteClipboard(receiver, { plain, html }, 'Paste destination.');
  expect(markdown.serialize(receiver.getJSON())).toBe('ore\n');
});

test('cuts only the selected callout text and removes that range', async () => {
  const editor = await mountClipboardEditor(gfmCallout);
  selectForClipboard(editor, shortSelection);
  const { plain, html, htmlText } = performClipboardAction(editor, 'cut');
  expect.soft(plain.replace(/\n$/, '')).toBe('alpha');
  expect.soft(htmlText.trim()).toBe('alpha');
  expect.soft(html).not.toMatch(/omega|Second delta tail/);
  expect(editor.state.doc.textBetween(0, editor.state.doc.content.size, '\n\n')).toBe(
    'First  then omega.\n\nSecond delta tail.',
  );
});

const completeUrl = 'https://www.example.com/docs';

describe.each([
  {
    name: 'GFM callout filename',
    paragraph: 'See AGENTS.md for details.',
    component: '> [!NOTE]\n> See AGENTS.md for details.\n',
    accordion: false,
    selected: 'AGENTS.md',
    hrefs: [],
    unselected: /\[!NOTE\]|See |for details/,
    pastes: [
      { mode: 'selection', expected: 'Before [replace](https://AGENTS.md) after.\n' },
      { mode: 'caret', expected: 'Before AGENTS.mdreplace after.\n' },
    ] as const,
  },
  {
    name: 'GFM callout complete link',
    paragraph: `See ${completeUrl} for details.`,
    component: `> [!NOTE]\n> See ${completeUrl} for details.\n`,
    accordion: false,
    selected: completeUrl,
    hrefs: [completeUrl],
    unselected: /\[!NOTE\]|See |for details/,
    pastes: [
      { mode: 'selection', expected: `Before [replace](${completeUrl}) after.\n` },
      { mode: 'caret', expected: `Before [${completeUrl}](${completeUrl})replace after.\n` },
    ] as const,
  },
  {
    name: 'expanded standalone Accordion',
    paragraph: 'More info',
    component: '<Accordion title="Details">\n\nMore info\n\n</Accordion>\n',
    accordion: true,
    selected: 'ore',
    hrefs: [],
    unselected: /Accordion|Details|info/,
    pastes: [{ mode: 'selection', expected: 'Before ore after.\n' }] as const,
  },
])('$name', ({ paragraph, component, accordion, selected, hrefs, unselected, pastes }) => {
  test.each([
    { action: 'copy', location: 'inside the component', inside: true },
    { action: 'cut', location: 'inside the component', inside: true },
    { action: 'copy', location: 'in ordinary prose', inside: false },
    { action: 'cut', location: 'in ordinary prose', inside: false },
  ] as const)(
    '$action $location carries only the selection and matches ordinary paste',
    async ({ action, inside }) => {
      const sender = await mountClipboardEditor(inside ? component : paragraph);
      if (inside && accordion) {
        await openAccordion(sender);
        await expect
          .element(page.elementLocator(sender.view.dom).getByText(paragraph, { exact: true }))
          .toBeVisible();
      }
      selectForClipboard(sender, { from: selected, text: selected });
      const before = sender.state.doc;
      const payload = performClipboardAction(sender, action);

      expect.soft(payload.plain).toBe(`${selected}\n`);
      expect.soft(payload.htmlText).toBe(selected);
      expect.soft(payload.html).not.toMatch(unselected);
      const rich = new DOMParser().parseFromString(payload.html, 'text/html');
      expect
        .soft(Array.from(rich.querySelectorAll('a'), (link) => link.getAttribute('href')))
        .toEqual(hrefs);
      if (action === 'cut') {
        expect.soft(sender.state.doc.textContent).toBe(before.textContent.replace(selected, ''));
        expect.soft(sender.state.doc.firstChild?.type).toBe(before.firstChild?.type);
      } else {
        expect.soft(sender.state.doc.eq(before)).toBe(true);
      }

      for (const { mode, expected } of pastes) {
        const receiver = await mountClipboardEditor('Before replace after.');
        pasteClipboard(receiver, payload, 'replace', mode);
        expect.soft(markdown.serialize(receiver.getJSON())).toBe(expected);
      }
    },
  );
});

const tableInAccordion =
  '<Accordion title="Control checklist" defaultOpen={true}>\n\n| Item | State |\n| --- | --- |\n| Lights | Ready |\n\n</Accordion>\n';

const intactFence = '```text\nnotify team@example.com\n```';
const proseAroundFence = `Intro start\n\n${intactFence}\n\nEnd line.\n\nTail unselected.`;
const selectedWithFence = `start\n\n${intactFence}\n\nEnd\n`;

describe.each([
  { placement: 'in prose', source: proseAroundFence },
  {
    placement: 'in a callout',
    source: `<Callout type="info">\n\n${proseAroundFence}\n\n</Callout>\n`,
  },
])('a selection enclosing a complete code block $placement', ({ source }) => {
  test.each(['copy', 'cut'] as const)(
    '%s preserves the fence and excludes unselected prose',
    async (action) => {
      const sender = await mountClipboardEditor(source);
      selectForClipboard(sender, {
        from: 'start',
        to: 'End',
        text: 'start\n\nnotify team@example.com\n\nEnd',
      });
      const before = sender.state.doc;
      const payload = performClipboardAction(sender, action);
      expect.soft(payload.plain).toBe(selectedWithFence);
      const html = new DOMParser().parseFromString(payload.html, 'text/html');
      expect
        .soft(Array.from(html.querySelectorAll('p'), (paragraph) => paragraph.textContent))
        .toEqual(['start', 'End']);
      expect.soft(html.querySelector('pre code')?.textContent).toBe('notify team@example.com\n');
      expect.soft(html.querySelector('a')).toBeNull();
      expect.soft(payload.html).not.toContain('Tail unselected.');
      if (action === 'cut') {
        const { doc } = sender.state;
        expect
          .soft(doc.textBetween(0, doc.content.size, '\n\n'))
          .toBe('Intro  line.\n\nTail unselected.');
      } else {
        expect.soft(sender.state.doc.eq(before)).toBe(true);
      }
      const receiver = await mountClipboardEditor('Paste destination.');
      pasteClipboard(receiver, payload, 'Paste destination.');
      expect(markdown.serialize(receiver.getJSON())).toBe(selectedWithFence);
    },
  );
});

const bareLinkLabel = 'www.example.com';
const bareLinkWithPath = `${bareLinkLabel}/docs`;
const precedingParagraph = 'Intro text.';

describe.each([
  {
    range: 'with a following space',
    prose: `See ${bareLinkLabel} for details.`,
    callout: `> [!NOTE]\n> See ${bareLinkLabel} for details.\n`,
    precedingBoundary: false,
    selectedText: `${bareLinkLabel} `,
    ordinaryPlain: `${bareLinkLabel}\n`,
    afterCut: 'See for details.',
  },
  {
    range: 'from the preceding paragraph boundary',
    prose: `${precedingParagraph}\n\n${bareLinkLabel} for details.`,
    callout: `> [!NOTE]\n> ${precedingParagraph}\n>\n> ${bareLinkLabel} for details.\n`,
    precedingBoundary: true,
    selectedText: `\n\n${bareLinkLabel}`,
    ordinaryPlain: `\n${bareLinkLabel}\n`,
    afterCut: `${precedingParagraph} for details.`,
  },
  {
    range: 'with a following period',
    linkLabel: bareLinkWithPath,
    prose: `See ${bareLinkWithPath}. More follows.`,
    callout: `> [!NOTE]\n> See ${bareLinkWithPath}. More follows.\n`,
    precedingBoundary: false,
    selectedText: `${bareLinkWithPath}.`,
    ordinaryPlain: `${bareLinkWithPath}.\n`,
    afterCut: 'See  More follows.',
  },
  {
    range: 'with a following unmatched closing parenthesis',
    linkLabel: bareLinkWithPath,
    prose: `See (${bareLinkWithPath}) for details.`,
    callout: `> [!NOTE]\n> See (${bareLinkWithPath}) for details.\n`,
    precedingBoundary: false,
    selectedText: `${bareLinkWithPath})`,
    ordinaryPlain: `${bareLinkWithPath})\n`,
    afterCut: 'See ( for details.',
  },
])(
  'a complete bare link $range',
  ({
    linkLabel = bareLinkLabel,
    prose,
    callout,
    precedingBoundary,
    selectedText,
    ordinaryPlain,
    afterCut,
  }) => {
    const linkHref = `http://${linkLabel}`;
    test.each([
      {
        action: 'copy',
        outcome: 'keeps callout and HTTP (known gap)',
        inside: true,
      },
      {
        action: 'cut',
        outcome: 'keeps callout and HTTP (known gap)',
        inside: true,
      },
      {
        action: 'copy',
        outcome: 'preserves the prose link destination',
        inside: false,
      },
      {
        action: 'cut',
        outcome: 'preserves the prose link destination',
        inside: false,
      },
    ] as const)('$action $outcome', async ({ action, inside }) => {
      const sender = await mountClipboardEditor(inside ? callout : prose);
      const linkStart = textPosition(sender, linkLabel);
      const linkEnd = linkStart + linkLabel.length;
      const from = precedingBoundary
        ? textPosition(sender, precedingParagraph) + precedingParagraph.length
        : linkStart;
      const to = precedingBoundary ? linkEnd : linkEnd + 1;
      sender.view.focus();
      expect(sender.commands.setTextSelection({ from, to })).toBe(true);
      const before = sender.state.doc;
      expect(sender.state.selection).toMatchObject({ from, to });
      expect(before.textBetween(from, to, '\n\n')).toBe(selectedText);
      const linkBoundary = before.resolve(linkEnd);
      expect(
        linkBoundary.nodeBefore?.marks.find((mark) => mark.type.name === 'link')?.attrs.href,
      ).toBe(linkHref);
      expect(linkBoundary.nodeAfter?.marks.some((mark) => mark.type.name === 'link')).toBe(false);

      const payload = performClipboardAction(sender, action);
      expect.soft(payload.plain).toBe(inside ? callout : ordinaryPlain);
      const rich = new DOMParser().parseFromString(payload.html, 'text/html');
      const anchor = rich.querySelector('a');
      expect.soft(anchor?.getAttribute('href')).toBe(linkHref);
      expect.soft(anchor?.textContent).toBe(linkLabel);
      expect.soft(rich.querySelector('blockquote') !== null).toBe(inside);
      if (action === 'cut') {
        expect.soft(sender.state.doc.textContent).toBe(afterCut);
      } else {
        expect.soft(sender.state.doc.eq(before)).toBe(true);
      }

      for (const mode of ['selection', 'caret'] as const) {
        const receiver = await mountClipboardEditor('Before replace after.');
        pasteClipboard(receiver, payload, 'replace', mode);
        const links: [string, unknown][] = [];
        receiver.state.doc.descendants((node) => {
          for (const mark of node.marks) {
            if (mark.type.name === 'link') links.push([node.textContent, mark.attrs.href]);
          }
        });
        expect
          .soft(links)
          .toEqual([[inside || mode === 'caret' ? linkLabel : 'replace', linkHref]]);
      }
    });
  },
);

describe('a bare link pasted over selected words', () => {
  test.each([
    {
      payload: 'a copied link',
      plain: bareLinkLabel,
      html: `<a href="http://${bareLinkLabel}/">${bareLinkLabel}</a>`,
      href: `http://${bareLinkLabel}/`,
    },
    {
      payload: 'a copied link with a spaced label',
      plain: bareLinkLabel,
      html: `<a href="http://${bareLinkLabel}/"> ${bareLinkLabel} </a>`,
      href: `http://${bareLinkLabel}/`,
    },
    {
      payload: 'a copied link whose destination differs from its label',
      plain: bareLinkLabel,
      html: `<a href="https://redirect.example/?to=${bareLinkLabel}">${bareLinkLabel}</a>`,
      href: `https://${bareLinkLabel}`,
    },
    {
      payload: 'a link covering part of the address',
      plain: bareLinkWithPath,
      html: `<a href="http://${bareLinkLabel}">${bareLinkLabel}</a>/docs`,
      href: `https://${bareLinkWithPath}`,
    },
    {
      payload: 'a link stopping before the closing parenthesis of a balanced address',
      plain: `${bareLinkLabel}/Foo_(bar)`,
      html: `<a href="http://${bareLinkLabel}/Foo_(bar">${bareLinkLabel}/Foo_(bar</a>)`,
      href: `https://${bareLinkLabel}/Foo_(bar)`,
    },
    {
      payload: 'rich text with more words',
      plain: bareLinkLabel,
      html: `<a href="http://${bareLinkLabel}/">${bareLinkLabel}</a> and more`,
      href: `https://${bareLinkLabel}`,
    },
    {
      payload: 'plain text alone',
      plain: bareLinkLabel,
      html: '',
      href: `https://${bareLinkLabel}`,
    },
  ])('links $payload to $href', async ({ plain, html, href }) => {
    const receiver = await mountClipboardEditor('Before replace after.');
    pasteClipboard(receiver, { plain, html }, 'replace');
    const links: [string, unknown][] = [];
    receiver.state.doc.descendants((node) => {
      for (const mark of node.marks) {
        if (mark.type.name === 'link') links.push([node.textContent, mark.attrs.href]);
      }
    });
    expect(links).toEqual([['replace', href]]);
  });
});

function fencedCodeCallout(code: string) {
  return `<Callout type="info">\n\nBefore the example.\n\n\`\`\`text\n${code}\n\`\`\`\n\nAfter the example.\n\n</Callout>\n`;
}

for (const { name, source, selection, expectedHtml, unexpectedHtml } of [
  {
    name: 'known gap: copying a complete www link keeps the callout because the copy guard still predicts an HTTPS target from the plain text',
    source: '> [!NOTE]\n> See www.example.com for details.\n',
    selection: { from: 'www.example.com', text: 'www.example.com' },
    expectedHtml: '<a href="http://www.example.com">',
    unexpectedHtml: 'href="https://www.example.com"',
  },
  {
    name: 'known gap: copying text in an Accordion table cell keeps the whole component to preserve table behavior',
    source: tableInAccordion,
    selection: { from: 'ead', text: 'ead' },
    expectedHtml: '<pre class="mdx-component"',
    unexpectedHtml: '>ead</p>',
  },
  {
    name: 'known gap: a clipped GFM link copies the whole callout because ordinary copy outside a component changes its target',
    source: '> [!NOTE]\n> See https://www.example.com/docs for details.\n',
    selection: {
      from: 'www.example.com/docs',
      to: ' for details',
      text: 'www.example.com/docs for details',
    },
    expectedHtml: '<a href="https://www.example.com/docs">',
    unexpectedHtml: 'href="http://www.example.com/docs"',
  },
  ...[
    { line: 'notify team@example.com', rest: 'do not alter this line', kind: 'an address' },
    { line: 'do not alter this line', rest: 'keep this other line', kind: 'a simple line' },
  ].map(({ line, rest, kind }) => ({
    name: `known gap: partial fenced code with ${kind} copies the whole callout because ordinary copy outside a component can link literal code`,
    source: fencedCodeCallout(`${line}\n${rest}`),
    selection: { from: line, text: line },
    expectedHtml: '<pre class="mdx-component"',
    unexpectedHtml: 'href="mailto:team@example.com"',
  })),
]) {
  test(name, async () => {
    const payload = await copy(source, selection);
    expect.soft(payload.plain).toBe(source);
    expect.soft(payload.html).toContain(expectedHtml);
    expect.soft(payload.html).not.toContain(unexpectedHtml);
    const receiver = await mountClipboardEditor('Before replace after.');
    pasteClipboard(receiver, payload, 'replace');
    expect(markdown.serialize(receiver.getJSON())).toBe(`Before\n\n${source}\n&#x20;after.\n`);
  });
}

test.each([
  {
    kind: "formatted editor selection, recording today's output rather than a settled result",
    fromEditor: true,
    plain: '&#x20;   **alpha**\n',
    nodeType: 'paragraph',
  },
  {
    kind: 'literal external Markdown',
    fromEditor: false,
    plain: '    **alpha**\n',
    nodeType: 'codeBlock',
  },
])('preserves ordinary paste of $kind', async ({ fromEditor, plain, nodeType }) => {
  const editor = await mountClipboardEditor('Paste destination.');
  if (fromEditor) {
    const sender = await mountClipboardEditor('Prefix    **alpha** suffix');
    selectForClipboard(sender, { from: '    ', to: 'alpha', text: '    alpha' });
    const copied = performClipboardAction(sender, 'copy');
    expect.soft(copied.plain).toBe(plain);
    expect.soft(copied.html).toContain('<strong>alpha</strong>');
    pasteClipboard(editor, copied, 'Paste destination.');
  } else {
    pasteClipboard(editor, { plain, html: '' }, 'Paste destination.');
  }
  expect(editor.state.doc.firstChild?.type.name).toBe(nodeType);
  expect(markdown.serialize(editor.getJSON())).toBe(plain);
});
