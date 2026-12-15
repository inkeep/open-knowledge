import {
  type CommentMessage,
  serializeCommentDraft,
} from '@inkeep/openknowledge-core/comments-api';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { createTargetNamespace } from '@inkeep/openknowledge-core/utils/target-namespace';
import { Editor } from '@tiptap/core';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { documentIndexOf } from '@/editor/document-index';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import { getSharedMarkdownManager } from '@/editor/utils/md-singleton';
import { draftFromCommentMessage } from './comment-mention-draft';
import {
  CommentAgentMark,
  CommentFileMark,
  CommentPersonMark,
  commentDraftFromEditor,
  commentMarkdownExtensions,
  contentFromCommentDraft,
} from './comment-rich-text';

const editors: Editor[] = [];
beforeEach(() => {
  const paths = ['guides/intro.mdx', 'notes/a.md'];
  setPageListCache({
    pages: createTargetNamespace('document', paths),
    folderPaths: new Set(),
    pagesBySlug: new Map(),
    documentIndex: documentIndexOf(
      new Map(paths.map((path) => [path, storedDocumentPath(path)])),
      true,
    ),
  });
});
afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
  __resetPageListCacheForTests();
});

function create(
  body: string,
  mentions: Parameters<typeof contentFromCommentDraft>[0]['mentions'] = [],
) {
  const editor = new Editor({
    extensions: [
      ...commentMarkdownExtensions,
      CommentAgentMark,
      CommentFileMark,
      CommentPersonMark,
    ],
    content: contentFromCommentDraft({ body, mentions }),
  });
  editors.push(editor);
  return editor;
}

test('round-trips Markdown formatting and basic blocks through the actual comment editor', () => {
  const source =
    '**Bold** *italic* ~~removed~~ `code` [guide](https://example.com)\n\n- one\n- two\n\n> quote\n\n```ts\nconst ready = true;\n```';
  expect(contentFromCommentDraft({ body: source, mentions: [] })).toEqual(
    getSharedMarkdownManager().parse(source),
  );
  const editor = create(source);
  const draft = commentDraftFromEditor(editor);
  const reopened = create(serializeCommentDraft(draft.body, draft.mentions));
  expect(reopened.view.dom.querySelector('strong')?.textContent).toBe('Bold');
  expect(reopened.view.dom.querySelector('em')?.textContent).toBe('italic');
  expect(reopened.view.dom.querySelector('s')?.textContent).toBe('removed');
  expect(reopened.view.dom.querySelector('blockquote')?.textContent).toBe('quote');
  expect(reopened.view.dom.querySelectorAll('li')).toHaveLength(2);
  expect(reopened.getText()).toContain('const ready = true;');
  expect(reopened.getHTML()).toContain('href="https://example.com"');
});

test('retains formatted person and agent identities through Markdown serialization', () => {
  const body = '**Alex** and *Codex*';
  const editor = create(body, [
    { userId: 'usr_7km2xp9qa4ls', start: 2, end: 6 },
    {
      kind: 'agent',
      agentId: 'codex-acp',
      start: body.indexOf('Codex'),
      end: body.indexOf('Codex') + 5,
    },
  ]);
  const draft = commentDraftFromEditor(editor);
  expect(serializeCommentDraft(draft.body, draft.mentions)).toBe(
    '**<@usr_7km2xp9qa4ls>** and *<@a:codex-acp>*',
  );
});

test('keeps Unicode emoji and mention offsets intact', () => {
  const body = '👩🏽‍💻 **Alex** 🇺🇸';
  const start = body.indexOf('Alex');
  const editor = create(body, [{ userId: 'usr_7km2xp9qa4ls', start, end: start + 4 }]);
  const draft = commentDraftFromEditor(editor);
  expect(serializeCommentDraft(draft.body, draft.mentions)).toBe(
    '👩🏽‍💻 **<@usr_7km2xp9qa4ls>** 🇺🇸',
  );
  expect(draft.body.slice(draft.mentions[0].start, draft.mentions[0].end)).toBe('Alex');
});

test('does not activate literal tokens or tokens in inline and fenced code', () => {
  for (const source of [
    '<@usr_7km2xp9qa4ls>',
    '`<@a:codex-acp>`',
    '```text\n<@usr_7km2xp9qa4ls>\n```',
  ]) {
    const editor = create(source);
    const draft = commentDraftFromEditor(editor);
    expect(draft.mentions).toEqual([]);
    expect(editor.getText()).toContain(
      source.includes('codex') ? '<@a:codex-acp>' : '<@usr_7km2xp9qa4ls>',
    );
    expect(parseStored(draft)).toEqual([]);
  }
});

function parseStored(draft: ReturnType<typeof commentDraftFromEditor>) {
  const reopened = create(draft.body, draft.mentions);
  return commentDraftFromEditor(reopened).mentions;
}

test('preserves file aliases, extension and anchor when formatting surrounds a file mention', () => {
  const body = '**Plan**';
  const editor = create(body, [
    { kind: 'file', target: 'notes/a plan.mdx', anchor: 'next', start: 2, end: 6 },
  ]);
  const draft = commentDraftFromEditor(editor);
  const source = serializeCommentDraft(draft.body, draft.mentions);
  expect(source).toBe('**[Plan](/notes/a%20plan.mdx#next)**');
});

test('keeps mention identities visible when unsupported Markdown falls back to literal text', () => {
  const body = '# Heading Alex and Codex';
  const editor = create(body, [
    { userId: 'usr_7km2xp9qa4ls', start: body.indexOf('Alex'), end: body.indexOf('Alex') + 4 },
    {
      kind: 'agent',
      agentId: 'codex-acp',
      start: body.indexOf('Codex'),
      end: body.indexOf('Codex') + 5,
    },
  ]);
  expect(editor.view.dom.querySelector('[data-comment-person]')?.textContent).toBe('Alex');
  expect(editor.view.dom.querySelector('[data-comment-agent]')?.textContent).toBe('Codex');
});

test('ignores invalid and overlapping restored mention ranges without crashing', () => {
  const editor = create('Alex', [
    { userId: 'usr_7km2xp9qa4ls', start: 0, end: 4 },
    { userId: 'usr_7km2xp9qa4ls', start: 0, end: 4 },
    { userId: 'usr_7km2xp9qa4ls', start: 0.5, end: 4 },
  ]);
  expect(editor.getText()).toBe('Alex');
  expect(editor.view.dom.querySelectorAll('[data-comment-person]')).toHaveLength(1);
});

test('literalizes unsupported multi-block Markdown and keeps all source visible after save and reopen', () => {
  for (const source of [
    '# Heading\n\nParagraph text',
    '| first | second |\n| --- | --- |\n| cell A | cell B |',
    'before\n\n---\n\nafter',
    'see #bug and **this**',
    '**Before** <u>underlined</u>',
    '**Before** <ins>inserted</ins>',
    '**Before** <mark>highlighted</mark>',
    '**Before** ==highlighted==',
    '**Before** <img/>',
    '**Before** <video/>',
    '**Before** <audio/>',
    '**Before** <Callout>component</Callout>',
  ]) {
    const editor = create(source);
    expect(editor.getText()).toBe(source);
    const draft = commentDraftFromEditor(editor);
    const stored = serializeCommentDraft(draft.body, draft.mentions);
    for (const marker of ['# Heading', '| first | second |', '---']) {
      if (source.includes(marker)) expect(stored).toContain(marker);
    }
    const reopened = create(stored);
    expect(reopened.getText()).toBe(source);
  }
});

test('preserves a literal div tag without literalizing supported formatting around it', () => {
  const source = '<div>Raw HTML</div>\n\n**This stays formatted**';
  const editor = create(source);
  expect(editor.getText()).toBe('<div>Raw HTML</div>\n\nThis stays formatted');
  expect(editor.view.dom.querySelector('p')?.textContent).toBe('<div>Raw HTML</div>');
  expect(editor.view.dom.querySelector('strong')?.textContent).toBe('This stays formatted');
  const draft = commentDraftFromEditor(editor);
  const stored = serializeCommentDraft(draft.body, draft.mentions);
  expect(stored).toContain('<div>Raw HTML</div>');
  const reopened = create(stored);
  expect(reopened.getText()).toBe(editor.getText());
  expect(reopened.view.dom.querySelector('strong')?.textContent).toBe('This stays formatted');
});

test.each(['<br>', '<br />'])('renders %s as a line break with surrounding formatting', (tag) => {
  const editor = create(`**Before**${tag}After`);
  expect(editor.view.dom.querySelector('br')).toBeTruthy();
  expect(editor.view.dom.querySelector('strong')?.textContent).toBe('Before');
  const draft = commentDraftFromEditor(editor);
  const reopened = create(draft.body, draft.mentions);
  expect(reopened.view.dom.querySelector('br')).toBeTruthy();
  expect(reopened.view.dom.querySelector('strong')?.textContent).toBe('Before');
  expect(reopened.getText()).toContain('After');
});

test('does not throw or create an agent chip for malformed restored agent IDs', () => {
  const editor = create('Codex', [{ kind: 'agent', agentId: 'bad> id', start: 0, end: 5 }]);
  expect(editor.getText()).toBe('Codex');
  expect(editor.view.dom.querySelector('[data-comment-agent]')).toBeNull();
});

test('drops only terminal hard breaks and leaves internal breaks intact', () => {
  const editor = new Editor({
    extensions: [
      ...commentMarkdownExtensions,
      CommentAgentMark,
      CommentFileMark,
      CommentPersonMark,
    ],
    content: {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'before' },
            { type: 'hardBreak' },
            { type: 'text', text: 'after' },
            { type: 'hardBreak' },
          ],
        },
      ],
    },
  });
  editors.push(editor);
  const draft = commentDraftFromEditor(editor);
  expect(draft.body).toBe('before\\\nafter');
  expect(serializeCommentDraft(draft.body, draft.mentions)).not.toContain('<br />');
  const reopened = create(draft.body, draft.mentions);
  expect(reopened.getText()).toBe('before\nafter');

  const breaksOnly = new Editor({
    extensions: [
      ...commentMarkdownExtensions,
      CommentAgentMark,
      CommentFileMark,
      CommentPersonMark,
    ],
    content: {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'hardBreak' }] }],
    },
  });
  editors.push(breaksOnly);
  const empty = commentDraftFromEditor(breaksOnly);
  expect(empty.body).toBe('');
  expect(serializeCommentDraft(empty.body, empty.mentions)).toBe('');

  const whitespace = create('   ');
  const whitespaceDraft = commentDraftFromEditor(whitespace);
  expect(whitespaceDraft).toEqual({ body: '', mentions: [] });
});

test.each(['__init__', '_draft_'])(
  'keeps escaped file label %s bound through edit and save',
  (label) => {
    const editor = create(label, [
      { kind: 'file', target: 'notes/file.md', start: 0, end: label.length },
    ]);
    expect(editor.view.dom.querySelector('[data-comment-file]')?.textContent).toBe(label);
    const draft = commentDraftFromEditor(editor);
    expect(draft.mentions).toMatchObject([{ kind: 'file', target: 'notes/file.md' }]);
    expect(serializeCommentDraft(draft.body, draft.mentions)).toContain('/notes/file.md');
  },
);

test('repeated file mentions keep their distinct literal labels', () => {
  const body = '__init__ and _draft_';
  const editor = create(body, [
    { kind: 'file', target: 'notes/file.md', start: 0, end: 8 },
    { kind: 'file', target: 'notes/file.md', start: 13, end: 20 },
  ]);
  expect(
    [...editor.view.dom.querySelectorAll('[data-comment-file]')].map((node) => node.textContent),
  ).toEqual(['__init__', '_draft_']);
  const draft = commentDraftFromEditor(editor);
  expect(draft.mentions.map((mention) => draft.body.slice(mention.start, mention.end))).toEqual([
    '__init__',
    '_draft_',
  ]);
});

test('restores each file mention label independently across target spellings and adjacent links', () => {
  const message = {
    body: '[[guides/intro.mdx|__init__]][[notes/a.md|First]][[notes/a|Second]]',
  } as CommentMessage;
  const restored = draftFromCommentMessage(message);
  const editor = create(restored.body, restored.mentions);
  const labels = () =>
    [...editor.view.dom.querySelectorAll('[data-comment-file]')].map((node) => node.textContent);
  expect(labels()).toEqual(['__init__', 'First', 'Second']);
  expect(editor.view.dom.querySelectorAll('[data-comment-file]')).toHaveLength(3);
  expect(
    [...editor.view.dom.querySelectorAll('[data-comment-file]')].map((node) =>
      node.getAttribute('href'),
    ),
  ).toEqual(['#/guides/intro.mdx', '#/notes/a.md', '#/notes/a.md']);

  const draft = commentDraftFromEditor(editor);
  const stored = serializeCommentDraft(draft.body, draft.mentions);
  expect(stored).toContain('intro.mdx');
  expect(stored).not.toContain('comment-file-');
  expect(stored).not.toContain('okfilealias');
  expect(stored).not.toContain('okcommentcontrol');
  const reopened = create(draft.body, draft.mentions);
  expect(
    [...reopened.view.dom.querySelectorAll('[data-comment-file]')].map((node) => node.textContent),
  ).toEqual(['__init__', 'First', 'Second']);
  expect(reopened.view.dom.querySelectorAll('[data-comment-file]')).toHaveLength(3);
});

test('restores labels from reference-style links without taking another mention label', () => {
  const message = {
    body: '[first][doc] [[notes/a|__init__]] [second][doc]\n\n[doc]: /notes/a.md',
  } as CommentMessage;
  const restored = draftFromCommentMessage(message);
  const editor = create(restored.body, restored.mentions);
  const labels = [...editor.view.dom.querySelectorAll('[data-comment-file]')].map(
    (node) => node.textContent,
  );
  expect(labels.filter((label) => label === '__init__')).toHaveLength(1);
  expect(editor.view.dom.textContent).toContain('first');
  expect(editor.view.dom.textContent).toContain('second');
  expect(editor.getText()).toContain('__init__');
  const draft = commentDraftFromEditor(editor);
  expect(draft.mentions.map((mention) => draft.body.slice(mention.start, mention.end))).toContain(
    '__init__',
  );
});

test('round-trips a percent-encoded file anchor once and builds the navigation hash', () => {
  const restored = draftFromCommentMessage({
    body: '[Section](/notes/a.md#Some%20Heading)',
  } as CommentMessage);
  expect(restored.mentions).toMatchObject([{ kind: 'file', anchor: 'Some Heading' }]);
  const editor = create(restored.body, restored.mentions);
  const chip = editor.view.dom.querySelector('[data-comment-file]');
  expect(chip?.getAttribute('href')).toBe('#/notes/a.md#Some%20Heading');

  const draft = commentDraftFromEditor(editor);
  const stored = serializeCommentDraft(draft.body, draft.mentions);
  expect(stored).toContain('#Some%20Heading');
  expect(stored).not.toContain('#Some%2520Heading');
  expect(draftFromCommentMessage({ body: stored } as CommentMessage).mentions).toMatchObject([
    { kind: 'file', anchor: 'Some Heading' },
  ]);
});

test.each([
  ['Some%20Heading', 'Some Heading', 'Some%20Heading'],
  ['100%', '100%', '100%25'],
])(
  'round-trips file anchor fragment %s without double encoding',
  (fragment, anchor, storedFragment) => {
    const restored = draftFromCommentMessage({
      body: `[Section](/notes/a.md#${fragment})`,
    } as CommentMessage);
    expect(restored.mentions).toMatchObject([{ kind: 'file', anchor }]);
    const editor = create(restored.body, restored.mentions);
    expect(editor.view.dom.querySelector('[data-comment-file]')?.getAttribute('href')).toBe(
      `#/notes/a.md#${storedFragment}`,
    );
    const draft = commentDraftFromEditor(editor);
    const stored = serializeCommentDraft(draft.body, draft.mentions);
    expect(stored).toContain(`#${storedFragment}`);
    expect(draftFromCommentMessage({ body: stored } as CommentMessage).mentions).toMatchObject([
      { kind: 'file', anchor },
    ]);
  },
);

test.each(['$$', '$&', `$${String.fromCharCode(96)}`, "$'"])(
  'preserves file-label replacement text %s after editing surrounding body text',
  (marker) => {
    const label = `Budget ${marker} plan`;
    const editor = create(`${label} before`, [
      { kind: 'file', target: 'notes/file.md', start: 0, end: label.length },
    ]);
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, ' edited');
    const draft = commentDraftFromEditor(editor);
    expect(draft.body).toBe(`${label} before edited`);
    expect(draft.mentions.map((mention) => draft.body.slice(mention.start, mention.end))).toEqual([
      label,
    ]);
    const stored = serializeCommentDraft(draft.body, draft.mentions);
    const reopened = draftFromCommentMessage({ body: stored } as CommentMessage);
    expect(reopened.body).toBe(`${label} before edited`);
    expect(
      reopened.mentions.map((mention) => reopened.body.slice(mention.start, mention.end)),
    ).toEqual([label]);
  },
);

test('keeps math blocks and footnote definitions visible and editable as literal source', () => {
  const source = 'Before\n\n$$\nx^2 + y^2\n$$\n\n[^1]: Keep this definition\n\nAfter [^1]';
  const editor = create(source);
  expect(editor.getText()).toBe(source);
  const draft = commentDraftFromEditor(editor);
  const stored = serializeCommentDraft(draft.body, draft.mentions);
  expect(stored).toContain('$$');
  expect(stored).toContain('x^2 + y^2');
  expect(stored).toContain('^1');
  expect(stored).toContain('Keep this definition');
  const reopened = create(draft.body, draft.mentions);
  expect(reopened.getText()).toBe(source);
});
