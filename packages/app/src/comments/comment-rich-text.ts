import {
  type CommentMention,
  commentFileToken,
  escapeCommentTokenText,
  isAgentMentionId,
  isUserMentionId,
  parseCommentTokens,
  serializeCommentDraft,
} from '@inkeep/openknowledge-core/comments-api';
import { stripMdExt } from '@inkeep/openknowledge-core/constants/cc1';
import { CodeBlockFidelity } from '@inkeep/openknowledge-core/extensions/code-block-fidelity';
import { sharedExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { resolveInternalHref } from '@inkeep/openknowledge-core/utils/resolve-internal-href';
import { type Editor, type JSONContent, Mark } from '@tiptap/core';
import { currentDocumentIndex } from '@/editor/page-list-cache';
import { getSharedMarkdownManager } from '@/editor/utils/md-singleton';
import { routeHref } from '@/lib/app-route';
import { hashFromListedDoc } from '@/lib/doc-hash';

export const COMMENT_FILE_CHIP_CLASS = 'font-medium text-primary underline underline-offset-2';

export const COMMENT_PERSON_CHIP_CLASS = 'rounded bg-info/10 px-0.5 font-medium text-info';

export const CommentFileMark = Mark.create({
  name: 'commentFile',
  inclusive: false,
  addAttributes() {
    return {
      target: { default: '' },
      extension: { default: '.md' },
      anchor: { default: null },
      occurrence: { default: null, rendered: false },
    };
  },
  parseHTML() {
    return [{ tag: 'a[data-comment-file]' }];
  },
  renderHTML({ HTMLAttributes }) {
    const target = String(HTMLAttributes.target ?? '');
    const anchor = typeof HTMLAttributes.anchor === 'string' ? HTMLAttributes.anchor : null;
    const hash = hashFromListedDoc(currentDocumentIndex(), stripMdExt(target), anchor);
    return [
      'a',
      {
        'data-comment-file': target,
        ...(hash === null ? {} : { href: routeHref(hash) }),
        class: COMMENT_FILE_CHIP_CLASS,
      },
      0,
    ];
  },
});

export const CommentPersonMark = Mark.create({
  name: 'commentPerson',
  inclusive: false,
  addAttributes() {
    return { userId: { default: '' } };
  },
  parseHTML() {
    return [{ tag: 'span[data-comment-person]' }];
  },
  renderHTML({ HTMLAttributes }) {
    return [
      'span',
      {
        'data-comment-person': String(HTMLAttributes.userId ?? ''),
        class: COMMENT_PERSON_CHIP_CLASS,
      },
      0,
    ];
  },
});

export const COMMENT_AGENT_CHIP_CLASS =
  'rounded bg-identity-1/10 px-0.5 font-medium text-identity-1';

export const CommentAgentMark = Mark.create({
  name: 'commentAgent',
  inclusive: false,
  addAttributes() {
    return { agentId: { default: '' } };
  },
  parseHTML() {
    return [{ tag: 'span[data-comment-agent]' }];
  },
  renderHTML({ HTMLAttributes }) {
    return [
      'span',
      {
        'data-comment-agent': String(HTMLAttributes.agentId ?? ''),
        class: COMMENT_AGENT_CHIP_CLASS,
      },
      0,
    ];
  },
});

export interface CommentRichDraft {
  body: string;
  mentions: readonly CommentMention[];
}

const MARKDOWN_EXTENSIONS = new Set([
  'starterKit',
  'docFidelity',
  'strong',
  'emphasis',
  'strike',
  'code',
  'codeBlock',
  'blockquote',
  'list',
  'listItem',
  'listBoundaryMerge',
  'link',
  'hardBreak',
  'escapeMark',
  'sourceLiteral',
  'userMention',
]);

export const commentMarkdownExtensions = sharedExtensions
  .filter((extension) => MARKDOWN_EXTENSIONS.has(extension.name))
  .map((extension) => {
    if (extension.name === 'codeBlock') return CodeBlockFidelity;
    if (extension.name === 'starterKit') return extension.configure({ undoRedo: {} });
    return extension;
  });

const markdown = getSharedMarkdownManager();

export function commentMentionKey(mention: CommentMention): string {
  return 'userId' in mention
    ? `person:${mention.userId}`
    : mention.kind === 'agent'
      ? `agent:${mention.agentId}`
      : `file:${mention.target}`;
}

function isRenderableMention(mention: CommentMention, length: number): boolean {
  if (
    !Number.isInteger(mention.start) ||
    !Number.isInteger(mention.end) ||
    mention.start < 0 ||
    mention.end > length ||
    mention.end <= mention.start
  )
    return false;
  if ('userId' in mention) return isUserMentionId(mention.userId);
  if (mention.kind === 'agent') return isAgentMentionId(mention.agentId);
  return resolveInternalHref(`/${mention.target}${mention.extension ?? '.md'}`, '') !== null;
}

function literalSourceContent(source: string, labels: ReadonlyMap<string, string>): JSONContent[] {
  const parts = parseCommentTokens(source) ?? [{ kind: 'text' as const, text: source }];
  const content: JSONContent[] = [];
  const appendText = (text: string, marks?: JSONContent['marks']) => {
    if (!text) return;
    content.push({
      type: 'text',
      text,
      marks: marks ?? [
        { type: 'sourceLiteral', attrs: { sourceRaw: escapeCommentTokenText(text) } },
      ],
    });
  };
  for (const part of parts) {
    if (part.kind === 'text') {
      appendText(part.text);
      continue;
    }
    if (part.kind === 'file') {
      appendText(part.alias ?? part.target, [
        {
          type: 'commentFile',
          attrs: { target: part.target, anchor: part.anchor, extension: part.extension },
        },
      ]);
      continue;
    }
    const person = part.kind === 'mention';
    const id = person ? part.userId : part.agentId;
    appendText(labels.get(`${person ? 'person' : 'agent'}:${id}`) ?? part.text, [
      person
        ? { type: 'commentPerson', attrs: { userId: id } }
        : { type: 'commentAgent', attrs: { agentId: id } },
    ]);
  }
  return content;
}

const COMMENT_MARKDOWN_NODE_TYPES = new Set([
  'doc',
  'paragraph',
  'text',
  'hardBreak',
  'blockquote',
  'list',
  'listItem',
  'codeBlock',
  'userMention',
]);

const COMMENT_MARKDOWN_MARK_TYPES = new Set([
  'strong',
  'emphasis',
  'strike',
  'code',
  'link',
  'escapeMark',
  'sourceLiteral',
]);

function hasUnsupportedCommentMarkdown(node: JSONContent): boolean {
  return (
    !COMMENT_MARKDOWN_NODE_TYPES.has(node.type ?? '') ||
    node.marks?.some((mark) => !COMMENT_MARKDOWN_MARK_TYPES.has(mark.type)) === true ||
    (node.content ?? []).some(hasUnsupportedCommentMarkdown)
  );
}

export function commentTextContent(node: JSONContent): string {
  if (node.type === 'text') return node.text ?? '';
  if (node.type === 'hardBreak') return '\n';
  return (
    node.content
      ?.map(commentTextContent)
      .join(['doc', 'list', 'listItem', 'blockquote'].includes(node.type ?? '') ? '\n' : '') ?? ''
  );
}

export function contentFromCommentDraft({ body, mentions }: CommentRichDraft): JSONContent {
  let end = 0;
  const valid = [...mentions]
    .sort((a, b) => a.start - b.start)
    .filter((mention) => {
      if (!isRenderableMention(mention, body.length) || mention.start < end) return false;
      end = mention.end;
      return true;
    });
  const labels = new Map(
    valid.map((mention) => [commentMentionKey(mention), body.slice(mention.start, mention.end)]),
  );
  const source = serializeCommentDraft(body, valid);
  const fileMentionByAnchor = new Map<
    string,
    { mention: Extract<CommentMention, { kind: 'file' }>; label: string }
  >();
  let parseBody = body;
  let offset = 0;
  const parseMentions = valid.map((mention, index) => {
    const start = mention.start + offset;
    const end = mention.end + offset;
    if ('userId' in mention || mention.kind !== 'file') return { ...mention, start, end };
    const label = body.slice(mention.start, mention.end);
    const placeholder = `okfilealias${index}`;
    let anchor = `comment-file-${index}`;
    while (source.includes(anchor) || fileMentionByAnchor.has(anchor)) anchor += 'x';
    fileMentionByAnchor.set(anchor, { mention, label });
    parseBody = parseBody.slice(0, start) + placeholder + parseBody.slice(end);
    offset += placeholder.length - (mention.end - mention.start);
    return { ...mention, start, end: start + placeholder.length, anchor };
  });
  let parsed: JSONContent;
  try {
    parsed = markdown.parse(serializeCommentDraft(parseBody, parseMentions));
  } catch {
    console.warn('Comment Markdown parse failed; preserving the source text.');
    return {
      type: 'doc',
      content: [{ type: 'paragraph', content: literalSourceContent(source, labels) }],
    };
  }
  if (hasUnsupportedCommentMarkdown(parsed)) {
    return {
      type: 'doc',
      content: [{ type: 'paragraph', content: literalSourceContent(source, labels) }],
    };
  }

  function decorate(node: JSONContent, literal = false): JSONContent[] {
    if (node.type === 'userMention') {
      const userId = String(node.attrs?.userId ?? '');
      return [
        {
          type: 'text',
          text: labels.get(`person:${userId}`) ?? userId,
          marks: [...(node.marks ?? []), { type: 'commentPerson', attrs: { userId } }],
        },
      ];
    }
    if (node.content) {
      return [
        {
          ...node,
          content: node.content.flatMap((child) =>
            decorate(child, literal || node.type === 'codeBlock'),
          ),
        },
      ];
    }
    if (node.type !== 'text' || !node.text) return [node];
    if (literal || node.marks?.some((mark) => mark.type === 'code')) return [node];
    const link = node.marks?.find((mark) => mark.type === 'link');
    const href = typeof link?.attrs?.href === 'string' ? link.attrs.href : null;
    const target = href === null ? null : resolveInternalHref(href, '');
    if (target && href !== null) {
      const fileBinding = fileMentionByAnchor.get(target.anchor ?? '');
      const parsedFile = fileBinding
        ? null
        : parseCommentTokens('[x](<' + href + '>)')?.find((part) => part.kind === 'file');
      const extension = fileBinding
        ? (fileBinding.mention.extension ??
          (fileBinding.mention.target.endsWith('.mdx') ? '.mdx' : '.md'))
        : parsedFile?.kind === 'file'
          ? parsedFile.extension
          : /\.mdx(?:#|$)/i.test(href)
            ? '.mdx'
            : '.md';
      return [
        {
          ...node,
          ...(fileBinding ? { text: fileBinding.label } : {}),
          marks: [
            ...(node.marks ?? []).filter((mark) => mark.type !== 'link'),
            {
              type: 'commentFile',
              attrs: {
                target: fileBinding ? fileBinding.mention.target : target.docName,
                anchor: fileBinding
                  ? (fileBinding.mention.anchor ?? null)
                  : parsedFile?.kind === 'file'
                    ? parsedFile.anchor
                    : target.anchor,
                extension,
                occurrence: fileBinding ? target.anchor : null,
              },
            },
          ],
        },
      ];
    }
    if (node.marks?.some((mark) => mark.type === 'escapeMark')) return [node];
    const parts = parseCommentTokens(node.text);
    if (!parts?.some((part) => part.kind !== 'text')) return [node];
    return parts.map((part) => {
      if (part.kind === 'text') return { ...node, text: part.text };
      if (part.kind === 'file')
        return {
          ...node,
          text: part.alias ?? part.target,
          marks: [
            ...(node.marks ?? []),
            {
              type: 'commentFile',
              attrs: { target: part.target, anchor: part.anchor, extension: part.extension },
            },
          ],
        };
      const person = part.kind === 'mention';
      const id = person ? part.userId : part.agentId;
      return {
        ...node,
        text: labels.get(`${person ? 'person' : 'agent'}:${id}`) ?? part.text,
        marks: [
          ...(node.marks ?? []),
          person
            ? { type: 'commentPerson', attrs: { userId: id } }
            : { type: 'commentAgent', attrs: { agentId: id } },
        ],
      };
    });
  }

  return decorate(parsed)[0];
}

function literalTokenContent(node: JSONContent): JSONContent[] {
  const text = node.text ?? '';
  const content: JSONContent[] = [];
  let cursor = 0;
  for (const match of text.matchAll(/(\\*)(<@|\[\[)/g)) {
    if (match.index > cursor) content.push({ ...node, text: text.slice(cursor, match.index) });
    const sourceRaw = escapeCommentTokenText(match[0]);
    content.push({
      ...node,
      text: match[0],
      marks: [
        ...(node.marks ?? []).filter((mark) => mark.type !== 'sourceLiteral'),
        { type: 'sourceLiteral', attrs: { sourceRaw } },
      ],
    });
    cursor = match.index + match[0].length;
  }
  if (cursor < text.length) content.push({ ...node, text: text.slice(cursor) });
  return content.length ? content : [node];
}

export function commentDraftFromEditor(editor: Editor): CommentRichDraft {
  const editorContent = editor.getJSON();
  const serializedContent = JSON.stringify(editorContent);
  let suffix = 0;
  while (serializedContent.includes(`okcommentcontrol${suffix}`)) suffix += 1;
  const controlPrefix = `okcommentcontrol${suffix}`;
  const sourceReplacements = new Map<string, string>();
  let fileSequence = 0;
  function protectLiteralControls(text: string): string {
    return text.replace(/[\r\n\t]/g, (character) => {
      const token = `${controlPrefix}x${character.charCodeAt(0)}x`;
      sourceReplacements.set(token, character);
      return token;
    });
  }
  const labels = new Map<string, string[]>();
  function remember(key: string, label: string) {
    const values = labels.get(key) ?? [];
    values.push(label);
    labels.set(key, values);
  }

  function encode(node: JSONContent, literal = false): JSONContent[] {
    if (node.content) {
      const content: JSONContent[] = [];
      for (const child of node.content) {
        const previous = content.at(-1);
        const mark = child.marks?.find((item) => item.type.startsWith('comment'));
        const previousMark = previous?.marks?.find((item) => item.type.startsWith('comment'));
        if (
          mark &&
          previousMark &&
          previous?.type === 'text' &&
          child.type === 'text' &&
          JSON.stringify(mark) === JSON.stringify(previousMark)
        ) {
          previous.text = (previous.text ?? '') + (child.text ?? '');
          previous.marks = previous.marks?.filter((item) =>
            child.marks?.some((other) => JSON.stringify(item) === JSON.stringify(other)),
          );
        } else content.push({ ...child });
      }
      return [
        {
          ...node,
          content: content.flatMap((child) => encode(child, literal || node.type === 'codeBlock')),
        },
      ];
    }
    if (node.type !== 'text' || !node.text) return [node];
    const literalText = literal || node.marks?.some((mark) => mark.type === 'code');
    const mark = literalText
      ? undefined
      : node.marks?.find((item) => item.type.startsWith('comment'));
    const marks = (node.marks ?? []).filter((item) => !item.type.startsWith('comment'));
    if (mark?.type === 'commentPerson' || mark?.type === 'commentAgent') {
      const person = mark.type === 'commentPerson';
      const id = String(person ? mark.attrs?.userId : mark.attrs?.agentId);
      remember(`${person ? 'person' : 'agent'}:${id}`, node.text);
      return [{ type: 'userMention', attrs: { userId: person ? id : `a:${id}` }, marks }];
    }
    if (mark?.type === 'commentFile') {
      const target = String(mark.attrs?.target ?? '');
      const extension = mark.attrs?.extension === '.mdx' ? '.mdx' : '.md';
      const anchor = typeof mark.attrs?.anchor === 'string' ? mark.attrs.anchor : null;
      const userId = `${controlPrefix}file${fileSequence++}`;
      sourceReplacements.set(
        `<@${userId}>`,
        commentFileToken(target, node.text, anchor, extension),
      );
      return [{ type: 'userMention', attrs: { userId }, marks }];
    }
    if (marks.some((item) => item.type === 'sourceLiteral')) {
      return [
        {
          ...node,
          text: protectLiteralControls(node.text),
          marks: marks.map((item) =>
            item.type === 'sourceLiteral' && typeof item.attrs?.sourceRaw === 'string'
              ? {
                  ...item,
                  attrs: { ...item.attrs, sourceRaw: protectLiteralControls(item.attrs.sourceRaw) },
                }
              : item,
          ),
        },
      ];
    }
    if (literalText || marks.some((item) => item.type === 'escapeMark'))
      return [{ ...node, marks }];
    return literalTokenContent({ ...node, marks });
  }

  function withoutTrailingHardBreak(node: JSONContent): JSONContent {
    const content = [...(node.content ?? [])];
    if (node.type === 'paragraph') {
      while (content.at(-1)?.type === 'hardBreak') content.pop();
    } else if (content.length > 0) {
      content[content.length - 1] = withoutTrailingHardBreak(content[content.length - 1]);
    }
    return { ...node, ...(node.content ? { content } : {}) };
  }

  if (!editor.getText().trim()) return { body: '', mentions: [] };

  const encoded = encode(editorContent)[0];
  let source = markdown.serialize(withoutTrailingHardBreak(encoded)).replace(/\n$/, '');
  for (const [token, character] of sourceReplacements)
    source = source.replaceAll(token, () => character);
  const parts = parseCommentTokens(source);
  if (parts === null) throw new Error('Invalid comment mention tokens');
  let body = '';
  const mentions: CommentMention[] = [];
  for (const part of parts) {
    if (part.kind === 'text') {
      body += part.text;
      continue;
    }
    const key =
      part.kind === 'mention'
        ? `person:${part.userId}`
        : part.kind === 'agent'
          ? `agent:${part.agentId}`
          : `file:${part.target}`;
    const label =
      part.kind === 'file' ? (part.alias ?? part.target) : (labels.get(key)?.shift() ?? part.text);
    const start = body.length;
    body += label;
    mentions.push(
      part.kind === 'mention'
        ? { userId: part.userId, start, end: body.length }
        : part.kind === 'agent'
          ? { kind: 'agent', agentId: part.agentId, start, end: body.length }
          : {
              kind: 'file',
              target: part.target,
              anchor: part.anchor,
              extension: part.extension,
              start,
              end: body.length,
            },
    );
  }
  return { body, mentions };
}
