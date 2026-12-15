import type { Code, Nodes as MdastNodes } from 'mdast';
import {
  ALLOWED_AUDIO_MIME_TYPES,
  ALLOWED_IMAGE_MIME_TYPES,
  ALLOWED_PDF_MIME_TYPES,
  ALLOWED_VIDEO_MIME_TYPES,
} from '../constants/upload.ts';
import { selectFenceChar } from '../markdown/code-fence.ts';
import { setHtmlAttribute } from '../markdown/html-attribute.ts';
import { authoredImageUrl } from '../markdown/resolve-image-url.ts';
import { emitMdxJsx } from '../markdown/serialize-helpers.ts';
import { isLoomUrl } from '../utils/loom-embed.ts';
import { isVimeoUrl } from '../utils/vimeo-embed.ts';
import { parseYouTubeUrl } from '../utils/youtube-embed.ts';
import type { JsxComponentMeta, PropDef, PropDefString } from './types.ts';

const calloutProps: PropDef[] = [
  {
    name: 'type',
    type: 'enum',
    enumValues: [
      'note',
      'tip',
      'important',
      'warning',
      'caution',
      'abstract',
      'info',
      'todo',
      'success',
      'question',
      'failure',
      'danger',
      'bug',
      'example',
      'quote',
    ],
    defaultValue: 'note',
    required: false,
    description: 'Callout variant',
  },
  {
    name: 'title',
    type: 'string',
    required: false,
    description: 'Optional heading shown above the body',
    shownAsText: true,
  },
  {
    name: 'icon',
    type: 'string',
    required: false,
    advanced: true,
    description: 'Custom lucide icon override (e.g. `lucide:Lightbulb`)',
    iconPicker: true,
  },
  {
    name: 'color',
    type: 'string',
    required: false,
    advanced: true,
    description: 'Optional accent color override (hex — e.g. `#F05032`)',
    colorPicker: true,
  },
  {
    name: 'collapsible',
    type: 'boolean',
    required: false,
    defaultValue: false,
    advanced: true,
    description:
      'Render as a foldable `<details>`; in the blockquote form, `> [!TYPE]+` starts open and `> [!TYPE]-` starts closed',
  },
  {
    name: 'defaultOpen',
    type: 'boolean',
    required: false,
    defaultValue: true,
    advanced: true,
    description: 'When collapsible, start in the open state',
    hideWhen: (values) => values.collapsible !== true,
  },
  {
    name: 'children',
    type: 'reactnode',
    required: true,
    description: 'Callout content',
  },
];

const htmlImgProps: PropDef[] = [
  {
    name: 'src',
    type: 'string',
    required: true,
    defaultValue: '',
    description: 'Image source URL',
    accept: ALLOWED_IMAGE_MIME_TYPES,
    autoFocus: true,
  },
  {
    name: 'alt',
    type: 'string',
    required: true,
    description: 'Alt text',
  },
  {
    name: 'width',
    type: 'number',
    required: false,
    advanced: true,
    description: 'Image width',
  },
  {
    name: 'height',
    type: 'number',
    required: false,
    advanced: true,
    description: 'Image height',
  },
  {
    name: 'srcset',
    type: 'string',
    required: false,
    advanced: true,
    description: 'Responsive image candidate set (e.g. "x.png 1x, y.png 2x")',
  },
  {
    name: 'sizes',
    type: 'string',
    required: false,
    advanced: true,
    description: 'Responsive image sizes hint paired with srcset',
  },
  {
    name: 'loading',
    type: 'enum',
    enumValues: ['eager', 'lazy'],
    defaultValue: 'lazy',
    required: false,
    advanced: true,
    omitOnDefault: true,
    description: 'Native img loading strategy (defaults to lazy)',
  },
  {
    name: 'title',
    type: 'string',
    required: false,
    advanced: true,
    description: 'Native HTML title attribute (tooltip)',
  },
  {
    name: 'decoding',
    type: 'enum',
    enumValues: ['sync', 'async', 'auto'],
    defaultValue: 'auto',
    required: false,
    advanced: true,
    omitOnDefault: true,
    description: 'Hint for how the browser should decode the image',
  },
  {
    name: 'fetchpriority',
    type: 'enum',
    enumValues: ['high', 'low', 'auto'],
    defaultValue: 'auto',
    required: false,
    advanced: true,
    omitOnDefault: true,
    description: 'Resource fetch priority hint',
  },
  {
    name: 'crossorigin',
    type: 'enum',
    enumValues: ['anonymous', 'use-credentials'],
    required: false,
    advanced: true,
    unsetChoice: true,
    description: 'CORS mode for the image fetch',
  },
  {
    name: 'referrerpolicy',
    type: 'string',
    required: false,
    advanced: true,
    description: 'Referrer policy for the image fetch (HTML referrerpolicy values)',
  },
  {
    name: 'align',
    type: 'enum',
    enumValues: ['center', 'left', 'right'],
    defaultValue: 'center',
    required: false,
    omitOnDefault: true,
    description: 'Alignment within the column',
    hidden: true,
  },
];

const embedProps: PropDef[] = [
  {
    name: 'src',
    type: 'string',
    required: true,
    defaultValue: '',
    description: 'Embedded page URL (must start with http:// or https://)',
    autoFocus: true,
  },
  {
    name: 'title',
    type: 'string',
    required: false,
    description: 'Iframe title (accessible label for screen readers)',
  },
  {
    name: 'width',
    type: 'string',
    required: false,
    advanced: true,
    description: 'Embed width as a CSS length (e.g. "100%", "640px")',
    cssLengthInput: true,
  },
  {
    name: 'height',
    type: 'string',
    required: false,
    advanced: true,
    description: 'Embed height as a CSS length (e.g. "26rem", "480px")',
    cssLengthInput: true,
  },
  {
    name: 'align',
    type: 'enum',
    enumValues: ['center', 'left', 'right'],
    defaultValue: 'center',
    required: false,
    omitOnDefault: true,
    description: 'Alignment within the column',
    hidden: true,
  },
];

const htmlVideoProps: PropDef[] = [
  {
    name: 'src',
    type: 'string',
    required: true,
    defaultValue: '',
    description: 'Video source URL',
    accept: ALLOWED_VIDEO_MIME_TYPES,
    autoFocus: true,
  },
  {
    name: 'controls',
    type: 'boolean',
    required: false,
    defaultValue: true,
    advanced: true,
    omitOnDefault: true,
    description: 'Show native HTML5 video controls (defaults to true)',
    hideWhen: (values) =>
      typeof values.src === 'string' && (isVimeoUrl(values.src) || isLoomUrl(values.src)),
  },
  {
    name: 'autoplay',
    type: 'boolean',
    required: false,
    advanced: true,
    description: 'Begin playback as soon as possible (usually requires muted)',
  },
  {
    name: 'poster',
    type: 'string',
    required: false,
    advanced: true,
    description:
      'Poster image URL shown before playback. A relative path starts from the page folder, and a path that starts with / starts from the brain root.',
    accept: ALLOWED_IMAGE_MIME_TYPES,
    hideWhen: (values) =>
      typeof values.src === 'string' && (isVimeoUrl(values.src) || isLoomUrl(values.src)),
  },
  {
    name: 'width',
    type: 'number',
    required: false,
    advanced: true,
    description: 'Video width',
  },
  {
    name: 'height',
    type: 'number',
    required: false,
    advanced: true,
    description: 'Video height',
  },
  {
    name: 'title',
    type: 'string',
    required: false,
    advanced: true,
    description: 'Native HTML title attribute (tooltip)',
  },
  {
    name: 'muted',
    type: 'boolean',
    required: false,
    advanced: true,
    description: 'Mute audio on load',
  },
  {
    name: 'loop',
    type: 'boolean',
    required: false,
    advanced: true,
    description: 'Restart from the beginning when playback ends',
    hideWhen: (values) => typeof values.src === 'string' && isLoomUrl(values.src),
  },
  {
    name: 'playsinline',
    type: 'boolean',
    required: false,
    advanced: true,
    description: 'Play inline on iOS rather than entering fullscreen',
    hideWhen: (values) =>
      typeof values.src === 'string' && (isVimeoUrl(values.src) || isLoomUrl(values.src)),
  },
  {
    name: 'preload',
    type: 'enum',
    enumValues: ['none', 'metadata', 'auto'],
    required: false,
    advanced: true,
    unsetChoice: true,
    unsetChoiceLabel: 'default',
    description: 'Hint for how much of the video to preload',
    hideWhen: (values) =>
      typeof values.src === 'string' &&
      (parseYouTubeUrl(values.src) !== null || isVimeoUrl(values.src) || isLoomUrl(values.src)),
  },
  {
    name: 'align',
    type: 'enum',
    enumValues: ['center', 'left', 'right'],
    defaultValue: 'center',
    required: false,
    omitOnDefault: true,
    description: 'Alignment within the column',
    hidden: true,
  },
];

const htmlAudioProps: PropDef[] = [
  {
    name: 'src',
    type: 'string',
    required: true,
    defaultValue: '',
    description: 'Audio source URL',
    accept: ALLOWED_AUDIO_MIME_TYPES,
    autoFocus: true,
  },
  {
    name: 'controls',
    type: 'boolean',
    required: false,
    defaultValue: true,
    advanced: true,
    omitOnDefault: true,
    description: 'Show native HTML5 audio controls (defaults to true)',
  },
  {
    name: 'autoplay',
    type: 'boolean',
    required: false,
    advanced: true,
    description: 'Begin playback as soon as possible (usually requires muted)',
  },
  {
    name: 'title',
    type: 'string',
    required: false,
    advanced: true,
    description: 'Native HTML title attribute (tooltip)',
  },
  {
    name: 'muted',
    type: 'boolean',
    required: false,
    advanced: true,
    description: 'Mute audio on load',
  },
  {
    name: 'loop',
    type: 'boolean',
    required: false,
    advanced: true,
    description: 'Restart from the beginning when playback ends',
  },
  {
    name: 'preload',
    type: 'enum',
    enumValues: ['none', 'metadata', 'auto'],
    required: false,
    advanced: true,
    unsetChoice: true,
    unsetChoiceLabel: 'default',
    description: 'Hint for how much of the audio to preload',
  },
];

const accordionProps: PropDef[] = [
  {
    name: 'title',
    type: 'string',
    required: true,
    description: 'Heading shown inside the <summary>',
    shownAsText: true,
  },
  {
    name: 'defaultOpen',
    type: 'boolean',
    required: false,
    defaultValue: false,
    description: 'When true, the block renders expanded on initial load',
  },
  {
    name: 'icon',
    type: 'string',
    required: false,
    advanced: true,
    description: 'Custom lucide icon override (e.g. `lucide:Rocket`)',
    iconPicker: true,
  },
  {
    name: 'description',
    type: 'string',
    required: false,
    advanced: true,
    description: 'Optional subtitle rendered below the title inside <summary>',
    shownAsText: true,
  },
  {
    name: 'id',
    type: 'string',
    required: false,
    advanced: true,
    description: 'HTML id attribute for deep-linking (e.g. `#advanced-options`)',
  },
  {
    name: 'name',
    type: 'string',
    required: false,
    advanced: true,
    description: 'HTML5 <details name=> group — siblings with the same name are mutually exclusive',
  },
];

const gfmCalloutProps: PropDef[] = [
  calloutProps[0],
  calloutProps[1],
  calloutProps[4],
  calloutProps[5],
  calloutProps[6],
];

const commonMarkImageProps: PropDef[] = [htmlImgProps[0], htmlImgProps[1], htmlImgProps[7]];

const htmlDetailsAccordionProps: PropDef[] = [
  accordionProps[0],
  accordionProps[1],
  accordionProps[4],
  accordionProps[5],
];

const htmlAlignBlockProps: PropDef[] = [
  {
    name: 'align',
    type: 'enum',
    enumValues: ['center', 'left', 'right', 'justify'],
    required: false,
    defaultValue: 'center',
    unsetChoice: true,
    description: 'Block alignment from the `<div align>` attribute.',
  },
  {
    name: 'tag',
    type: 'string',
    required: false,
    defaultValue: 'div',
    hidden: true,
    description: 'Source wrapper tag (div or center).',
  },
  {
    name: 'sourceAttrs',
    type: 'string',
    required: false,
    defaultValue: '',
    hidden: true,
    description: 'Raw opener-tag attribute bytes preserved for round-trip.',
  },
];

function wikiEmbedProps(
  wikiEmbedPicker: NonNullable<PropDefString['wikiEmbedPicker']>,
  aliasDescription: string,
): PropDef[] {
  return [
    {
      name: 'target',
      type: 'string',
      required: true,
      description: 'File that the embed shows',
      wikiEmbedPicker,
    },
    {
      name: 'alias',
      type: 'string',
      required: false,
      defaultValue: '',
      description: aliasDescription,
    },
  ];
}

const wikiEmbedImageProps = wikiEmbedProps(
  'image',
  'Alt text (alias syntax: `![[file.png|alt text]]`)',
);

const wikiEmbedVideoProps = wikiEmbedProps(
  'video',
  'Title text (alias syntax: `![[clip.mp4|title]]`)',
);

const wikiEmbedAudioProps = wikiEmbedProps(
  'audio',
  'Title text (alias syntax: `![[song.mp3|title]]`)',
);

const tabsProps: PropDef[] = [
  {
    name: 'id',
    type: 'string',
    required: false,
    advanced: true,
    description: 'HTML id attribute for deep-linking (e.g. `#install-tabs`)',
  },
];

const tabProps: PropDef[] = [
  {
    name: 'label',
    type: 'string',
    required: true,
    autoFocus: true,
    defaultValue: 'Tab',
    description: 'Tab strip label — shown in the clickable pill at the top',
  },
  {
    name: 'id',
    type: 'string',
    required: false,
    advanced: true,
    description: 'HTML id attribute for deep-linking (e.g. `#tab-npm`)',
  },
];

const mathProps: PropDef[] = [
  {
    name: 'formula',
    type: 'string',
    required: true,
    autoFocus: true,
    language: 'latex',
    description: 'LaTeX math source (rendered with KaTeX in the browser)',
  },
  {
    name: 'id',
    type: 'string',
    required: false,
    advanced: true,
    description: 'HTML id attribute for deep-linking (e.g. `#eq-pythagoras`)',
  },
  {
    name: 'language',
    type: 'string',
    required: false,
    advanced: true,
    description:
      'Forward-compat hint for the math source language (default `latex`). Reserved for future MathJax / Typst / AsciiMath substrates.',
  },
];
const dollarMathProps: PropDef[] = [mathProps[0]];
const mathFenceProps: PropDef[] = [mathProps[0]];
const mermaidProps: PropDef[] = [
  {
    name: 'chart',
    type: 'string',
    required: true,
    hidden: true,
    description:
      'Mermaid chart source (graph / flowchart / sequenceDiagram / class / state / etc.)',
  },
];

const wikiEmbedFileProps = wikiEmbedProps(
  'file',
  'Display name override (alias syntax: `![[file.zip|label]]`)',
);

const fileProps: PropDef[] = [
  {
    name: 'src',
    type: 'string',
    required: true,
    defaultValue: '',
    description: 'File URL',
    accept: ['*/*'],
    autoFocus: true,
  },
];

const pdfProps: PropDef[] = [
  {
    name: 'src',
    type: 'string',
    required: true,
    defaultValue: '',
    description: 'PDF source URL',
    accept: ALLOWED_PDF_MIME_TYPES,
    autoFocus: true,
  },
  {
    name: 'title',
    type: 'string',
    required: false,
    advanced: true,
    description: 'Accessible label for the embedded PDF viewer',
  },
  {
    name: 'anchor',
    type: 'string',
    required: false,
    advanced: true,
    description: 'PDF viewer parameters as a single URL-fragment string (e.g. `page=3&height=600`)',
  },
];

const excalidrawProps: PropDef[] = [
  {
    name: 'src',
    type: 'string',
    required: true,
    description: 'Path to the `.excalidraw` board this embed renders',
    autoFocus: true,
    boardPicker: true,
  },
  {
    name: 'title',
    type: 'string',
    required: false,
    advanced: true,
    description: 'Accessible label for the embedded board',
  },
];

const mirrorProps: PropDef[] = [
  {
    name: 'src',
    type: 'string',
    required: true,
    description: 'Path of the source doc, extension-less (e.g. `api-spec`).',
    autoFocus: true,
    documentPicker: true,
  },
  {
    name: 'name',
    type: 'string',
    required: true,
    legacyNames: ['anchor'],
    mirrorSourcePicker: 'src',
    description: 'Name of the `<MirrorSource>` block in the source doc.',
  },
];

const mirrorSourceProps: PropDef[] = [
  {
    name: 'name',
    type: 'string',
    required: true,
    legacyNames: ['id'],
    description: 'Stable name a `<Mirror>` uses to reference this block.',
    autoFocus: true,
  },
  {
    name: 'children',
    type: 'reactnode',
    required: true,
    description:
      'Block content this MirrorSource owns — paragraphs, callouts, code, nested JSX, anything.',
  },
];

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeHtmlText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function infoFence(lang: 'mermaid' | 'math', meta: unknown, value: string): Code {
  const info = typeof meta === 'string' ? meta.replace(/\r\n?|\n/g, ' ') : '';
  return {
    type: 'code',
    lang,
    meta: info === '' ? null : info,
    value,
    ...(selectFenceChar(info) === '~' ? { data: { sourceFenceChar: '~' } } : {}),
  };
}

function serializeWikiEmbed(node: { attrs: { props?: unknown } }): MdastNodes {
  const p = node.attrs.props as
    | {
        target?: string;
        alias?: string | null;
        anchor?: string | null;
        sourceTarget?: string | null;
        sourceAnchor?: string | null;
        sourceAlias?: string | null;
      }
    | undefined;
  const target = p?.target ?? '';
  const alias = typeof p?.alias === 'string' && p.alias.length > 0 ? p.alias : null;
  const anchor = typeof p?.anchor === 'string' && p.anchor.length > 0 ? p.anchor : null;
  const sourceTarget = typeof p?.sourceTarget === 'string' ? p.sourceTarget : null;
  const sourceAnchor = typeof p?.sourceAnchor === 'string' ? p.sourceAnchor : null;
  const sourceAlias = typeof p?.sourceAlias === 'string' ? p.sourceAlias : null;
  const label = alias ?? (anchor ? `${target}#${anchor}` : target);
  return {
    type: 'wikiLinkEmbed' as const,
    value: label,
    data: { target, anchor, alias, sourceTarget, sourceAnchor, sourceAlias },
    children: [{ type: 'text' as const, value: label }],
  } as unknown as MdastNodes;
}

export const builtInComponents: JsxComponentMeta[] = [
  {
    name: 'Callout',
    surface: 'canonical',
    hasChildren: true,
    props: calloutProps,
    icon: 'MessageSquareWarning',
    category: 'content',
    displayName: 'Callout',
    description:
      'Alert / admonition with 15 type variants — 5 GFM (note, tip, important, warning, caution) plus 10 extended (abstract, info, todo, success, question, failure, danger, bug, example, quote)',
    searchTerms: [
      'note',
      'tip',
      'important',
      'warning',
      'caution',
      'abstract',
      'info',
      'todo',
      'success',
      'question',
      'failure',
      'danger',
      'bug',
      'example',
      'quote',
      'alert',
      'admonition',
      'callout',
    ],
    serialize: (node, ctx) => emitMdxJsx('Callout', node, ctx, calloutProps),
  },

  {
    name: 'img',
    surface: 'canonical',
    hasChildren: false,
    isSelfClosing: true,
    props: htmlImgProps,
    icon: 'Image',
    category: 'media',
    displayName: 'Image',
    description: 'Image with click-to-zoom and HTML-native attributes',
    searchTerms: ['image', 'zoom', 'picture', 'photo'],
    placeholder: { label: 'Add an image' },
    serialize: (node, ctx) => emitMdxJsx('img', node, ctx, htmlImgProps),
  },
  {
    name: 'video',
    surface: 'canonical',
    hasChildren: false,
    isSelfClosing: true,
    props: htmlVideoProps,
    icon: 'SquarePlay',
    category: 'media',
    displayName: 'Video',
    description: 'HTML5 video player with native controls',
    searchTerms: ['video', 'media', 'player', 'mp4', 'webm', 'movie'],
    placeholder: { label: 'Add a video' },
    serialize: (node, ctx) => emitMdxJsx('video', node, ctx, htmlVideoProps),
  },
  {
    name: 'audio',
    surface: 'canonical',
    hasChildren: false,
    isSelfClosing: true,
    props: htmlAudioProps,
    icon: 'Volume2',
    category: 'media',
    displayName: 'Audio',
    description: 'HTML5 audio player with native controls',
    searchTerms: ['audio', 'sound', 'music', 'mp3', 'podcast', 'player'],
    placeholder: { label: 'Add audio' },
    serialize: (node, ctx) => emitMdxJsx('audio', node, ctx, htmlAudioProps),
  },
  {
    name: 'Pdf',
    surface: 'canonical',
    hasChildren: false,
    isSelfClosing: true,
    props: pdfProps,
    icon: 'FileText',
    category: 'media',
    displayName: 'PDF',
    description:
      'Embedded PDF viewer (`anchor` takes `page=N` to open at page N and `height=N` for viewer height, with no leading `#`)',
    searchTerms: ['pdf', 'document', 'embed', 'pdfjs'],
    placeholder: { label: 'Add a PDF' },
    serialize: (node, ctx) => emitMdxJsx('Pdf', node, ctx, pdfProps),
  },
  {
    name: 'Excalidraw',
    surface: 'canonical',
    hasChildren: false,
    isSelfClosing: true,
    props: excalidrawProps,
    icon: 'PenTool',
    category: 'embed',
    displayName: 'Excalidraw',
    description: 'Embedded snapshot of an `.excalidraw` board, linking to its canvas editor',
    searchTerms: ['excalidraw', 'board', 'whiteboard', 'sketch', 'drawing', 'canvas'],
    serialize: (node, ctx) => emitMdxJsx('Excalidraw', node, ctx, excalidrawProps),
  },
  {
    name: 'File',
    surface: 'canonical',
    hasChildren: false,
    isSelfClosing: true,
    props: fileProps,
    icon: 'Paperclip',
    category: 'media',
    displayName: 'File',
    description: 'Downloadable file attachment — inline row with name + size + download link',
    searchTerms: ['file', 'attachment', 'download', 'document', 'zip', 'docx', 'doc'],
    placeholder: { label: 'Add a file' },
    serialize: (node, ctx) => emitMdxJsx('File', node, ctx, fileProps),
  },
  {
    name: 'Embed',
    surface: 'canonical',
    hasChildren: false,
    isSelfClosing: true,
    props: embedProps,
    icon: 'AppWindow',
    category: 'embed',
    displayName: 'Embed',
    description:
      'Inline web embed (iframe) — drop a URL, get a resizable preview pane. For YouTube / Vimeo / Loom prefer `<video src="…">` (player props, click-facade); `<Embed>` auto-rewrites watch URLs as a fallback.',
    searchTerms: ['embed', 'iframe', 'website', 'page', 'inline', 'frame', 'preview'],
    placeholder: { label: 'Embed a URL' },
    serialize: (node, ctx) => emitMdxJsx('Embed', node, ctx, embedProps),
  },

  {
    name: 'Accordion',
    surface: 'canonical',
    hasChildren: true,
    props: accordionProps,
    icon: 'ChevronRight',
    category: 'content',
    displayName: 'Accordion',
    description:
      'Standalone expand/collapse via native HTML5 <details>/<summary>. Group siblings with the `name` prop for exclusive-accordion UX.',
    searchTerms: ['accordion', 'expandable', 'details', 'disclosure', 'collapse', 'fold'],
    exampleBody: 'Body content revealed when the accordion is expanded.',
    serialize: (node, ctx) => emitMdxJsx('Accordion', node, ctx, accordionProps),
  },
  {
    name: 'Toggle',
    surface: 'canonical',
    hasChildren: true,
    props: accordionProps,
    icon: 'ChevronRight',
    category: 'content',
    displayName: 'Toggle',
    description:
      'Standalone expand/collapse block. Same render + props as `<Accordion>` under a different tag name; pick whichever name the brain already uses.',
    searchTerms: ['toggle', 'collapsible', 'expand', 'details', 'disclosure', 'fold'],
    exampleBody: 'Body content revealed when the toggle is expanded.',
    serialize: (node, ctx) => emitMdxJsx('Toggle', node, ctx, accordionProps),
  },
  {
    name: 'Tabs',
    surface: 'canonical',
    hasChildren: true,
    emptyChildName: 'Tab',
    props: tabsProps,
    icon: 'LayoutPanelTop',
    category: 'content',
    displayName: 'Tabs',
    description:
      'Horizontal tab strip + active panel below. Each `<Tab>` child is one panel; clickable pills at the top switch the active one. Active selection is ephemeral (resets on reload).',
    searchTerms: ['tabs', 'tabbed', 'panels', 'tabgroup', 'switcher'],
    exampleBody:
      '<Tab label="One">Body of the first tab panel.</Tab>\n  <Tab label="Two">Body of the second tab panel.</Tab>',
    serialize: (node, ctx) => emitMdxJsx('Tabs', node, ctx, tabsProps),
  },
  {
    name: 'Tab',
    surface: 'canonical',
    hasChildren: true,
    props: tabProps,
    icon: 'PanelTop',
    category: 'content',
    displayName: 'Tab',
    description:
      'A single tab panel inside a `<Tabs>` container — carries the strip label and the block-content body.',
    searchTerms: ['tab', 'panel'],
    exampleBody: 'Panel content — must be nested inside a `<Tabs>` parent.',
    serialize: (node, ctx) => emitMdxJsx('Tab', node, ctx, tabProps),
  },
  {
    name: 'Math',
    surface: 'canonical',
    hasChildren: false,
    isSelfClosing: true,
    props: mathProps,
    icon: 'Sigma',
    category: 'content',
    displayName: 'Math',
    description: 'Block math equation rendered with KaTeX from a LaTeX source string',
    searchTerms: ['math', 'latex', 'equation', 'formula', 'katex', 'tex'],
    serialize: (node, ctx) => emitMdxJsx('Math', node, ctx, mathProps),
  },
  {
    name: 'MermaidFence',
    surface: 'canonical',
    hasChildren: false,
    isSelfClosing: true,
    props: mermaidProps,
    icon: 'Workflow',
    category: 'content',
    displayName: 'Mermaid',
    placeholder: { label: 'Add a Mermaid diagram' },
    description:
      'Diagram rendered from Mermaid source (flowchart, sequence, class, state, ER, gantt, pie). Authored exclusively as ` ```mermaid ` fenced code.',
    searchTerms: [
      'mermaid',
      'diagram',
      'flowchart',
      'graph',
      'sequence',
      'sequencediagram',
      'class',
      'state',
      'er',
      'erdiagram',
      'gantt',
      'pie',
      'chart',
    ],
    serialize: (node) => {
      const p = node.attrs.props as { chart?: string; meta?: unknown } | undefined;
      return infoFence('mermaid', p?.meta, p?.chart ?? '');
    },
  },
  {
    name: 'Mirror',
    surface: 'canonical',
    hasChildren: false,
    isSelfClosing: true,
    props: mirrorProps,
    icon: 'CopyPlus',
    category: 'content',
    displayName: 'Mirror',
    description:
      'Render a read-only copy of a `<MirrorSource>` block from another doc. Use to keep the same content in sync across multiple docs without copy-paste — edits land at the source, every Mirror reflects the change.',
    searchTerms: ['mirror', 'sync', 'synced', 'transclude', 'embed', 'reference', 'shared block'],
    serialize: (node, ctx) => emitMdxJsx('Mirror', node, ctx, mirrorProps),
  },
  {
    name: 'MirrorSource',
    surface: 'canonical',
    hasChildren: true,
    props: mirrorSourceProps,
    icon: 'GitBranch',
    category: 'content',
    displayName: 'Mirror Source',
    description:
      'Mark a block as the source of truth for content that appears in multiple docs. Wrap any block content; `<Mirror src="…" name="…">` references render this verbatim read-only at every call-site. Edit here, propagate everywhere.',
    searchTerms: ['mirror source', 'sync source', 'source block', 'master block', 'shared'],
    exampleBody:
      'Authoritative content lives inside this block — edits here propagate to every `<Mirror>` that references this name.',
    serialize: (node, ctx) => emitMdxJsx('MirrorSource', node, ctx, mirrorSourceProps),
  },

  {
    name: 'GFMCallout',
    surface: 'compat',
    hasChildren: true,
    props: gfmCalloutProps,
    icon: 'MessageSquareWarning',
    category: 'content',
    displayName: 'GFM Callout',
    description:
      'GFM blockquote alert (`> [!NOTE]`), a compat form. Keeps the `> [!NOTE]` syntax on round-trip, and Properties edits its type, title and folding in that syntax; insert a fresh Callout block for an icon or color.',
    rendersAs: 'Callout',
    translateProps: (props) => props,
    serialize: (node, ctx) => {
      const props = node.attrs.props as
        | {
            type?: string;
            title?: string;
            collapsible?: boolean;
            defaultOpen?: boolean;
          }
        | undefined;
      const ACCEPTED_TYPES = new Set([
        'note',
        'tip',
        'important',
        'warning',
        'caution',
        'abstract',
        'info',
        'todo',
        'success',
        'question',
        'failure',
        'danger',
        'bug',
        'example',
        'quote',
      ]);
      const rawType = props?.type ?? 'note';
      const type = (ACCEPTED_TYPES.has(rawType.toLowerCase()) ? rawType : 'note').toUpperCase();
      const suffix = props?.collapsible ? (props.defaultOpen === false ? '-' : '+') : '';
      const titleSegment = props?.title ? ` ${props.title}` : '';
      const marker = {
        type: 'html' as const,
        value: `[!${type}]${suffix}${titleSegment}`,
      };
      const body = ctx.all(node).filter((child) => {
        if (child.type !== 'paragraph') return true;
        const para = child as { type: 'paragraph'; children?: unknown[] };
        return Array.isArray(para.children) && para.children.length > 0;
      });
      return {
        type: 'blockquote' as const,
        children: [marker, ...body] as never,
      };
    },
  },

  {
    name: 'CommonMarkImage',
    surface: 'compat',
    hasChildren: false,
    isSelfClosing: true,
    props: commonMarkImageProps,
    icon: 'Image',
    category: 'media',
    displayName: 'CommonMark Image',
    description:
      'CommonMark image (`![alt](src "title")`), a compat form. Keeps the `![alt](src)` syntax on round-trip, and Properties edits its source, alt text and title; insert a fresh Image block for the full HTML-native attribute surface (srcset, sizes, decoding, etc.).',
    rendersAs: 'img',
    translateProps: (props) => props,
    serialize: (node) => {
      const p = node.attrs.props as
        | { src?: string; alt?: string; title?: string; sourceUrl?: string }
        | undefined;
      const image = {
        type: 'image' as const,
        url: authoredImageUrl(p?.src ?? '', p?.sourceUrl),
        alt: p?.alt ?? '',
        title: p?.title ?? null,
      };
      return {
        type: 'paragraph' as const,
        children: [image],
      };
    },
  },

  {
    name: 'WikiEmbedImage',
    surface: 'compat',
    hasChildren: false,
    isSelfClosing: true,
    props: wikiEmbedImageProps,
    icon: 'ZoomIn',
    category: 'media',
    displayName: 'Wiki Embed Image',
    description:
      '`![[file.png]]` wiki-embed, a compat form. Keeps the `![[…]]` syntax on round-trip, and Properties edits its file and its alt text (the alias slot).',
    rendersAs: 'img',
    translateProps: (props) => {
      const alias = typeof props.alias === 'string' && props.alias.length > 0 ? props.alias : null;
      const target = typeof props.target === 'string' ? props.target : '';
      return {
        src: props.src,
        alt: alias ?? target,
      };
    },
    serialize: serializeWikiEmbed,
  },

  {
    name: 'WikiEmbedVideo',
    surface: 'compat',
    hasChildren: false,
    isSelfClosing: true,
    props: wikiEmbedVideoProps,
    icon: 'Film',
    category: 'media',
    displayName: 'Wiki Embed Video',
    description:
      '`![[clip.mp4]]` wiki-embed, a compat form. Keeps the `![[…]]` syntax on round-trip, and Properties edits its file and its title (the alias slot).',
    rendersAs: 'video',
    translateProps: (props) => {
      const alias = typeof props.alias === 'string' && props.alias.length > 0 ? props.alias : null;
      const target = typeof props.target === 'string' ? props.target : '';
      return {
        src: props.src,
        title: alias ?? target,
      };
    },
    serialize: serializeWikiEmbed,
  },

  {
    name: 'WikiEmbedAudio',
    surface: 'compat',
    hasChildren: false,
    isSelfClosing: true,
    props: wikiEmbedAudioProps,
    icon: 'Volume2',
    category: 'media',
    displayName: 'Wiki Embed Audio',
    description:
      '`![[song.mp3]]` wiki-embed, a compat form. Keeps the `![[…]]` syntax on round-trip, and Properties edits its file and its title (the alias slot).',
    rendersAs: 'audio',
    translateProps: (props) => {
      const alias = typeof props.alias === 'string' && props.alias.length > 0 ? props.alias : null;
      const target = typeof props.target === 'string' ? props.target : '';
      return {
        src: props.src,
        title: alias ?? target,
      };
    },
    serialize: serializeWikiEmbed,
  },

  {
    name: 'WikiEmbedFile',
    surface: 'compat',
    hasChildren: false,
    isSelfClosing: true,
    props: wikiEmbedFileProps,
    icon: 'Paperclip',
    category: 'media',
    displayName: 'Wiki Embed File',
    description:
      '`![[file.zip]]` wiki-embed, a compat form for arbitrary downloadable attachments. Renders through the `File` canonical (inline row with file-up icon + bold name + optional dim size). Keeps the `![[…]]` syntax on round-trip, and Properties edits its file and its display name (the alias slot).',
    rendersAs: 'File',
    translateProps: (props) => {
      const alias = typeof props.alias === 'string' && props.alias.length > 0 ? props.alias : null;
      const size = typeof props.size === 'string' && props.size.length > 0 ? props.size : null;
      return {
        src: props.src,
        name: alias ?? undefined,
        size: size ?? undefined,
      };
    },
    serialize: serializeWikiEmbed,
  },

  {
    name: 'HtmlDetailsAccordion',
    surface: 'compat',
    hasChildren: true,
    props: htmlDetailsAccordionProps,
    icon: 'ChevronRight',
    category: 'content',
    displayName: 'HTML5 Details',
    description:
      'HTML5 `<details><summary>` collapsible, a compat form. Keeps the `<details>` syntax on round-trip, and Properties edits its title, initial open state, group name and ID; insert a fresh Accordion block for an icon or description.',
    rendersAs: 'Accordion',
    translateProps: (props) => props,
    serialize: (node, ctx) => {
      const p = node.attrs.props as
        | { title?: string; defaultOpen?: boolean; name?: string; id?: string }
        | undefined;
      const open = p?.defaultOpen ? ' open' : '';
      const nameAttr = p?.name ? ` name="${escapeHtmlAttr(p.name)}"` : '';
      const idAttr = p?.id ? ` id="${escapeHtmlAttr(p.id)}"` : '';
      const trimmedTitle = p?.title?.trim();
      const summary = trimmedTitle ? `<summary>${escapeHtmlText(trimmedTitle)}</summary>` : '';
      return {
        type: 'mdxJsxFlowElement' as const,
        name: 'HtmlDetailsAccordion',
        attributes: [],
        children: ctx.all(node) as never,
        data: {
          htmlBoundary: {
            opener: `<details${open}${nameAttr}${idAttr}>\n${summary}`,
            closer: '</details>',
          },
        },
      };
    },
  },
  {
    name: 'HtmlAlignBlock',
    surface: 'canonical',
    hasChildren: true,
    props: htmlAlignBlockProps,
    icon: 'AlignCenter',
    category: 'content',
    displayName: 'Align block',
    description:
      'GitHub-style `<div align>` wrapper. Children render as normal blocks with the alignment applied; the `<div align>` syntax is preserved on round-trip.',
    searchTerms: ['align', 'center', 'centered', 'div'],
    serialize: (node, ctx) => {
      const p = node.attrs.props as
        | { align?: string; tag?: string; sourceAttrs?: string }
        | undefined;
      const align = typeof p?.align === 'string' && p.align ? p.align : null;
      const tag = p?.tag === 'center' && align !== null ? 'center' : 'div';
      const sourceAttrs = typeof p?.sourceAttrs === 'string' ? p.sourceAttrs : '';
      const writesAlign = align !== null && (tag === 'div' || align !== 'center');
      const attrs = setHtmlAttribute(
        sourceAttrs,
        'align',
        writesAlign ? escapeHtmlAttr(align) : null,
      );
      return {
        type: 'mdxJsxFlowElement' as const,
        name: 'HtmlAlignBlock',
        attributes: [],
        children: ctx.all(node) as never,
        data: {
          htmlBoundary: {
            opener: `<${tag}${attrs}>`,
            closer: `</${tag}>`,
          },
        },
      };
    },
  },
  {
    name: 'DollarMath',
    surface: 'compat',
    hasChildren: false,
    isSelfClosing: true,
    props: dollarMathProps,
    icon: 'Sigma',
    category: 'content',
    displayName: 'Dollar Math',
    description:
      'Block math via `$$…$$` syntax, a compat form. Keeps the `$$…$$` form on round-trip, and its formula is editable in Properties and the source dialog; insert a fresh Math block for an ID or language.',
    rendersAs: 'Math',
    translateProps: (props) => props,
    serialize: (node) => {
      const p = node.attrs.props as { formula?: string } | undefined;
      return {
        type: 'math' as const,
        value: p?.formula ?? '',
      };
    },
  },
  {
    name: 'MathFence',
    surface: 'compat',
    hasChildren: false,
    isSelfClosing: true,
    props: mathFenceProps,
    icon: 'Sigma',
    category: 'content',
    displayName: 'Math Fence',
    description:
      'Block math via ` ```math ` fenced code syntax, a compat form. Keeps the fence form on round-trip, and its formula is editable in Properties and the source dialog; insert a fresh Math block for an ID or language.',
    rendersAs: 'Math',
    translateProps: (props) => props,
    serialize: (node) => {
      const p = node.attrs.props as { formula?: string; meta?: unknown } | undefined;
      return infoFence('math', p?.meta, p?.formula ?? '');
    },
  },
];
