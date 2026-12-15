export interface RawHtmlMark {
  readonly type: string;
  readonly attrs?: Readonly<Record<string, unknown>> | null;
}

export interface RawHtmlInline {
  readonly type?: string;
  readonly text?: string;
  readonly marks?: readonly RawHtmlMark[];
}

const HTML_TAG_NAMES: ReadonlySet<string> = new Set([
  'a',
  'abbr',
  'address',
  'area',
  'article',
  'aside',
  'audio',
  'b',
  'base',
  'bdi',
  'bdo',
  'blockquote',
  'body',
  'br',
  'button',
  'canvas',
  'caption',
  'center',
  'circle',
  'cite',
  'code',
  'col',
  'colgroup',
  'data',
  'datalist',
  'dd',
  'defs',
  'del',
  'details',
  'dfn',
  'dialog',
  'div',
  'dl',
  'dt',
  'ellipse',
  'em',
  'embed',
  'fieldset',
  'figcaption',
  'figure',
  'font',
  'footer',
  'form',
  'g',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'head',
  'header',
  'hgroup',
  'hr',
  'html',
  'i',
  'iframe',
  'img',
  'input',
  'ins',
  'kbd',
  'label',
  'legend',
  'li',
  'line',
  'link',
  'main',
  'map',
  'mark',
  'marquee',
  'math',
  'menu',
  'meta',
  'meter',
  'nav',
  'noscript',
  'object',
  'ol',
  'optgroup',
  'option',
  'output',
  'p',
  'param',
  'path',
  'picture',
  'polygon',
  'polyline',
  'pre',
  'progress',
  'q',
  'rect',
  'rp',
  'rt',
  'ruby',
  's',
  'samp',
  'script',
  'search',
  'section',
  'select',
  'slot',
  'small',
  'source',
  'span',
  'strong',
  'style',
  'sub',
  'summary',
  'sup',
  'svg',
  'table',
  'tbody',
  'td',
  'template',
  'text',
  'textarea',
  'tfoot',
  'th',
  'thead',
  'time',
  'title',
  'tr',
  'track',
  'u',
  'ul',
  'use',
  'var',
  'video',
  'wbr',
]);

const ATTRIBUTES = String.raw`(?:\s(?:[^<>"']|"[^"]*"|'[^']*')*)?`;
const HTML_TAG = new RegExp(String.raw`<\/?([a-z][a-z0-9-]*)${ATTRIBUTES}\/?>`, 'g');
const RAW_COMPONENT =
  /^<([A-Za-z][\w.:-]*)(?:\s(?:[^<>"'{}]|"[^"]*"|'[^']*'|\{[^{}]*\})*)?>([^<>{}]*)<\/\1>$/;
const MARKUP_CHARACTER = /[<>{}]/;
const LEADING_TAG = /^<\/?([a-z][a-z0-9-]*)(?=[\s/>])/;

export function holdsWikiLabel(node: RawHtmlInline): boolean {
  return (node.marks ?? []).some(
    (mark) =>
      mark.type === 'link' &&
      typeof mark.attrs?.sourceForm === 'string' &&
      mark.attrs.sourceForm.startsWith('wiki'),
  );
}

function isUnescapedText(node: RawHtmlInline): boolean {
  return (
    node.type === 'text' &&
    !holdsWikiLabel(node) &&
    (node.marks ?? []).every((mark) => mark.type === 'link')
  );
}

export function isRawHtmlBlock(content: readonly RawHtmlInline[] = []): boolean {
  if (!content.every(isUnescapedText)) return false;
  const text = content
    .map((node) => node.text ?? '')
    .join('')
    .trim();
  const name = LEADING_TAG.exec(text)?.[1];
  return name !== undefined && HTML_TAG_NAMES.has(name) && text.endsWith('>');
}

export function withoutHtmlTags(text: string): string {
  return text.replace(HTML_TAG, (tag, name: string) => (HTML_TAG_NAMES.has(name) ? '' : tag));
}

export function rawComponentChildren(text: string): string {
  return RAW_COMPONENT.exec(text.trim())?.[2] ?? '';
}

export function plainComponentChildren(children: unknown): string {
  return typeof children === 'string' && !MARKUP_CHARACTER.test(children) ? children : '';
}
