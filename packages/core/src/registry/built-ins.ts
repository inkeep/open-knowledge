import type { Code, Nodes as MdastNodes } from 'mdast';
import { selectFenceChar } from '../markdown/code-fence.ts';
import { setHtmlAttribute } from '../markdown/html-attribute.ts';
import { authoredImageUrl } from '../markdown/resolve-image-url.ts';
import type { CompatMeta, JsxComponentMeta, PropDef, PropDefString } from './types.ts';

export type CanonicalProps = (component: string, names: readonly string[]) => PropDef[];

function wikiEmbedProps(wikiEmbedPicker: NonNullable<PropDefString['wikiEmbedPicker']>): PropDef[] {
  return [
    { name: 'target', type: 'string', required: true, wikiEmbedPicker },
    { name: 'alias', type: 'string', required: false, defaultValue: '' },
  ];
}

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

const ALERT_CONTIGUOUS_BODY_TYPES: ReadonlySet<string> = new Set([
  'paragraph',
  'mdxJsxFlowElement',
  'rawMdxFallback',
]);

const QUOTED_BLANK_LINE_RE = /^ {0,3}>[ \t\r]*$/;

function bodyFollowsOpener(sourceRaw: unknown, first: MdastNodes | undefined): boolean {
  if (typeof sourceRaw !== 'string' || !first || !ALERT_CONTIGUOUS_BODY_TYPES.has(first.type)) {
    return false;
  }
  const lines = sourceRaw.split('\n', 2);
  return lines.length === 2 && !QUOTED_BLANK_LINE_RE.test(lines[1]);
}

export const MARKDOWN_AUTHORED_COMPONENTS: Readonly<
  Record<string, Pick<JsxComponentMeta, 'authoring' | 'serialize'>>
> = {
  MermaidFence: {
    authoring: 'fence',
    serialize: (node) => {
      const p = node.attrs.props as { chart?: string; meta?: unknown } | undefined;
      return infoFence('mermaid', p?.meta, p?.chart ?? '');
    },
  },
  HtmlAlignBlock: {
    authoring: 'html',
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
};

export type CompatEntry = Omit<CompatMeta, 'displayName'> & { displayName?: never };

export function markdownCompatComponents(canonicalProps: CanonicalProps): CompatEntry[] {
  return [
    {
      name: 'GFMCallout',
      surface: 'compat',
      hasChildren: true,
      props: canonicalProps('Callout', ['type', 'title', 'collapsible', 'defaultOpen', 'children']),
      icon: 'MessageSquareWarning',
      category: 'content',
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
        const body = ctx.all(node).filter((child) => {
          if (child.type !== 'paragraph') return true;
          const para = child as { type: 'paragraph'; children?: unknown[] };
          return Array.isArray(para.children) && para.children.length > 0;
        });
        const marker = {
          type: 'html' as const,
          value: `[!${type}]${suffix}${titleSegment}`,
          ...(bodyFollowsOpener(node.attrs.sourceRaw, body[0])
            ? { data: { sourceContiguousNext: true } }
            : {}),
        };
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
      props: canonicalProps('img', ['src', 'alt', 'title']),
      icon: 'Image',
      category: 'media',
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
      props: wikiEmbedProps('image'),
      icon: 'ZoomIn',
      category: 'media',
      description:
        '`![[file.png]]` wiki-embed, a compat form. Keeps the `![[…]]` syntax on round-trip, and Properties edits its file and its alt text (the alias slot).',
      rendersAs: 'img',
      translateProps: (props) => {
        const alias =
          typeof props.alias === 'string' && props.alias.length > 0 ? props.alias : null;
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
      props: wikiEmbedProps('video'),
      icon: 'Film',
      category: 'media',
      description:
        '`![[clip.mp4]]` wiki-embed, a compat form. Keeps the `![[…]]` syntax on round-trip, and Properties edits its file and its title (the alias slot).',
      rendersAs: 'video',
      translateProps: (props) => {
        const alias =
          typeof props.alias === 'string' && props.alias.length > 0 ? props.alias : null;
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
      props: wikiEmbedProps('audio'),
      icon: 'Volume2',
      category: 'media',
      description:
        '`![[song.mp3]]` wiki-embed, a compat form. Keeps the `![[…]]` syntax on round-trip, and Properties edits its file and its title (the alias slot).',
      rendersAs: 'audio',
      translateProps: (props) => {
        const alias =
          typeof props.alias === 'string' && props.alias.length > 0 ? props.alias : null;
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
      props: wikiEmbedProps('file'),
      icon: 'Paperclip',
      category: 'media',
      description:
        '`![[file.zip]]` wiki-embed, a compat form for arbitrary downloadable attachments. Renders through the `File` canonical (inline row with file-up icon + bold name + optional dim size). Keeps the `![[…]]` syntax on round-trip, and Properties edits its file and its display name (the alias slot).',
      rendersAs: 'File',
      translateProps: (props) => {
        const alias =
          typeof props.alias === 'string' && props.alias.length > 0 ? props.alias : null;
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
      props: canonicalProps('Accordion', ['title', 'defaultOpen', 'id', 'name']),
      icon: 'ChevronRight',
      category: 'content',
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
      name: 'DollarMath',
      surface: 'compat',
      hasChildren: false,
      isSelfClosing: true,
      props: canonicalProps('Math', ['formula']),
      icon: 'Sigma',
      category: 'content',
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
      props: canonicalProps('Math', ['formula']),
      icon: 'Sigma',
      category: 'content',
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
}
