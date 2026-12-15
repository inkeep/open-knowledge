import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { syntaxHighlighting } from '@codemirror/language';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { GFM } from '@lezer/markdown';
import { afterAll, beforeAll, describe, expect, onTestFinished, test } from 'vitest';
import { commands, page } from 'vitest/browser';
import { okSyntaxHighlight } from './extensions/cm-theme';

const HEADINGS = '# H1\n## H2\n### H3\n#### H4\n##### H5\n###### H6';

let stylesheet: HTMLStyleElement;

beforeAll(async () => {
  stylesheet = document.createElement('style');
  stylesheet.textContent = await commands.buildAppStylesheet();
  document.head.append(stylesheet);
  await document.fonts.load('14px "JetBrains Mono Variable"', '#');
});

afterAll(() => stylesheet.remove());

function mountSourceEditor(ligatures?: 'normal' | 'none'): HTMLElement {
  const host = document.createElement('div');
  host.className = 'source-editor';
  Object.assign(host.style, { position: 'fixed', top: '0px', left: '0px', width: '400px' });
  document.body.append(host);
  const view = new EditorView({
    parent: host,
    state: EditorState.create({
      doc: HEADINGS,
      extensions: [
        markdown({ base: markdownLanguage, extensions: [GFM] }),
        syntaxHighlighting(okSyntaxHighlight),
        ligatures === undefined
          ? []
          : EditorView.contentAttributes.of({ style: `font-variant-ligatures: ${ligatures}` }),
      ],
    }),
  });
  onTestFinished(() => {
    view.destroy();
    host.remove();
  });
  return view.contentDOM;
}

async function paint(content: HTMLElement): Promise<string> {
  const shot = await page.screenshot({ element: content, save: false });
  content.closest('.source-editor')?.remove();
  return shot;
}

describe('heading markers in markdown source mode', () => {
  test('every # in a run of heading markers is drawn as its own glyph', async () => {
    const separateGlyphs = await paint(mountSourceEditor('none'));
    const joinedGlyphs = await paint(mountSourceEditor('normal'));
    expect(
      joinedGlyphs === separateGlyphs,
      'the source font joins runs of # into one ligature glyph, so this test can tell the two apart',
    ).toBe(false);

    const sourceMode = await paint(mountSourceEditor());
    expect(
      sourceMode === separateGlyphs,
      'source mode draws runs of # as joined ligature glyphs',
    ).toBe(true);
  });
});
