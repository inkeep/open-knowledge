import type { JSONContent } from '@tiptap/core';

type Restore = (value: string) => string;

type Attrs = Record<string, unknown>;

interface AttributeLike {
  readonly type?: unknown;
  readonly name?: unknown;
  readonly value?: unknown;
  readonly position?: {
    readonly start?: { readonly offset?: unknown };
    readonly end?: { readonly offset?: unknown };
  };
}

const WIKI_LINK_FIELDS = [
  'target',
  'alias',
  'anchor',
  'sourceTarget',
  'sourceAnchor',
  'sourceAlias',
] as const;
const FOOTNOTE_FIELDS = ['identifier', 'label'] as const;

const PROTECTED_NODE_FIELDS: Readonly<Record<string, readonly string[]>> = {
  wikiLink: WIKI_LINK_FIELDS,
  footnoteReference: FOOTNOTE_FIELDS,
  footnoteDefinition: FOOTNOTE_FIELDS,
};

const COMPONENT_NODE_TYPES: ReadonlySet<string> = new Set(['jsxComponent', 'jsxInline']);

const WIKI_EMBED_PREFIX = 'WikiEmbed';

const WIKI_EMBED_MARK = { type: 'link', sourceForm: 'wikiembed' } as const;

export const PROTECTED_FIELD_TABLE = {
  nodes: PROTECTED_NODE_FIELDS,
  componentTypes: COMPONENT_NODE_TYPES,
  embedPrefix: WIKI_EMBED_PREFIX,
  embedMark: WIKI_EMBED_MARK,
} as const;

function restoreDeep(value: unknown, restore: Restore): unknown {
  if (typeof value === 'string') return restore(value);
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const restored = restoreDeep(item, restore);
      if (restored !== item) changed = true;
      return restored;
    });
    return changed ? next : value;
  }
  if (value !== null && typeof value === 'object') {
    let changed = false;
    const next: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      const restored = restoreDeep(item, restore);
      if (restored !== item) changed = true;
      next[key] = restored;
    }
    return changed ? next : value;
  }
  return value;
}

function restoreFields(attrs: Attrs, fields: readonly string[], restore: Restore): Attrs {
  let next: Attrs | undefined;
  for (const field of fields) {
    const value = attrs[field];
    if (typeof value !== 'string') continue;
    const restored = restore(value);
    if (restored === value) continue;
    next ??= { ...attrs };
    next[field] = restored;
  }
  return next ?? attrs;
}

const TAG_HEAD = /^\s*<[A-Za-z][\w.:-]*/;
const ATTRIBUTE_NAME = /^[A-Za-z_][\w.:-]*/;

function offsetOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function spanOf(attribute: AttributeLike): readonly [number, number] | undefined {
  const start = offsetOf(attribute.position?.start?.offset);
  const end = offsetOf(attribute.position?.end?.offset);
  return start !== undefined && end !== undefined && end >= start ? [start, end] : undefined;
}

function skipWhitespace(source: string, from: number): number {
  let at = from;
  while (at < source.length && /\s/.test(source[at] ?? '')) at += 1;
  return at;
}

type ExpressionMode = 'script' | 'tag' | 'text';

const TAG_START = /[A-Za-z>]/;
const EXPRESSION_OPENERS = new Set(['{', '(', ',', '=', '?', ':', '[', '&', '|', '!']);

function opensElement(source: string, at: number): boolean {
  if (!TAG_START.test(source[at + 1] ?? '')) return false;
  let before = at - 1;
  while (before >= 0 && /\s/.test(source[before] ?? '')) before -= 1;
  if (before < 0) return true;
  const previous = source[before] ?? '';
  if (EXPRESSION_OPENERS.has(previous)) return true;
  return previous === '>' && source[before - 1] === '=';
}

function braceEnd(source: string, from: number): number | undefined {
  const modes: ExpressionMode[] = ['script'];
  const depths: number[] = [0];
  let quote: string | undefined;
  for (let at = from; at < source.length; at += 1) {
    const character = source[at] ?? '';
    const next = source[at + 1] ?? '';
    const mode = modes[modes.length - 1];
    if (quote !== undefined) {
      if (character === '\\') at += 1;
      else if (character === quote) quote = undefined;
      continue;
    }
    if (mode === 'script') {
      if (character === '"' || character === "'" || character === '`') quote = character;
      else if (character === '{') depths[depths.length - 1] = (depths[depths.length - 1] ?? 0) + 1;
      else if (character === '}') {
        const depth = (depths[depths.length - 1] ?? 0) - 1;
        depths[depths.length - 1] = depth;
        if (depth === 0) {
          if (modes.length === 1) return at + 1;
          modes.pop();
          depths.pop();
        }
      } else if (character === '<' && opensElement(source, at)) modes.push('tag');
    } else if (mode === 'tag') {
      if (character === '"' || character === "'") quote = character;
      else if (character === '{') {
        modes.push('script');
        depths.push(1);
      } else if (character === '/' && next === '>') {
        modes.pop();
        at += 1;
      } else if (character === '>') {
        modes.pop();
        modes.push('text');
      }
    } else if (character === '{') {
      modes.push('script');
      depths.push(1);
    } else if (character === '<' && next === '/') {
      const close = source.indexOf('>', at);
      if (close === -1) return undefined;
      modes.pop();
      at = close;
    } else if (character === '<' && TAG_START.test(next)) modes.push('tag');
  }
  return undefined;
}

type TagToken =
  | { readonly kind: 'quoted'; readonly name: string; readonly text: string; readonly end: number }
  | { readonly kind: 'other'; readonly end: number };

function tagToken(source: string, from: number): TagToken | undefined {
  const at = skipWhitespace(source, from);
  if (source[at] === '{') {
    const end = braceEnd(source, at);
    return end === undefined ? undefined : { kind: 'other', end };
  }
  const name = ATTRIBUTE_NAME.exec(source.slice(at))?.[0];
  if (name === undefined) return undefined;
  let after = skipWhitespace(source, at + name.length);
  if (source[after] !== '=') return { kind: 'other', end: at + name.length };
  after = skipWhitespace(source, after + 1);
  const opener = source[after];
  if (opener === '"' || opener === "'") {
    const close = source.indexOf(opener, after + 1);
    if (close === -1) return undefined;
    return { kind: 'quoted', name, text: source.slice(after + 1, close), end: close + 1 };
  }
  if (opener === '{') {
    const end = braceEnd(source, after);
    return end === undefined ? undefined : { kind: 'other', end };
  }
  return undefined;
}

function typedAttributeText(
  sourceRaw: string,
  attributes: readonly unknown[],
): ReadonlyMap<number, string> {
  const typed = new Map<number, string>();
  const head = TAG_HEAD.exec(sourceRaw);
  if (!head || !isTagWritten(attributes)) return typed;
  let from = head[0].length;
  for (const [index, attribute] of attributes.entries()) {
    const token = tagToken(sourceRaw, from);
    if (token === undefined) return typed;
    from = token.end;
    if (!isAttributeLike(attribute)) return typed;
    const quotedValue = attribute.type === 'mdxJsxAttribute' && typeof attribute.value === 'string';
    if (quotedValue !== (token.kind === 'quoted')) return typed;
    if (token.kind !== 'quoted') continue;
    if (token.name !== attribute.name) return typed;
    if (spanOf(attribute) !== undefined) typed.set(index, token.text);
  }
  return typed;
}

function isAttributeLike(value: unknown): value is AttributeLike {
  return value !== null && typeof value === 'object';
}

function isTagWritten(attributes: unknown): attributes is readonly unknown[] {
  return (
    Array.isArray(attributes) &&
    attributes.some((attribute) => isAttributeLike(attribute) && spanOf(attribute) !== undefined)
  );
}

function restoreTagAttributes(
  attributes: readonly unknown[],
  typed: ReadonlyMap<number, string>,
  restore: Restore,
): readonly unknown[] {
  let changed = false;
  const next = attributes.map((attribute, index) => {
    const text = typed.get(index);
    if (text !== undefined && isAttributeLike(attribute)) {
      if (attribute.value === text) return attribute;
      changed = true;
      return { ...attribute, value: text };
    }
    const restored = restoreDeep(attribute, restore);
    if (restored !== attribute) changed = true;
    return restored;
  });
  return changed ? next : attributes;
}

function restoreTagProps(
  props: unknown,
  attributes: readonly unknown[],
  typed: ReadonlyMap<number, string>,
  restore: Restore,
): unknown {
  if (props === null || typeof props !== 'object' || Array.isArray(props)) {
    return restoreDeep(props, restore);
  }
  const typedByName = new Map<string, string>();
  attributes.forEach((attribute, index) => {
    const text = typed.get(index);
    if (text !== undefined && isAttributeLike(attribute) && typeof attribute.name === 'string') {
      typedByName.set(attribute.name, text);
    }
  });
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(props)) {
    let restored = value;
    if (name !== 'children') {
      restored =
        typeof value === 'string' && typedByName.has(name)
          ? typedByName.get(name)
          : restoreDeep(value, restore);
    }
    if (restored !== value) changed = true;
    next[name] = restored;
  }
  return changed ? next : props;
}

function restoreComponentAttrs(attrs: Attrs, restore: Restore): Attrs {
  const name = typeof attrs.componentName === 'string' ? attrs.componentName : '';
  if (name.startsWith(WIKI_EMBED_PREFIX)) {
    const props = restoreDeep(attrs.props, restore);
    const attributes = restoreDeep(attrs.attributes, restore);
    if (props === attrs.props && attributes === attrs.attributes) return attrs;
    return { ...attrs, props, attributes };
  }
  const { attributes, sourceRaw } = attrs;
  if (!isTagWritten(attributes) || typeof sourceRaw !== 'string') return attrs;
  const typed = typedAttributeText(sourceRaw, attributes);
  const nextAttributes = restoreTagAttributes(attributes, typed, restore);
  const nextProps =
    attrs.props === undefined
      ? undefined
      : restoreTagProps(attrs.props, attributes, typed, restore);
  if (nextAttributes === attributes && nextProps === attrs.props) return attrs;
  return {
    ...attrs,
    attributes: nextAttributes,
    ...(nextProps === undefined ? {} : { props: nextProps }),
  };
}

function restoreAttrs(node: JSONContent, restore: Restore): Attrs | undefined {
  const attrs: Attrs | undefined = node.attrs;
  if (!attrs || typeof node.type !== 'string') return attrs;
  const fields = PROTECTED_NODE_FIELDS[node.type];
  if (fields !== undefined) return restoreFields(attrs, fields, restore);
  if (COMPONENT_NODE_TYPES.has(node.type)) return restoreComponentAttrs(attrs, restore);
  return attrs;
}

function isWikiEmbedMark(mark: NonNullable<JSONContent['marks']>[number]): boolean {
  return (
    mark.type === WIKI_EMBED_MARK.type && mark.attrs?.sourceForm === WIKI_EMBED_MARK.sourceForm
  );
}

function restoreEmbedLabel(node: JSONContent, restore: Restore): JSONContent {
  const marks = node.marks;
  if (node.type !== 'text' || !marks?.some(isWikiEmbedMark)) return node;
  let changed = false;
  const nextMarks = marks.map((mark) => {
    if (!isWikiEmbedMark(mark) || !mark.attrs) return mark;
    const attrs = restoreFields(mark.attrs, Object.keys(mark.attrs), restore);
    if (attrs === mark.attrs) return mark;
    changed = true;
    return { ...mark, attrs };
  });
  const text = typeof node.text === 'string' ? restore(node.text) : node.text;
  if (text !== node.text) changed = true;
  if (!changed) return node;
  return { ...node, ...(text === undefined ? {} : { text }), marks: nextMarks };
}

function restoreNode(node: JSONContent, restore: Restore): JSONContent {
  let next = restoreEmbedLabel(node, restore);
  const attrs = restoreAttrs(next, restore);
  if (attrs !== next.attrs) next = { ...next, attrs };
  const content = next.content;
  if (content !== undefined) {
    let changed = false;
    const nextContent = content.map((child) => {
      const restored = restoreNode(child, restore);
      if (restored !== child) changed = true;
      return restored;
    });
    if (changed) next = { ...next, content: nextContent };
  }
  return next;
}

export function restoreProtectedFields(doc: JSONContent, restore: Restore): JSONContent {
  return restoreNode(doc, restore);
}
