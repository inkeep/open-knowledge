import Highlight from '@tiptap/extension-highlight';
import { TableRow } from '@tiptap/extension-table';
import StarterKit from '@tiptap/starter-kit';
import { BlockquoteFidelity } from './blockquote-fidelity.ts';
import { DocumentCodeBlockFidelity } from './code-block-fidelity.ts';
import { CodeMarkFidelity } from './code-mark-fidelity.ts';
import { CommentBlock } from './comment-block.ts';
import { CommentMark } from './comment-mark.ts';
import { CommentThreadMark } from './comment-thread-mark.ts';
import { DocFidelity } from './doc-fidelity.ts';
import { EmphasisFidelity, StrongFidelity } from './emphasis-fidelity.ts';
import { EscapeMark } from './escape-mark.ts';
import { FootnoteDefinition } from './footnote-definition.ts';
import { FootnoteReference } from './footnote-reference.ts';
import { HardBreakFidelity } from './hard-break-fidelity.ts';
import { HeadingFidelity } from './heading-fidelity.ts';
import { HtmlBlockFidelity } from './html-block-fidelity.ts';
import { ImageReferenceFidelity } from './image-reference-fidelity.ts';
import { ImageSrcFidelity } from './image-src-fidelity.ts';
import { JsxComponent } from './jsx-component.ts';
import { JsxInline } from './jsx-inline.ts';
import { LinkFidelity } from './link-fidelity.ts';
import { LinkRefDefFidelity } from './link-ref-def-fidelity.ts';
import { List, ListItem } from './list.ts';
import { ListBoundaryMerge } from './list-boundary-merge.ts';
import { MathInline } from './math-inline.ts';
import { PlainTextClipboard } from './plain-text-clipboard.ts';
import { RawMdxFallback } from './raw-mdx-fallback.ts';
import { SourceLiteralMark } from './source-literal-mark.ts';
import { StrikeFidelity } from './strike-fidelity.ts';
import { TableCellFidelity, TableFidelity, TableHeaderFidelity } from './table-fidelity.ts';
import { Tag } from './tag.ts';
import { ThematicBreakFidelity } from './thematic-break-fidelity.ts';
import { UnderlineFidelity } from './underline-fidelity.ts';
import { UserMention } from './user-mention.ts';
import { WikiLink } from './wiki-link.ts';
import { WikiLinkEmbed } from './wiki-link-embed.ts';

export type { ListItemOptions } from './list.ts';

export const DROP_CURSOR_OPTIONS = {
  color: 'color-mix(in oklch, var(--primary) 50%, transparent)',
  width: 2,
} as const;

export const sharedExtensions = [
  JsxComponent,
  RawMdxFallback,
  JsxInline,
  MathInline,
  WikiLink,
  UserMention,
  WikiLinkEmbed,
  Tag,
  List,
  ListItem,
  EmphasisFidelity,
  StrongFidelity,
  StrikeFidelity,
  UnderlineFidelity,
  CodeMarkFidelity,
  DocumentCodeBlockFidelity,
  BlockquoteFidelity,
  HeadingFidelity,
  ThematicBreakFidelity,
  LinkFidelity,
  HtmlBlockFidelity,
  LinkRefDefFidelity,
  HardBreakFidelity,
  EscapeMark,
  DocFidelity,
  SourceLiteralMark,
  PlainTextClipboard,
  StarterKit.configure({
    trailingNode: false,
    undoRedo: false,
    bulletList: false,
    orderedList: false,
    listItem: false,
    listKeymap: {
      listTypes: [{ itemName: 'listItem', wrapperNames: ['list'] }],
    },
    italic: false,
    bold: false,
    strike: false,
    underline: false,
    code: false,
    codeBlock: false,
    heading: false,
    horizontalRule: false,
    hardBreak: false,
    link: false,
    blockquote: false,
    dropcursor: DROP_CURSOR_OPTIONS,
  }),
  ListBoundaryMerge,
  TableFidelity.configure({
    resizable: true,
  }),
  TableRow,
  TableHeaderFidelity,
  TableCellFidelity,
  ImageSrcFidelity.configure({ inline: true }),
  ImageReferenceFidelity,
  Highlight,
  CommentMark,
  CommentBlock,
  FootnoteReference,
  FootnoteDefinition,
  CommentThreadMark,
];
